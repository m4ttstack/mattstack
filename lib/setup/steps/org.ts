import { join } from "path";
import type { AgeKeySeam } from "../../home/age-key.ts";
import { claimPendingAdmin } from "../../team/create.ts";
import { tokenLookupRemoteForHost } from "../../team/forge-token.ts";
import { forgeLogin } from "../../team/forge.ts";
import { markerState, ORG_LAYOUT, type MarkerState } from "../../team/org-marker.ts";
import { holdSentence, type PullHold } from "../../team/org-layout.ts";
import { PULL_TIMEOUT_MS } from "../../team/org-pull.ts";
import { readTeamLocal, updateTeamLocal } from "../../team/team-local.ts";
import type { ApplyContext, StepDef, StepOutcome } from "../apply.ts";
import type { Probes } from "../probes.ts";
import { cloneSlugs, discoverOrgs, forgeFromRemote, legacyDeclaredForge, parseOriginUrl, probeUserSettingsReader } from "../team-settings.ts";
import { trustedForgeTokenFor } from "./forge-token.ts";
import { convergeOrgFolder } from "./org-folder.ts";
import { toFailedOutcome } from "./step-utils.ts";
import { orgDirUnder } from "../../rt-paths.ts";

interface PullReply {
  ok: boolean;
  data?: { outcome: string; detail: string | null; hold?: PullHold };
  error?: string;
  failure?: { code: string; message: string };
}

export const orgSeams = { converge: convergeOrgFolder };

async function orgPullRun(ctx: ApplyContext): Promise<StepOutcome> {
  const slugs = cloneSlugs(ctx.p);
  if (slugs.length === 0) return { state: "skipped", detail: "No org on this Mac" };
  const notes: string[] = [];
  const skips: string[] = [];
  const stuck: string[] = [];
  const held: string[] = [];
  const stateOf = (slug: string): MarkerState => markerState(ctx.p, orgDirUnder(ctx.p.home, slug));
  const before = new Map(slugs.map((slug) => [slug, stateOf(slug)]));
  for (const slug of slugs) {
    try {
      const res = (await ctx.p.daemon("team:pull", { slug }, PULL_TIMEOUT_MS)) as PullReply | null;
      if (res === null)
        skips.push((await ctx.p.daemon("ping")) === null ? "The rt daemon is not running, so the org is pulled once it is" : "The pull is still running in the daemon");
      else if (!res.ok && res.failure?.code === "no-team") skips.push(`Team sync has not started for ${slug} yet, so it is pulled once it does`);
      else if (res.ok && res.data?.hold) held.push(res.data.detail ?? holdSentence(res.data.hold));
      else if (!res.ok || !res.data || ["conflict", "skipped"].includes(res.data.outcome))
        stuck.push(`${slug} was not pulled: ${res.data?.detail ?? res.failure?.message ?? res.error ?? res.data?.outcome ?? "the daemon gave no reason"}`);
      else {
        const after = stateOf(slug);
        const prior = before.get(slug);
        const moved = after.kind === "org" && prior?.kind === "org" && after.layout !== prior.layout;
        const layoutName = after.kind === "org" && after.layout === ORG_LAYOUT ? "the org layout" : `layout ${after.kind === "org" ? after.layout : ""}`;
        if (res.data.outcome === "moved" && res.data.detail) notes.push(res.data.detail);
        else notes.push(res.data.outcome === "up-to-date" ? `${slug} is already up to date` : moved ? `Pulled ${slug}, now on ${layoutName}` : `Pulled ${slug}`);
      }
    } catch (err) {
      stuck.push(`${slug} was not pulled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const renamed = slugs.filter((slug) => {
    const after = stateOf(slug);
    const prior = before.get(slug);
    const priorOrg = prior?.kind === "org" ? prior.org : null;
    return after.kind === "org" && after.org !== slug && after.org !== priorOrg;
  });
  let converge: StepOutcome | null = null;
  if (renamed.length) {
    // A pull that changed the marker's org means this folder no longer matches it; the move runs now rather than at the next update.
    converge = await orgSeams.converge(ctx);
    if (converge.detail) notes.push(converge.detail);
  }
  ctx.reloadTeam?.();
  if (converge && (converge.state === "failed" || converge.state === "partial")) {
    return { state: "partial", detail: [...notes, ...skips, ...held, ...stuck].join("; "), ...(converge.remedy !== undefined ? { remedy: converge.remedy } : {}) };
  }
  if (stuck.length) return { state: "partial", detail: [...notes, ...skips, ...held, ...stuck].join("; "), remedy: "Run rt team status to see what is in the way" };
  if (skips.length || held.length) return { state: "skipped", detail: [...notes, ...skips, ...held].join("; ") };
  return { state: "done", detail: notes.join("; ") };
}

export const identitySeams = { login: forgeLogin };

export function cloneOrigin(p: Pick<Probes, "readFile" | "home">, slug: string): string | null {
  const raw = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  return raw === null ? null : parseOriginUrl(raw);
}

async function storedTokenFor(ctx: ApplyContext, host: string): Promise<string | null> {
  const token = await trustedForgeTokenFor(ctx, tokenLookupRemoteForHost(host), {
    read: probeUserSettingsReader(ctx.p),
  });
  if (token) ctx.redact(token);
  return token;
}

export async function recordForgeIdentity(
  p: Probes,
  slug: string,
  forge: { provider: "github" | "gitlab"; host: string } | null,
  token: string | null,
  login: typeof forgeLogin = identitySeams.login,
  /** `createLayout`: a test's unsigned org; the claim signs at ORG_LAYOUT otherwise, through `ageKeySeam`'s keychain. */
  opts: { claim?: boolean; createLayout?: number; ageKeySeam?: AgeKeySeam } = {},
): Promise<{ username: string | null; outcome: "already" | "recorded" | "unknown"; admin?: { claimed: boolean; published: boolean; detail?: string; keyUnregistered?: string } }> {
  const stored = readTeamLocal(p, slug).forgeUsername;
  const username = stored ?? (forge ? await login(p, forge.provider, forge.host, token) : (p.env.USER ?? null));
  if (!username) return { username: null, outcome: "unknown" };
  if (!stored) updateTeamLocal(p, slug, { forgeUsername: username });
  if (opts.claim === false) return { username, outcome: stored ? "already" : "recorded" };
  const admin = await claimPendingAdmin(p, slug, username, token, opts.createLayout === undefined ? {} : { layout: opts.createLayout }, opts.ageKeySeam);
  return { username, outcome: stored ? "already" : "recorded", ...(admin.claimed ? { admin } : {}) };
}

async function teamIdentityRun(ctx: ApplyContext): Promise<StepOutcome> {
  const slug = ctx.team.slug || discoverOrgs(ctx.p)[0] || cloneSlugs(ctx.p)[0] || "";
  if (slug === "") return { state: "skipped", detail: "No org on this Mac" };

  const remote = cloneOrigin(ctx.p, slug);
  const declared = ctx.snapshot?.integrations.forge ?? legacyDeclaredForge(ctx.p, slug) ?? (remote ? forgeFromRemote(remote) : null);
  const record = readTeamLocal(ctx.p, slug);
  const wanted = declared !== null && (!record.forgeUsername || record.creatorPending !== undefined);
  const token = wanted ? await (ctx.identity?.token ?? storedTokenFor)(ctx, declared.host) : null;
  if (token) ctx.redact(token);
  const result = await recordForgeIdentity(ctx.p, slug, declared, token, ctx.identity?.login, { ageKeySeam: ctx.secrets.ageKeySeam, ...(ctx.createLayout === undefined ? {} : { createLayout: ctx.createLayout }) });
  if (result.username) ctx.reloadTeam?.();
  if (result.admin?.detail) ctx.log("team.identity", result.admin.detail);
  if (result.admin?.claimed) {
    if (result.admin.published && result.admin.keyUnregistered !== undefined) {
      return { state: "partial", detail: `You are ${result.username} and this org's admin now, but your signing key is not on your forge account yet: ${result.admin.keyUnregistered}`, remedy: "Run rt team keys register" };
    }
    if (result.admin.published) return { state: "done", detail: `You are ${result.username}, and this org's admin now` };
    const pending = readTeamLocal(ctx.p, slug).creatorPending !== undefined;
    return {
      state: "partial",
      detail: `You are ${result.username} and this org's admin now, but rt could not ${pending ? "save" : "push"} that`,
      remedy: pending ? "Run rt setup apply --only team.identity" : "Run rt team publish",
    };
  }
  if (result.outcome === "already") return { state: "skipped", detail: "Already recorded" };
  if (result.outcome === "recorded") return { state: "done", detail: `You are ${result.username}` };
  if (!declared) return { state: "needs-you", detail: "rt can't tell who you are, and this org is on no forge it knows" };
  const name = declared.provider === "gitlab" ? "GitLab" : "GitHub";
  return { state: "needs-you", detail: `rt can't tell who you are on ${name}. Connect your ${name} account in Setup` };
}

const safe =
  (run: (ctx: ApplyContext) => Promise<StepOutcome>) =>
  async (ctx: ApplyContext): Promise<StepOutcome> => {
    try {
      return await run(ctx);
    } catch (err) {
      return toFailedOutcome(err);
    }
  };

export const orgPullStep: StepDef = {
  id: "org.pull",
  title: "Pull your org",
  kind: "rt",
  updateSafe: true,
  applies: () => true,
  run: async (ctx) => {
    try {
      return await orgPullRun(ctx);
    } catch (err) {
      return { state: "partial", detail: err instanceof Error ? err.message : String(err), remedy: "Run rt team status to see what is in the way" };
    }
  },
};

export const teamIdentityStep: StepDef = {
  id: "team.identity",
  title: "Record who you are",
  kind: "rt",
  updateSafe: true,
  applies: () => true,
  run: safe(teamIdentityRun),
};

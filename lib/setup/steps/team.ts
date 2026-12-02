/**
 * `team.create` / `team.join` — thin StepDef wrappers over the T16/T18 team
 * library (lib/team/create.ts, publish.ts, join.ts): every git/relay/forge
 * call lives there, never reimplemented or shelled out to the `rt team` CLI
 * here.
 */

import { createTeam, type CreateTeamOpts } from "../../team/create.ts";
import { forgeLogin } from "../../team/forge.ts";
import { JoinKeyExchangeError, JoinPeeringStoreError, joinRedeem, realJoinRedeemSeams, type JoinResult } from "../../team/join.ts";
import { personalStoreReady, readSecret, writeSecret } from "../../secrets/store.ts";
import { join } from "path";
import { discoverOrgs, parseOriginUrl } from "../team-settings.ts";
import { publishTeam, withheldPublishHost } from "../../team/publish.ts";
import { confirmedForgeHost } from "../../team/stored-forge-token.ts";
import { forgeTokenFor } from "./forge-token.ts";
import { isValidHostname } from "../host-validate.ts";
import type { ApplyContext } from "../apply.ts";
import type { StepDef, StepOutcome } from "../apply.ts";
import type { StepId } from "../contract.ts";
import { logCliEvent } from "../../cli-logger.ts";
import { logFailureDetail, UserActionableError } from "../../errors.ts";
import { readIntent } from "../intent.ts";
import { markJoining } from "../repo-placement.ts";
import { toFailedOutcome } from "./step-utils.ts";
import { orgDirUnder } from "../../rt-paths.ts";

/**
 * Resolves this run's create opts from whichever source triggered
 * `applies()`: an explicit `intent.mode === "create"` carries its own
 * name/remote/others already, resolved earlier by `rt team create`; the
 * team-of-one headless path has neither, so it falls back to
 * RT_TEAM_NAME/RT_TEAM_REMOTE and a `gh`-derived repo owner. Returns null for
 * the one case that must never reach `createTeam` at all — team-of-one with
 * no remote source — so the caller can report an honest skip instead of
 * `createTeam` throwing `remote-required` (that error is a real failure only
 * when an intent explicitly asked for create).
 */
async function resolveCreateOpts(ctx: ApplyContext): Promise<CreateTeamOpts | "no-remote-source"> {
  const { p } = ctx;
  const intentTeam = ctx.intent?.mode === "create" ? ctx.intent.team : undefined;

  if (intentTeam) {
    const createRepoOwner = intentTeam.remote ? undefined : ((await forgeLogin(p, "github", "github.com")) ?? undefined);
    return { name: intentTeam.name, remote: intentTeam.remote || null, createRepoOwner, others: intentTeam.others, ...(intentTeam.firstTeam ? { firstTeam: intentTeam.firstTeam } : {}) };
  }

  const envRemote = p.env.RT_TEAM_REMOTE ?? null;
  const createRepoOwner = envRemote ? undefined : ((await forgeLogin(p, "github", "github.com")) ?? undefined);
  if (!envRemote && !createRepoOwner) return "no-remote-source";
  return { name: p.env.RT_TEAM_NAME ?? "personal", remote: envRemote, createRepoOwner, others: false };
}

/** The tray shows only `detail` and `remedy`, so an error's why and next ride in the remedy or are lost. */
function remedyFrom(err: UserActionableError): { remedy?: string } {
  const remedy = [err.why, err.next ? `Run ${err.next}` : undefined].filter((part) => part !== undefined && part !== "").join(" ");
  return remedy === "" ? {} : { remedy };
}

async function teamCreateRun(ctx: ApplyContext): Promise<StepOutcome> {
  const opts = await resolveCreateOpts(ctx);
  if (opts === "no-remote-source") {
    return { state: "skipped", detail: "No git remote available. Sign in with gh auth login, or set RT_TEAM_REMOTE" };
  }

  let created;
  try {
    created = await createTeam(ctx.p, opts, ctx.secrets.ageKeySeam, { forgeLogin, forgeToken: (_p, remote) => forgeTokenFor(ctx, remote), ...(ctx.createLayout === undefined ? {} : { layout: ctx.createLayout }) });
  } catch (err) {
    // createTeam's own git-step failures are all UserActionableError, but its
    // ensureAgeKey call (a keychain/age-keygen subprocess) is not wrapped and
    // can throw a plain Error — that must still become a failed step, not a
    // crash.
    if (err instanceof UserActionableError) {
      logFailureDetail(err);
      return { state: "failed", detail: err.message, ...remedyFrom(err) };
    }
    return toFailedOutcome(err);
  }

  if (created.rolesDeferred) {
    return { state: "partial", detail: "The org is created, but rt could not read your forge login, so it has no admin yet", remedy: "Connect your forge account in Setup, then Retry" };
  }

  let token: string | null = null;
  try {
    token = await forgeTokenFor(ctx, created.remote);
    const published = await publishTeam(ctx.p, created.slug, null, { token, tokenRemote: created.remote });
    // Every Mac checks the org's signatures against the keys the forge lists, the creator's own Macs included.
    if (created.keyUnregistered !== undefined) {
      return { state: "partial", detail: `${published.detail}, but your signing key is not on your forge account yet: ${created.keyUnregistered}`, remedy: "Run rt team keys register" };
    }
    return { state: "done", detail: published.detail };
  } catch (err) {
    if (err instanceof UserActionableError) {
      logFailureDetail(err);
      const withheld = withheldPublishHost(created.remote, token, confirmedForgeHost(ctx.p));
      if (withheld !== null && isValidHostname(withheld) && (err.code === "push-denied" || err.code === "team-pull-only")) {
        return { state: "failed", detail: err.message, remedy: `Confirm ${withheld} as your GitLab host, then Retry. Run rt setup gitlab connect --host ${withheld}` };
      }
      if (err.code === "push-denied") return { state: "failed", detail: err.message, remedy: "Check your push access to the team repo, then Retry" };
      return { state: "failed", detail: err.message, ...remedyFrom(err) };
    }
    return toFailedOutcome(err);
  }
}

/** `no-join-intent` (the real code `joinRedeem` throws for this) only ever means one thing at this point in the run: `applies()` gated this step in from a `ctx.intent` snapshot taken before the run started, and a prior drive of this exact step already redeemed the invite and cleared it — `joinRedeem` clears intent on full success. That is a completed join, not a missing one. */
function noJoinIntentOnDisk(ctx: ApplyContext): boolean {
  const intent = readIntent(ctx.p);
  return intent?.mode !== "join" || !intent.join;
}

/** A joined team with no stored board token is never "done": `partial` keeps the Install screen on the remedy instead of advancing past it. */
export function outcomeFromJoin(result: JoinResult): StepOutcome {
  if (result.access === "ok") {
    if (result.peering === "unavailable") {
      return { state: "partial", detail: result.message, ...(result.peeringFix !== undefined ? { remedy: result.peeringFix } : {}) };
    }
    return { state: "done", detail: result.message };
  }
  if (result.access === "denied") {
    return { state: "failed", detail: result.message, remedy: result.invitation ? "Accept the GitHub invitation or ask the owner for access, then Retry" : "Ask the owner to grant access, then Retry" };
  }
  return { state: "failed", detail: result.message, remedy: "Check your network, then Retry" };
}

/** Both post-redeem errors fire after the invite is spent, so their fix is never "get a new code". */
export function outcomeFromJoinError(err: unknown): StepOutcome {
  if (err instanceof UserActionableError) logFailureDetail(err);
  if ((err instanceof JoinKeyExchangeError || err instanceof JoinPeeringStoreError) && err.detail) {
    logCliEvent("warn", "setup", err.message, { detail: err.detail });
  }
  if (err instanceof JoinKeyExchangeError) {
    return {
      state: "failed",
      detail: err.message,
      remedy: "Unlock your keychain, then Retry. The invite is already redeemed, so Retry resumes here without a new code",
    };
  }
  if (err instanceof JoinPeeringStoreError) {
    return {
      state: "failed",
      detail: err.message,
      remedy: "Fix the secrets store (Retry from the home repo step if it never ran), then Retry. The invite is already redeemed, so Retry resumes here without a new code",
    };
  }
  if (err instanceof UserActionableError && err.code === "roster-not-ready") {
    return { state: "failed", detail: err.message, remedy: "Retry in a minute. You do not need a new code" };
  }
  if (err instanceof UserActionableError && err.code === "secrets-store-not-ready") {
    return { state: "failed", detail: err.message, remedy: "Retry from the home repo step, or run rt home init, then Retry. No new code is needed" };
  }
  if (err instanceof UserActionableError) return { state: "failed", detail: err.message, ...remedyFrom(err) };
  return toFailedOutcome(err);
}

const ALREADY_JOINED: StepOutcome = { state: "skipped", detail: "Already joined; no invite in progress" };

async function teamJoinRun(ctx: ApplyContext): Promise<StepOutcome> {
  if (noJoinIntentOnDisk(ctx)) return ALREADY_JOINED;

  // realJoinRedeemSeams()'s ageKeySeam is overridden with ctx.secrets.ageKeySeam
  // — the one already threaded through the whole apply run (and what tests
  // fake) — so join's own key exchange never reaches for a second,
  // independently-real keychain seam. ctx.teamSecrets is the same discipline
  // for the team-secret (switchboard token) read.
  const seams = {
    ...realJoinRedeemSeams(),
    ageKeySeam: ctx.secrets.ageKeySeam,
    forgeToken: (_p: unknown, remote: string) => forgeTokenFor(ctx, remote),
    localStoreReady: () => personalStoreReady(ctx.secrets),
    writeLocalSecret: (key: string, value: string) => writeSecret("rt", key, value, ctx.secrets),
    readLocalSecret: (key: string) => readSecret("rt", key, ctx.secrets),
  };

  try {
    const outcome = outcomeFromJoin(await joinRedeem(ctx.p, ctx.relay, ctx.teamSecrets, {}, seams));
    // joinRedeem deletes the intent on success, so repos.clone in a resumed Install reads the join from here.
    // A join run on its own (the Join page) comes before the checklist shows the repo rows, so Install clones their defaults.
    if ((outcome.state === "done" || outcome.state === "partial") && ctx.only === undefined) markJoining(ctx.p);
    return outcome;
  } catch (err) {
    return outcomeFromJoinError(err);
  }
}

/** A create or join that stopped partway leaves a folder without these, and must run again. */
function teamCloned(ctx: ApplyContext): boolean {
  if (ctx.team.slug === "" || !discoverOrgs(ctx.p).includes(ctx.team.slug)) return false;
  const config = ctx.p.readFile(join(orgDirUnder(ctx.p.home, ctx.team.slug), ".git", "config"));
  return config !== null && parseOriginUrl(config) !== null;
}

const HOME_STEPS: StepId[] = ["home.init", "home.restore"];

export const teamCreateStep: StepDef = {
  reloadsTeam: true,
  id: "team.create",
  feedsIntercepts: true,
  title: "Create your team",
  kind: "rt",
  prerequisites: HOME_STEPS,
  satisfied: teamCloned,
  applies: (ctx) => ctx.intent?.mode === "create" || (ctx.teamOfOne && ctx.intent === null && ctx.team.slug === ""),
  run: teamCreateRun,
};

export const teamJoinStep: StepDef = {
  reloadsTeam: true,
  id: "team.join",
  feedsIntercepts: true,
  title: "Join your team",
  kind: "rt",
  prerequisites: HOME_STEPS,
  satisfied: teamCloned,
  applies: (ctx) => ctx.intent?.mode === "join",
  run: teamJoinRun,
};

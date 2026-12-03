/**
 * rt team review <scope> [--keep | --put-back] [--team <org>] [--json]
 *
 * A scope held because its latest change was signed by someone who lost access waits for an owner. This shows that
 * change and settles it: keep re-signs it as the reviewer, put back reverts it to the last accepted link. The console's
 * held change card reads `--json` and runs the two flags.
 */

import type { CommandContext } from "../lib/command-tree.ts";
import { exitUserError, UserActionableError } from "../lib/errors.ts";
import { envelope } from "../lib/setup/contract.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { discoverOrgs } from "../lib/setup/team-settings.ts";
import { manifestAt, scopeName } from "../lib/team/signing/commit-signed.ts";
import { manifestHash } from "../lib/team/signing/manifest.ts";
import { orgContext, realOrgSigning, type OrgContext, type OrgSigning } from "../lib/team/signing/org-writes.ts";
import { holdsScopeRole, keepScope, revertScope } from "../lib/team/signing/revert.ts";
import type { ScopeId } from "../lib/team/signing/types.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import * as out from "../lib/ui/out.ts";
import { select } from "../lib/ui/prompts.ts";
import { usageFailure } from "../lib/ui/usage.ts";

const USAGE = "rt team review <scope> [--keep | --put-back] [--team <org>] [--json]";

export interface ReviewDeps {
  probes: Probes;
  /** The --json envelope line only; human text goes through lib/ui/out.ts. */
  print: (s: string) => void;
  isTTY: () => boolean;
  /** Asks at a terminal; null when the person backs out. */
  choose: (question: string) => Promise<"keep" | "put-back" | null>;
  /** At a terminal with no scope named: picks one of the held scopes. */
  pickScope?: (scopes: ScopeId[]) => Promise<ScopeId | null>;
  signing?: OrgSigning;
}

export function realReviewDeps(): ReviewDeps {
  return {
    probes: createRealProbes(),
    print: (s) => out.payload(`${s}\n`),
    isTTY: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    choose: async (question) => {
      const picked = await select({
        message: question,
        options: [
          { value: "keep", label: "Keep it", hint: "re-sign the change as you" },
          { value: "put-back", label: "Put it back", hint: "revert to the last change rt accepted" },
        ],
      });
      return picked === "keep" || picked === "put-back" ? picked : null;
    },
    pickScope: async (scopes) => (await select({ message: "Which held change do you want to review?", options: scopes.map((s) => ({ value: s, label: scopeName(s) })) })) as ScopeId,
  };
}

export type HeldChange = {
  scope: ScopeId;
  signer: string;
  signedAt: string;
  files: { path: string; change: "added" | "removed" | "changed" }[];
  lastAccepted: { seq: number; commit: string } | null;
};

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function pickOrg(p: Probes, args: string[]): string {
  const named = flag(args, "--team");
  if (named !== undefined) {
    if (named === "" || named.startsWith("--")) throw new UserActionableError("usage", "Name the org after --team", {}, { next: USAGE });
    return named;
  }
  const orgs = discoverOrgs(p);
  if (orgs.length === 1) return orgs[0]!;
  if (orgs.length === 0) throw new UserActionableError("org-not-on-this-mac", "This Mac has no org clone", {}, { next: "rt team join" });
  throw new UserActionableError("usage", "This Mac has more than one org; say which one", {}, { next: USAGE });
}

const NO_SCOPE = () => new UserActionableError("usage", "Say which scope to review: org or a team's name", {}, { next: USAGE });

/** `org`, a team's name, or `team:<name>`; null when none is named. */
function parseScope(args: string[]): ScopeId | null {
  const valued = new Set(["--team"]);
  const raw = args.find((a, i) => !a.startsWith("--") && !valued.has(args[i - 1] ?? ""));
  if (raw === undefined) return null;
  if (raw === "org") return "org";
  return `team:${raw.startsWith("team:") ? raw.slice("team:".length) : raw}`;
}

/** The picker a missing scope gets at a terminal; anywhere else it is the usage error. */
async function pickHeldScope(deps: ReviewDeps, slug: string, json: boolean): Promise<ScopeId> {
  if (!deps.isTTY() || json || process.env.RT_BATCH) throw NO_SCOPE();
  const c = await orgContext(deps.probes, slug, { signing: deps.signing ?? realOrgSigning() });
  const held = (Object.entries(c.record?.outcomes ?? {}) as [ScopeId, { kind: string }][]).filter(([s, o]) => o.kind === "stale-signer" && c.record?.local[s] === undefined).map(([s]) => s);
  if (held.length === 0) throw new UserActionableError("review-nothing-held", `Nothing in the ${slug} org waits for a review`);
  const picked = await (deps.pickScope ?? realReviewDeps().pickScope!)(held);
  if (picked === null) throw NO_SCOPE();
  return picked;
}

type Held = { c: OrgContext; scope: ScopeId; change: HeldChange };

async function heldChange(deps: ReviewDeps, slug: string, scope: ScopeId): Promise<Held> {
  const c = await orgContext(deps.probes, slug, { signing: deps.signing ?? realOrgSigning() });
  if (!c.signed || c.record === null) throw new UserActionableError("review-not-signed", `The ${slug} org's data is not signed on this Mac, so there is nothing to review`);
  const outcome = c.record.outcomes[scope];
  if (outcome?.kind !== "stale-signer") throw new UserActionableError("review-nothing-held", `Nothing in ${scopeName(scope)} waits for a review`);
  if (c.record.local[scope] !== undefined) throw new UserActionableError("review-decided", `You already decided on the change to ${scopeName(scope)}`, {}, { why: "rt publishes that decision with the next push, and a second one would split the org's history." });
  if (outcome.link === undefined) throw new UserActionableError("review-needs-a-check", `rt needs a fresh check of ${scopeName(scope)} first`, {}, { next: `rt team pull --team ${slug}` });
  // The held link itself, never whatever sits at the tip on top of it.
  const stale = await manifestAt(c.git, outcome.link.commit, scope);
  if (stale === null || manifestHash(stale) !== outcome.link.manifestHash) throw new UserActionableError("review-unreadable", `rt cannot read the held change to ${scopeName(scope)}`);
  const before = outcome.at === null ? null : await manifestAt(c.git, outcome.at.commit, scope);
  const was = new Map((before?.body.files ?? []).map((f) => [f.path, f]));
  const now = new Map(stale.body.files.map((f) => [f.path, f]));
  const files: HeldChange["files"] = [];
  for (const [path, f] of now) {
    const old = was.get(path);
    if (old === undefined) files.push({ path, change: "added" });
    else if (old.sha256 !== f.sha256 || old.mode !== f.mode) files.push({ path, change: "changed" });
  }
  for (const path of was.keys()) if (!now.has(path)) files.push({ path, change: "removed" });
  files.sort((a, b) => a.path.localeCompare(b.path));
  const signedAt = (await c.git.run(["log", "-1", "--format=%cI", outcome.link.commit])).stdout.trim();
  return {
    c,
    scope,
    change: { scope, signer: stale.body.signer.username, signedAt, files, lastAccepted: outcome.at === null ? null : { seq: outcome.at.seq, commit: outcome.at.commit } },
  };
}

async function mayReview(deps: ReviewDeps, slug: string, h: Held): Promise<string> {
  const username = readTeamLocal(deps.probes, slug).forgeUsername ?? null;
  if (username === null || !(await holdsScopeRole(h.c.git, h.c.record!, h.scope, username))) {
    throw new UserActionableError("review-not-allowed", `${username ?? "This Mac's user"} cannot review ${scopeName(h.scope)}: only its owners, an org admin or an org owner can`);
  }
  return username;
}

async function reviewer(deps: ReviewDeps, slug: string) {
  const signer = await (deps.signing ?? realOrgSigning()).signer(deps.probes, slug);
  if (signer === null) throw new UserActionableError("review-held", "rt held the review: this Mac has no signing key", {}, { next: "rt team keys register" });
  return signer;
}

/** Keep: the held link's own files, signed by the reviewer as its next link. */
async function keep(deps: ReviewDeps, slug: string, h: Held): Promise<string> {
  const r = await keepScope({ git: h.c.git, p: deps.probes, org: slug, record: h.c.record!, scope: h.scope, signer: await reviewer(deps, slug), identity: h.c.identity, branch: h.c.branch });
  if ("skipped" in r) throw new UserActionableError("review-held", `rt held the review: ${r.skipped.replace(/\.$/, "")}`);
  return r.commit;
}

async function putBack(deps: ReviewDeps, slug: string, h: Held): Promise<string> {
  const r = await revertScope({ git: h.c.git, p: deps.probes, org: slug, record: h.c.record!, scope: h.scope, signer: await reviewer(deps, slug), identity: h.c.identity, branch: h.c.branch, allow: ["stale-signer"] });
  if ("skipped" in r) throw new UserActionableError("review-held", `rt held the review: ${r.skipped.replace(/\.$/, "")}`);
  return r.commit;
}

function changeBlocks(change: HeldChange) {
  return [
    out.line("needs-you", `${scopeName(change.scope)}'s latest change was signed by someone who no longer has access`, change.signer),
    out.kv("signed", change.signedAt),
    out.table(change.files.map((f) => [f.path, f.change]), ["file", "change"]),
  ];
}

function exitReviewError(err: unknown, json: boolean, deps: ReviewDeps): never {
  if (!(err instanceof UserActionableError)) throw err;
  if (err.code === "usage" && !json && err.next) {
    out.fail(usageFailure(err.message, err.next));
    process.exit(2);
  }
  if (!json && err.code === "review-not-allowed") {
    out.note(out.line("refused", err.message));
    process.exit(2);
  }
  exitUserError(err, json, deps.print);
}

export async function teamReview(args: string[], _ctx: CommandContext = {}, deps: ReviewDeps = realReviewDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  try {
    const keepIt = args.includes("--keep");
    const putItBack = args.includes("--put-back");
    if (keepIt && putItBack) throw new UserActionableError("usage", "Pick one of --keep and --put-back", {}, { next: USAGE });
    const slug = pickOrg(deps.probes, args);
    const scope = parseScope(args) ?? (await pickHeldScope(deps, slug, json));
    const held = await heldChange(deps, slug, scope);
    // Before the --json view too: the console offers its buttons only to someone who can press them.
    await mayReview(deps, slug, held);
    if (json && !keepIt && !putItBack) return deps.print(JSON.stringify(envelope(held.change)));
    let decision: "keep" | "put-back" | null = keepIt ? "keep" : putItBack ? "put-back" : null;
    if (decision === null) {
      if (!deps.isTTY() || process.env.RT_BATCH) {
        throw new UserActionableError("review-needs-a-choice", `Say what to do with the held change to ${scopeName(scope)}`, {}, {
          why: "With no terminal to ask at, pass --keep to re-sign it as you, or --put-back to revert it.",
          next: `rt team review ${scope === "org" ? "org" : scope.slice("team:".length)} --put-back --team ${slug}`,
        });
      }
      out.print(...changeBlocks(held.change));
      decision = await deps.choose(`${scopeName(scope)}: keep it (re-sign as you) or put it back?`);
      if (decision === null) return;
    }
    const commit = decision === "keep" ? await keep(deps, slug, held) : await putBack(deps, slug, held);
    if (json) return deps.print(JSON.stringify(envelope({ scope, decision, commit })));
    out.print(
      out.line("done", decision === "keep" ? `Kept the change to ${scopeName(scope)}, signed as you` : `Put ${scopeName(scope)} back to its last accepted change`, commit.slice(0, 12)),
      out.callout("next", ["It reaches the org with your next push: ", out.cmd(`rt team push --team ${slug}`)]),
    );
  } catch (err) {
    exitReviewError(err, json, deps);
  }
}

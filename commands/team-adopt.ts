/**
 * rt team adopt [<scope>] [--team <org>]: an org owner picks a side where the walk cannot decide (lib/team/adopt.ts).
 * It asks at a terminal, has no flag that skips a question, and is not a verb agents may run.
 */

import { join } from "path";
import type { CommandContext } from "../lib/command-tree.ts";
import { UserActionableError } from "../lib/errors.ts";
import { orgDirUnder } from "../lib/rt-paths.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { discoverOrgs, parseOriginUrl, readUserIntegrationOverrides } from "../lib/setup/team-settings.ts";
import { adoptPick, findStuck, unusedChoicesNow, type AdoptContext, type Side, type Stuck } from "../lib/team/adopt.ts";
import { forgeTokenLookupReal } from "../lib/team/forge-token.ts";
import { checkedOutBranch } from "../lib/team/org-branch.ts";
import { rolesFor, roleFor } from "../lib/team/roles.ts";
import { orgIdentityOf, readableTrustRecord } from "../lib/team/signing/anchor.ts";
import { forgeRefOf } from "../lib/team/signing/forge-call.ts";
import { gitAt, type Git } from "../lib/team/signing/git.ts";
import { realLiveChecks } from "../lib/team/signing/live-checks.ts";
import type { LiveChecks, OrgIdentity, ScopeId } from "../lib/team/signing/types.ts";
import type { Choice } from "../lib/team/signing/walk.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import * as out from "../lib/ui/out.ts";
import type { Block } from "../lib/ui/protocol.ts";
import { confirm as confirmPrompt, select } from "../lib/ui/prompts.ts";
import { TEAM_NAME_RE } from "../packages/rt-client/src/settings/stores.ts";
import { gatedToken } from "./team-keys.ts";

export interface AdoptDeps {
  probes: Probes;
  isTTY: () => boolean;
  pick: (question: string, options: { value: string; label: string }[]) => Promise<string | null>;
  confirm: (message: string) => Promise<boolean>;
  identity: (p: Probes, slug: string) => OrgIdentity | null;
  live: (p: Probes, slug: string, branch: string, git: Git) => Promise<LiveChecks>;
  now: () => Date;
}

function originOf(p: Probes, slug: string): string | null {
  const config = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  return config === null ? null : parseOriginUrl(config);
}

export function realAdoptDeps(): AdoptDeps {
  return {
    probes: createRealProbes(),
    isTTY: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    pick: async (question, options) => (await select({ message: question, options })) ?? null,
    confirm: (message) => confirmPrompt({ message }),
    identity: (p, slug) => {
      const remote = originOf(p, slug);
      return remote === null ? null : orgIdentityOf(remote);
    },
    live: async (p, slug, branch, git) => {
      const remote = originOf(p, slug);
      if (remote === null) throw new UserActionableError("adopt-no-remote", "This Mac's org copy has no remote, so rt cannot check the org's signatures");
      const ref = forgeRefOf(remote, gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost));
      if (ref === null) throw new UserActionableError("adopt-no-forge", "rt cannot check signatures on this org's forge");
      return realLiveChecks(p, ref, branch, git);
    },
    now: () => new Date(),
  };
}

const USAGE = "rt team adopt <scope> [--team <org>]";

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

const scopeWords = (scope: ScopeId): string => (scope === "org" ? "the org's shared files" : `the ${scope.slice("team:".length)} team`);

function scopeOf(arg: string): ScopeId {
  if (arg === "org") return "org";
  const team = arg.startsWith("team:") ? arg.slice("team:".length) : arg;
  if (!TEAM_NAME_RE.test(team)) throw new UserActionableError("usage", `${JSON.stringify(arg)} is not a scope`, {}, { why: "Name org, or a team.", next: USAGE });
  return `team:${team}`;
}

function sideBlocks(s: Side): Block[] {
  const links = s.links.length === 0 ? "no signed change to this scope" : s.links.map((l) => `seq ${l.seq} by ${l.signer} in ${l.commit.slice(0, 12)}`).join("; ");
  return [out.section(s.title, undefined, out.kv("signed changes", links), out.kv("files changed", s.files.length === 0 ? "none" : s.files.join(", ")))];
}

function shownStuck(scope: ScopeId, stuck: Exclude<Stuck, { kind: "none" }>): Block[] {
  if (stuck.kind === "restore") {
    return [
      out.line("needs-you", `rt stopped restoring ${scopeWords(scope)}`, "The history and this Mac hold different changes"),
      out.kv("this Mac holds", stuck.mine.length === 0 ? "nothing past the shared change" : stuck.mine.map((l) => `seq ${l.seq} by ${l.signer}`).join("; ")),
      ...sideBlocks(stuck.history),
      ...stuck.also.flatMap((a) => [
        out.line("needs-you", `It also restores ${scopeWords(a.scope)}`, "The history and this Mac hold different changes there too"),
        out.kv("this Mac holds", a.mine.length === 0 ? "nothing past the shared change" : a.mine.map((l) => `seq ${l.seq} by ${l.signer}`).join("; ")),
        ...sideBlocks(a.history),
      ]),
    ];
  }
  const what = stuck.kind === "merge" ? `A merge in ${stuck.merge.slice(0, 12)} joined two sides rt cannot choose between` : `Two changes to ${scopeWords(scope)} follow the same change at seq ${stuck.at.seq}`;
  return [out.line("needs-you", what), ...stuck.sides.flatMap(sideBlocks)];
}

/** Org owners only, at a terminal: shows what is stuck for a scope, takes the owner's pick, and walks from it. */
export async function teamAdopt(args: string[], _ctx: CommandContext = {}, deps: AdoptDeps = realAdoptDeps()): Promise<void> {
  if (!deps.isTTY()) {
    throw new UserActionableError("adopt-needs-terminal", "Adopting needs a terminal", {}, { why: "It changes what this Mac trusts, so a person picks and confirms it." });
  }
  const p = deps.probes;
  const slug = pickOrg(p, args);
  if (roleFor(p, slug).kind !== "org-owner") {
    const owners = rolesFor(p, slug).owners;
    throw new UserActionableError("adopt-not-owner", "Only an org owner can adopt", {}, { why: owners.length > 0 ? `Ask ${owners.join(", ")} to run it.` : "Ask an org owner to run it." });
  }
  const by = readTeamLocal(p, slug).forgeUsername;
  if (by === undefined) throw new UserActionableError("adopt-no-username", "rt does not know your forge username on this Mac", {}, { next: "rt setup apply --only team.identity" });
  const dir = orgDirUnder(p.home, slug);
  const branch = await checkedOutBranch(p, dir);
  if (branch === null) throw new UserActionableError("org-detached", `Your copy of the ${slug} org has no branch checked out`);
  const record = readableTrustRecord(slug, branch, p.home);
  if (record === null) throw new UserActionableError("adopt-not-anchored", "This Mac does not trust the org's signed data yet, so there is nothing to adopt from", {}, { next: "rt team anchor accept" });
  const identity = deps.identity(p, slug);
  if (identity === null) throw new UserActionableError("adopt-no-forge", "rt cannot check signatures on this org's forge");
  const git = gitAt(dir);
  const head = (await git.run(["rev-parse", "HEAD"])).stdout.trim();
  const fetched = await git.run(["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]);
  const tip = fetched.code === 0 ? fetched.stdout.trim() : head;
  const c: AdoptContext = { git, org: slug, branch, identity, tip, head, live: await deps.live(p, slug, branch, git) };

  // Every way out of the run shows the picks this Mac holds that decide nothing, with why; listing them never fails the run.
  const showUnused = async () => {
    try {
      const now = readableTrustRecord(slug, branch, p.home);
      const unused = now === null ? [] : await unusedChoicesNow(c, now);
      if (unused.length > 0) out.print(out.section("Picks that decided nothing", undefined, ...unused.map((u) => out.kv(u.choice.keep.slice(0, 12), u.reason))));
    } catch {
      // The list is a courtesy; whatever stopped the run is what the person needs to see.
    }
  };

  const positional = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--team");
  let scope: ScopeId;
  if (positional[0] !== undefined) scope = scopeOf(positional[0]);
  else {
    const held = (Object.entries(record.outcomes) as [ScopeId, { kind: string }][]).filter(([, o]) => o.kind !== "accepted").map(([s]) => s);
    if (held.length === 0) {
      out.print(out.line("done", `Nothing in ${slug} is held on this Mac`));
      await showUnused();
      return;
    }
    const picked = await deps.pick("Which scope?", held.map((s) => ({ value: s, label: scopeWords(s) })));
    if (picked === null) {
      await showUnused();
      return;
    }
    scope = picked as ScopeId;
  }

  let adoptedAny = false;
  let restored = false;
  // Merge picks made in this run and not saved yet: an inner one waits until the merges out of it are decided too.
  let pending: Choice[] = [];
  const stopWith = async (title: string) => {
    out.note(out.line("refused", pending.length > 0 ? `${title}; the picks so far wait on the merge that is still open, so they were not kept` : title));
    await showUnused();
  };
  for (;;) {
    const current = readableTrustRecord(slug, branch, p.home);
    if (current === null) throw new UserActionableError("adopt-not-anchored", "This Mac's trust record went away while adopting, so nothing more changed", {}, { next: "rt team anchor accept" });
    const stuck = await findStuck(c, current, scope, pending);
    if (stuck.kind === "none") {
      if (!adoptedAny) {
        out.print(out.line("done", `Nothing is stuck for ${scopeWords(scope)}`, "There is no stopped restore, undecided merge or fork to pick"));
        await showUnused();
      }
      break;
    }
    out.print(...shownStuck(scope, stuck));
    let keep: string;
    if (stuck.kind === "restore") {
      keep = stuck.history.keep;
    } else {
      const picked = await deps.pick("Which side should this Mac trust?", stuck.sides.map((s) => ({ value: s.keep, label: s.title })));
      if (picked === null) {
        await stopWith("Nothing changed: no side was picked");
        return;
      }
      keep = picked;
    }
    const restoring = stuck.kind === "restore" ? [scope, ...stuck.also.map((a) => a.scope)].map(scopeWords).join(" and ") : "";
    const question = stuck.kind === "restore" ? `Accept the chain in the history for ${restoring}, and drop what this Mac held past it?` : `Trust the side you picked for ${scopeWords(scope)}?`;
    if (!(await deps.confirm(question))) {
      await stopWith("Nothing changed: this Mac keeps what it trusts now");
      return;
    }
    let result: Awaited<ReturnType<typeof adoptPick>>;
    try {
      result = await adoptPick(c, { scope, stuck, keep, by, now: deps.now(), pending, seen: current });
    } catch (err) {
      await showUnused();
      throw err;
    }
    if (!result.saved) {
      pending = result.pending;
      out.print(out.line("pending", "That decides the merge inside; another merge out of it is still open"));
      continue;
    }
    pending = [];
    adoptedAny = true;
    restored ||= stuck.kind === "restore";
    out.print(out.line("done", `This Mac now trusts ${scopeWords(scope)} from your pick`));
    if (result.unusedChoices.length > 0) {
      out.print(out.section("Picks that decided nothing", undefined, ...result.unusedChoices.map((u) => out.kv(u.choice.keep.slice(0, 12), u.reason))));
    }
    break;
  }
  if (!adoptedAny) return;
  out.print(
    ...(restored ? [out.callout("note", "Re-apply any lost changes you still want as new signed changes, and re-anchor the Macs that stay rewound.")] : []),
    out.callout("note", "This choice lives on this Mac only. Other Macs follow it only through an anchor issued after it."),
    out.callout("next", ["Re-anchor others with ", out.cmd("rt team anchor issue <username>")]),
  );
}


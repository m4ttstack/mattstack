/**
 * `rt team publish` — the push half of team creation, split out from
 * `createTeam` so Install can retry a push independently of re-scaffolding
 * (a scaffold commit that landed but never reached the remote, a token that
 * expired between create and Install).
 */

import { forgeTokenKey, gitWithRtCredential } from "./git-credential.ts";
import { mayOfferGitLabToken, mayOfferToken } from "./forge-token.ts";
import { confirmedForgeHost } from "./stored-forge-token.ts";
import { join } from "path";
import { orgStoreChangeRefusal } from "../../packages/rt-client/src/settings/org-store-guard.ts";
import { readTeamLocal } from "./team-local.ts";
import { isUnclaimed, orgRolesOf } from "./org-store-scope.ts";
import { parseStoreTextStrict, type StoreFile } from "../../packages/rt-client/src/settings/stores.ts";
import { validateSlug } from "../secrets/store.ts";
import { UserActionableError } from "../errors.ts";
import type { ExecResult, Probes } from "../setup/probes.ts";
import { hostFromRemote, parseOriginUrl, stripUserinfo } from "../setup/team-settings.ts";
import { withoutUrls } from "./redact.ts";
import { CommitFailedError, type CommitSignedResult } from "./signing/commit-signed.ts";
import { commitInOrgWhole, type OrgSigning } from "./signing/org-writes.ts";
import { REPO_HIDDEN_PATTERN } from "./repo-access.ts";
import { assertMayWrite, roleFor, rolesFor } from "./roles.ts";
import { isOrgAdmin, mayWritePath, orgOwnersAsk, ownedRoots, roleOf, writeRefusalFor } from "../../packages/rt-client/src/settings/org-roles.ts";
import { unpublishedPaths } from "./publish-history.ts";
import { containsCommit, remoteHead, remoteMovedPast } from "./remote-head.ts";
import { orgBranch } from "./org-branch.ts";
import { headHoldsOrgStore } from "./org-layout.ts";
import { DATA_BRANCH_WARNING, DATA_README, DATA_README_REL, markerState } from "./org-marker.ts";
import { assertOriginTakesNewOrg, pendingPointer, publishPointer } from "./org-data-branch.ts";
import { orgDirUnder } from "../rt-paths.ts";
import { orgIsSigned } from "../../packages/rt-client/src/settings/trust-serve.ts";
import { unsignedAhead } from "./signing/checked-pull.ts";
import { gitAt, isAncestor } from "./signing/git.ts";
import { loadTrustRecord } from "./signing/trust-store.ts";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";

export interface PublishTeamResult {
  remote: string;
  pushed: boolean;
  detail: string;
}

/** git's own auth-failure phrasing on a denied push — distinguishes a credentials problem (user-actionable) from every other push failure. Exported for join.ts, which classifies `git ls-remote`/`git clone` failures the same way. */
export const AUTH_FAILURE_PATTERN = new RegExp(`authentication failed|permission denied|could not read username|denied to|403|access denied|${REPO_HIDDEN_PATTERN.source}`, "i");

/** git's non-fast-forward rejection: the contract requires an existing EMPTY repo, so on a clone that has never pushed this shape means the pasted/created remote already has commits. A hook's `[remote rejected]` is not one. */
const REJECTED_PATTERN = /\[rejected\]|fetch first|non-fast-forward/i;

/** Classifies a failed `git push` into a typed, redacted error — never a plain `Error` that would crash the caller instead of rendering. */
function classifyPushFailure(result: ExecResult, branch: string, tracked: boolean): UserActionableError {
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.code === 128 && AUTH_FAILURE_PATTERN.test(text)) {
    return new UserActionableError("push-denied", "The forge would not let rt push to the team repo", {}, { why: "Check that you can push to it.", log: withoutUrls(text.trim()) });
  }
  if (!tracked && REJECTED_PATTERN.test(text)) {
    return new UserActionableError("remote-not-empty", "The team repo already has commits", {}, {
      why: "rt starts a team in an empty repo.",
      log: `the remote already has commits rt can't fast-forward past; rt team create expects an existing EMPTY repository: ${withoutUrls(text.trim())}`,
    });
  }
  return new UserActionableError("push-failed", "rt could not push the team repo", {}, { log: `git push -u origin ${branch} failed (exit ${result.code}): ${withoutUrls(text.trim())}` });
}

/** Files at the data branch's root that only an org admin changes. */
const ADMIN_ROOT_FILES = [".gitignore", DATA_README_REL];

/**
 * An admin's publish from the data branch brings its README to the words
 * every Mac's rt carries, so a forge maintainer reading the branch is told
 * what it is. Any other branch, or a member, is left alone.
 */
async function commitDataReadme(p: Probes, slug: string, dir: string, branch: string, signing?: OrgSigning): Promise<void> {
  const own = markerState(p, dir);
  if (own.kind !== "org" || own.dataBranch !== branch || !isOrgAdmin(roleFor(p, slug))) return;
  if ((await headHoldsOrgStore(p.exec, dir)) !== true) return;
  const file = join(dir, DATA_README_REL);
  const current = p.readFile(file);
  // An older rt's words still carry the warning; rewriting them would make two admins on different releases flip the file on every publish.
  if (current !== null && current.includes(DATA_BRANCH_WARNING)) return;
  p.writeFile(file, DATA_README);
  const add = await p.exec(["git", "add", "--", DATA_README_REL], { cwd: dir });
  const failed = (r: { stdout: string; stderr: string }) =>
    new UserActionableError("git-commit-failed", "rt could not commit the data branch's README", {}, { log: withoutUrls(`${r.stdout}\n${r.stderr}`.trim()) });
  if (add.code !== 0) throw failed(add);
  let made: CommitSignedResult;
  try {
    made = await commitInOrgWhole(p, slug, { message: "team: say what the data branch is", paths: [DATA_README_REL], dir, ...(signing === undefined ? {} : { signing }) });
  } catch (err) {
    if (err instanceof CommitFailedError) throw failed(err.result);
    throw err;
  }
}

async function currentOrigin(p: Probes, dir: string): Promise<string | null> {
  const raw = p.readFile(join(dir, ".git", "config"));
  return raw !== null ? parseOriginUrl(raw) : null;
}

/**
 * The host whose GitLab token `rt git credential` would refuse for `remote`,
 * or null when the token may be offered (or there is none). The gate in
 * `publishTeam` and the setup remedy both read it, so they cannot disagree.
 */
export function withheldPublishHost(remote: string, token: string | null | undefined, confirmedHost: string | null): string | null {
  if (!token || !/^https:\/\//i.test(remote) || forgeTokenKey(remote) !== "gitlabToken") return null;
  return mayOfferGitLabToken(remote, confirmedHost) ? null : hostFromRemote(remote);
}

/** `opts.tokenRemote` is the remote `opts.token` was looked up for; rt offers its helper for that https host only, where `rt git credential` would answer. */
export async function publishTeam(p: Probes, slug: string, remote: string | null, opts: { token?: string | null; tokenRemote?: string | null; signing?: OrgSigning } = {}): Promise<PublishTeamResult> {
  try {
    validateSlug(slug);
  } catch (err) {
    // validateSlug's own error isn't a UserActionableError — this is the one
    // place that would let an unvalidated `--team ../../some-repo` resolve
    // to a directory outside orgsDir() and run git there.
    throw new UserActionableError("invalid-team-slug", "That is not a team name rt can use", {}, { log: err instanceof Error ? err.message : String(err) });
  }
  // A pending org store change may itself remove this Mac's role, so a clone's refusal waits for the guard below, which judges by the remote's roles.
  let deferredRefusal: UserActionableError | null = null;
  if (ownedRoots(roleFor(p, slug)).length === 0) {
    try {
      assertMayWrite(p, slug, ORG_STORE_REL);
    } catch (err) {
      if (!p.exists(join(orgDirUnder(p.home, slug), ".git"))) throw err;
      if (!(err instanceof UserActionableError)) throw err;
      deferredRefusal = err;
    }
  }

  const dir = orgDirUnder(p.home, slug);
  if (!p.exists(dir)) {
    throw new UserActionableError("no-team-zone", `The ${slug} team is not on this Mac`, {}, { next: "rt team create" });
  }

  const branch = await orgBranch(p, dir);
  const ref = `refs/heads/${branch}`;

  if (deferredRefusal !== null && remote) throw deferredRefusal;
  if (remote) {
    const setUrl = await p.exec(["git", "remote", "set-url", "origin", remote], { cwd: dir });
    if (setUrl.code !== 0) {
      const add = await p.exec(["git", "remote", "add", "origin", remote], { cwd: dir });
      if (add.code !== 0) {
        throw new UserActionableError("git-remote-failed", "rt could not point the team repo at its remote", {}, {
          log: `git remote add origin failed (exit ${add.code}): ${withoutUrls(`${add.stdout}\n${add.stderr}`.trim())}`,
        });
      }
    }
  }

  const activeRemote = remote ?? (await currentOrigin(p, dir)) ?? "";
  const tokenRemote = opts.tokenRemote ?? activeRemote;
  const confirmed = confirmedForgeHost(p);
  const offerable = Boolean(opts.token) && withheldPublishHost(tokenRemote, opts.token, confirmed) === null && mayOfferToken(tokenRemote, confirmed);
  const token = offerable && opts.token ? opts.token : null;
  const inspectionFailure = () => new UserActionableError("team-pull-only", "rt could not check your pending changes", {}, { next: "rt team pull" });
  const destination = await p.exec(["git", "remote", "get-url", "--push", "--all", "origin"], { cwd: dir });
  const urls = destination.stdout.trim().split("\n").filter(Boolean);
  if (destination.code !== 0 || urls.length !== 1) throw inspectionFailure();
  const head = () => remoteHead(p, dir, urls[0]!, ref, token, tokenRemote);
  const base = await head();
  if (!base.ok) throw inspectionFailure();
  if (deferredRefusal === null) await commitDataReadme(p, slug, dir, branch, opts.signing);
  const pointer = await pendingPointer(p, dir, branch);
  if (pointer !== null) await assertOriginTakesNewOrg(p, dir, pointer, urls[0]!, token, tokenRemote);
  const pending = await unpublishedPaths((argv) => p.exec(argv, { cwd: dir }), base.sha ? `${base.sha}..${ref}` : ref);
  const orgMoved = () => new UserActionableError("org-moved", "The org repo has changes this Mac does not have yet", {}, {
    why: "Someone else pushed first, so pull their changes before you publish again.",
    next: `rt team pull --team ${slug}`,
    thenRun: `rt team publish --team ${slug}`,
  });
  if (pending === null) throw base.sha !== null && !(await containsCommit(p, dir, base.sha, ref)) ? orgMoved() : inspectionFailure();
  const cmd = gitWithRtCredential(["push", "-u", "origin", `${ref}:${ref}`], Boolean(token), { GIT_TERMINAL_PROMPT: "0" }, { remote: tokenRemote });
  const current = roleFor(p, slug);
  // Only a commit without the store reads as empty, as in the daemon's readStoreAt; any git failure stops the publish. Null: malformed.
  const show = async (rev: string | null): Promise<StoreFile | null> => {
    if (rev === null) return parseStoreTextStrict(ORG_STORE_REL, "{}");
    const listed = await p.exec(["git", "ls-tree", "--name-only", rev, "--", ORG_STORE_REL], { cwd: dir });
    if (listed.code !== 0) throw inspectionFailure();
    if (listed.stdout.trim() === "") return parseStoreTextStrict(ORG_STORE_REL, "{}");
    const shown = await p.exec(["git", "show", `${rev}:${ORG_STORE_REL}`], { cwd: dir });
    if (shown.code !== 0) throw inspectionFailure();
    return parseStoreTextStrict(ORG_STORE_REL, shown.stdout);
  };
  if (base.sha !== null && pending.includes(ORG_STORE_REL) && !(await containsCommit(p, dir, base.sha, ref))) throw orgMoved();
  // Judged by the roles the remote already holds, so a pending or uncommitted edit cannot grant itself the role that approves it.
  const before = await show(base.sha);
  if (before === null) throw inspectionFailure();
  const fromBase = base.sha === null ? null : orgRolesOf(before);
  if (base.sha !== null && fromBase === null) throw inspectionFailure();
  const baseRoles = fromBase !== null && !isUnclaimed(fromBase) ? fromBase : null;
  const judge = baseRoles === null ? current : roleOf(readTeamLocal(p, slug).forgeUsername ?? null, baseRoles);
  // A path needs both the remote's roles and this clone's current ones: the first stops a self-granted role, the second a revoked one.
  const refuse = (path: string) => {
    if (baseRoles !== null) {
      const refusal = writeRefusalFor(judge, baseRoles, path);
      if (refusal) throw new UserActionableError("team-pull-only", refusal.message, {}, { why: refusal.why });
    }
    assertMayWrite(p, slug, path);
  };
  const mayWrite = (path: string) => [judge, current].every((role) => mayWritePath(role, path) || (isOrgAdmin(role) && ADMIN_ROOT_FILES.includes(path)));
  if (deferredRefusal !== null && !pending.includes(ORG_STORE_REL)) throw deferredRefusal;
  if ((ownedRoots(judge).length === 0 || ownedRoots(current).length === 0) && !pending.includes(ORG_STORE_REL)) refuse(ORG_STORE_REL);
  if (pending.includes(ORG_STORE_REL)) {
    const after = await show(ref);
    if (after === null) {
      throw new UserActionableError("org-store-malformed", "The org's settings file you are publishing can't be read", {}, {
        why: `Fix the mistake in ${ORG_STORE_REL}, commit the fix, then publish again.`,
      });
    }
    const own = markerState(p, orgDirUnder(p.home, slug));
    const refusal = orgStoreChangeRefusal(judge, before, after, own.kind === "org" ? own.layout : 0);
    if (refusal) {
      const roles = baseRoles ?? rolesFor(p, slug);
      const why = writeRefusalFor(judge, roles, ORG_STORE_REL)?.why ?? orgOwnersAsk(roles);
      throw new UserActionableError("team-pull-only", refusal.replace(/\.$/, ""), {}, { why });
    }
  }
  for (const path of pending) {
    if (path === ORG_STORE_REL) continue;
    if (!mayWrite(path)) refuse(path);
  }
  await refuseUnsignedAhead(p, slug, dir, branch);
  const push = await p.exec(cmd.argv, { cwd: dir, env: cmd.env });

  if (push.code !== 0) {
    const text = `${push.stdout}\n${push.stderr}`;
    const tracked = (await p.exec(["git", "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`], { cwd: dir })).code === 0;
    // Unable to read the remote again, git's own non-fast-forward words are the best evidence it moved.
    const now = tracked ? await head() : null;
    if (now && (now.ok ? await remoteMovedPast(p, dir, now, ref) : REJECTED_PATTERN.test(text))) {
      throw new UserActionableError("org-moved", "The org repo has changes this Mac does not have yet", {}, {
        why: "Someone else pushed first, so pull their changes before you publish again.",
        next: `rt team pull --team ${slug}`,
        thenRun: `rt team publish --team ${slug}`,
        log: withoutUrls(text.trim()),
      });
    }
    throw classifyPushFailure(push, branch, tracked);
  }

  await publishPointer(p, dir, token, tokenRemote);
  const publicRemote = stripUserinfo(activeRemote);
  const stdout = push.stdout.trim();
  return { remote: publicRemote, pushed: true, detail: stdout ? withoutUrls(stdout) : `pushed to ${publicRemote}` };
}

/**
 * A signed org never takes a commit rt did not sign: a rebase finished by hand, or a commit made with plain git, waits
 * for rt team pull, which re-signs it.
 */
async function refuseUnsignedAhead(p: Probes, slug: string, dir: string, branch: string): Promise<void> {
  if (!orgIsSigned(slug, p.home)) return;
  const record = loadTrustRecord(slug, branch, p.home);
  const git = gitAt(dir);
  const tip = await git.run(["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}^{commit}`]);
  const head = await git.run(["rev-parse", "--verify", "HEAD"]);
  if (tip.code !== 0 || head.code !== 0 || record === null) return;
  const [t, h] = [tip.stdout.trim(), head.stdout.trim()];
  if (t === h || !(await isAncestor(git, t, h)) || !(await unsignedAhead(git, record, t, h))) return;
  throw new UserActionableError("org-unsigned-commits", "Your copy of the org has commits rt has not signed", {}, {
    why: "rt signs them when it brings in the org's changes, then they can be published.",
    next: `rt team pull --team ${slug}`,
    thenRun: `rt team publish --team ${slug}`,
  });
}

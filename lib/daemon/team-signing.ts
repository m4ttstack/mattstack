/**
 * The team snapshot engine's way through the choke points on a signed org: its commits go through `commitSigned`, its
 * pulls through `checkedPull`, and after a pull an owner's Mac reverts a scope changed outside mattstack and restores
 * history a force-push dropped.
 */

import { orgIsSigned } from "../../packages/rt-client/src/settings/trust-serve.ts";
import type { Probes } from "../setup/probes.ts";
import { checkedOutBranch } from "../team/org-branch.ts";
import { signedFromHistory } from "../team/signing/checked-pull.ts";
import { scopeName } from "../team/signing/commit-signed.ts";
import { gitAt, type Git } from "../team/signing/git.ts";
import { commitInOrg, pullOrg, realOrgSigning, type OrgSigning } from "../team/signing/org-writes.ts";
import { restoreRewound } from "../team/signing/restore.ts";
import { revertScope } from "../team/signing/revert.ts";
import { loadTrustRecord } from "../team/signing/trust-store.ts";
import type { SpecSigning } from "./home-snapshot.ts";
import { join } from "path";
import { getKvValue, setKvValue } from "../state/kv-blob.ts";
import { loadNotificationPrefs, notifyEvent, type NotifyEventInput } from "../notifier.ts";
import { parseOriginUrl } from "../setup/team-settings.ts";
import { storedForgeToken } from "../team/stored-forge-token.ts";
import { readTeamLocal } from "../team/team-local.ts";
import type { CheckedPull } from "../team/signing/checked-pull.ts";
import { orgStateAt } from "../team/signing/commit-signed.ts";
import { forgeRefOf } from "../team/signing/forge-call.ts";
import { pusherOf } from "../team/signing/forge-push-record.ts";
import { memoryLimiter, ownerNotices, type NoticeLimiter, type Pusher } from "../team/signing/notices.ts";
import type { ScopeId } from "../team/signing/types.ts";

const SHA = /^[0-9a-f]{40,64}$/;

/** Reads through the probes, so a test's fake git answers the marker scan the same way it answers the engine. */
function probesGit(p: Probes, dir: string): Git {
  return {
    async run(args) {
      const r = await p.exec(["git", "-C", dir, "-c", "core.hooksPath=/dev/null", ...args]);
      return { code: r.code, stdout: r.stdout };
    },
    async bytes() {
      return { code: -1, stdout: new Uint8Array() };
    },
  };
}

/** How the owner notices go out; the daemon's notifier, its KV and the forge's push record by default. */
export type NoticeDeps = {
  notify(event: NotifyEventInput): boolean;
  limiter: NoticeLimiter;
  /** Who pushed `commit`: the forge's push record, else the commit's author, unverified. */
  pusher(commit: string): Promise<Pusher | null>;
  now(): number;
};

function realNoticeDeps(slug: string, repoDir: string, probes: Probes, git: Git): NoticeDeps {
  const ns = `signing-notices:${slug}`;
  return {
    notify: (event) => loadNotificationPrefs()[event.category ?? ""] !== false && notifyEvent(event),
    limiter: { last: (id) => getKvValue<number | null>(ns, id, null), mark: (id, at) => setKvValue(ns, id, at) },
    async pusher(commit) {
      const remote = originUrlOf(probes, repoDir);
      const branch = await checkedOutBranch(probes, repoDir);
      const ref = remote === null ? null : forgeRefOf(remote, await storedForgeToken(probes, remote));
      if (ref !== null && branch !== null) {
        const name = await pusherOf(probes, ref, branch, commit).catch(() => null);
        if (name !== null) return { name, verified: true };
      }
      const author = (await git.run(["log", "-1", "--format=%an", commit])).stdout.trim();
      return author === "" ? null : { name: author, verified: false };
    },
    now: () => Date.now(),
  };
}

function originUrlOf(p: Probes, dir: string): string | null {
  const config = p.readFile(join(dir, ".git", "config"));
  return config === null ? null : parseOriginUrl(config);
}

export function teamSpecSigning(slug: string, repoDir: string, probes: Probes, signing: OrgSigning = realOrgSigning(), notices?: NoticeDeps): SpecSigning {
  const git = gitAt(repoDir);
  /** Only the scope's owners and the org's admins and owners hear of a hold, at most once a scope and kind an hour. */
  const sendNotices = async (pull: CheckedPull, branch: string, username: string | null, reverted: ScopeId[], restoreStopped: ScopeId[]): Promise<void> => {
    if (username === null || pull.record === undefined) return;
    const orgLink = pull.record.local.org ?? pull.record.state.scopes.org;
    if (orgLink === undefined) return;
    const d = notices ?? realNoticeDeps(slug, repoDir, probes, git);
    const roles = (await orgStateAt(git, orgLink.commit)).roles;
    const due = { pull, username, roles, now: d.now(), reverted, restoreStopped };
    // Asked without touching the limiter first, so a pull that owes nothing never reads the forge.
    if (ownerNotices({ ...due, pusher: null, limiter: memoryLimiter() }).length === 0) return;
    const tip = (await git.run(["rev-parse", "--verify", `refs/remotes/origin/${branch}`])).stdout.trim();
    const pusher = tip === "" ? null : await d.pusher(tip);
    for (const n of ownerNotices({ ...due, pusher, limiter: d.limiter })) d.notify({ id: `${n.key}:${slug}:${n.scope}:${due.now}`, title: n.title, message: n.body, category: n.key, team: slug });
  };

  return {
    async active() {
      if (orgIsSigned(slug, probes.home)) return true;
      try {
        const branch = await checkedOutBranch(probes, repoDir);
        if (branch === null) return false;
        const pg = probesGit(probes, repoDir);
        const head = (await pg.run(["rev-parse", "--verify", "HEAD"])).stdout.trim();
        const tipR = await pg.run(["rev-parse", "--verify", `refs/remotes/origin/${branch}`]);
        const tip = tipR.code === 0 ? tipR.stdout.trim() : head;
        if (!SHA.test(head) || !SHA.test(tip)) return false;
        return await signedFromHistory(slug, pg, head, tip);
      } catch {
        // A scan that fails cannot say the org is unsigned; the checked pull then holds on the same failure.
        return true;
      }
    },
    commit: (message, pathspec) => commitInOrg(probes, slug, { message, paths: pathspec, dir: repoDir, signing, noGpgSign: true }),
    pull: (branch) => pullOrg(probes, slug, { dir: repoDir, tipRef: `refs/remotes/origin/${branch}`, fetch: async () => {}, signing }),
    async settle(pull, branch, pushCommit) {
      const notes: string[] = [];
      if (pull.record === undefined) return { committed: false, notes };
      const signer = await signing.signer(probes, slug);
      if (signer === null) {
        await sendNotices(pull, branch, readTeamLocal(probes, slug).forgeUsername ?? null, [], []);
        return { committed: false, notes };
      }
      let committed = false;
      const reverted: ScopeId[] = [];
      const restoreStopped: ScopeId[] = [];
      // A whole held pull leaves the clone on history a restore may replace, so nothing is reverted onto it.
      for (const held of pull.outcome === "held" ? [] : pull.scopesHeld) {
        if (held.kind !== "tampered") continue;
        const record = loadTrustRecord(slug, branch, probes.home) ?? pull.record;
        const r = await revertScope({ git, p: probes, org: slug, record, scope: held.scope, signer, identity: record.identity, branch });
        if ("commit" in r) {
          committed = true;
          reverted.push(held.scope);
          notes.push(`put back ${scopeName(held.scope)}, which was changed outside mattstack`);
        }
      }
      if (pull.scopesHeld.some((s) => s.kind === "rewound")) {
        const tip = (await git.run(["rev-parse", "--verify", `refs/remotes/origin/${branch}`])).stdout.trim();
        const r = await restoreRewound({ git, p: probes, record: pull.record, tip, username: signer.username });
        if ("result" in r) notes.push((await pushCommit(r.result)) ? `restored ${r.replayed.length} commits the org's history lost` : "restored the org's lost history here, but the push failed; it is tried again at the next pull");
        else if ("stopped" in r) {
          notes.push(r.stopped.reason);
          restoreStopped.push(r.stopped.scope);
        }
      }
      await sendNotices(pull, branch, signer.username, reverted, restoreStopped);
      return { committed, notes, restoreStopped };
    },
  };
}

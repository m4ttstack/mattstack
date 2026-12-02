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

export function teamSpecSigning(slug: string, repoDir: string, probes: Probes, signing: OrgSigning = realOrgSigning()): SpecSigning {
  const git = gitAt(repoDir);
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
      if (signer === null) return { committed: false, notes };
      let committed = false;
      // A whole held pull leaves the clone on history a restore may replace, so nothing is reverted onto it.
      for (const held of pull.outcome === "held" ? [] : pull.scopesHeld) {
        if (held.kind !== "tampered") continue;
        const record = loadTrustRecord(slug, branch, probes.home) ?? pull.record;
        const r = await revertScope({ git, p: probes, org: slug, record, scope: held.scope, signer, identity: record.identity, branch });
        if ("commit" in r) {
          committed = true;
          notes.push(`put back ${scopeName(held.scope)}, which was changed outside mattstack`);
        }
      }
      if (pull.scopesHeld.some((s) => s.kind === "rewound")) {
        const tip = (await git.run(["rev-parse", "--verify", `refs/remotes/origin/${branch}`])).stdout.trim();
        const r = await restoreRewound({ git, p: probes, record: pull.record, tip, username: signer.username });
        if ("result" in r) notes.push((await pushCommit(r.result)) ? `restored ${r.replayed.length} commits the org's history lost` : "restored the org's lost history here, but the push failed; it is tried again at the next pull");
        else if ("stopped" in r) notes.push(r.stopped.reason);
      }
      return { committed, notes };
    },
  };
}

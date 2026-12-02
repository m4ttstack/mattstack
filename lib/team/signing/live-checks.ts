/**
 * The forge-backed LiveChecks a walk takes. Answers are kept for the life of
 * one value (per username, and per commit and since for `wasTip`), so one
 * walk asks the forge once per person however many links name them.
 */

import type { Probes } from "../../setup/probes.ts";
import { listSigningKeys, normalizeKey, type ForgeRef } from "./forge-keys.ts";
import { pushAccessOf, repoAdminOf, repoLevel, type RepoLevel } from "./forge-permission.ts";
import { wasBranchTip } from "./forge-push-record.ts";
import { isAncestor, type Git } from "./git.ts";
import type { Access, LiveChecks } from "./types.ts";

function memo<T>(): (key: string, ask: () => Promise<T>) => Promise<T> {
  const asked = new Map<string, Promise<T>>();
  return (key, ask) => {
    const known = asked.get(key);
    if (known) return known;
    const next = ask();
    asked.set(key, next);
    return next;
  };
}

/** `git` reads the org clone, for whether a push's tip is an ancestor of `since`. */
export function realLiveChecks(p: Probes, ref: ForgeRef, branch: string, git: Git): LiveChecks {
  const keys = memo<string[] | "unknown">();
  const levels = memo<RepoLevel>();
  const tips = memo<Access>();
  const keysOf = (username: string) => keys(username.toLowerCase(), () => listSigningKeys(p, ref, username));
  const levelOf = (username: string) => levels(username.toLowerCase(), () => repoLevel(p, ref, username));

  return {
    async keyListed(username, publicKey) {
      const listed = await keysOf(username);
      if (listed === "unknown") return "unknown";
      return listed.includes(normalizeKey(publicKey)) ? "yes" : "no";
    },
    forgeKeys: keysOf,
    async pushAccess(username) {
      return pushAccessOf(await levelOf(username));
    },
    async repoAdmin(username) {
      return repoAdminOf(await levelOf(username));
    },
    wasTip(commit, since) {
      return tips(`${commit}\0${since}`, () => wasBranchTip(p, ref, branch, commit, { since, isAncestor: (a, b) => isAncestor(git, a, b) }));
    },
  };
}

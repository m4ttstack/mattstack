/**
 * The forge-backed LiveChecks a walk takes. Answers are kept for the life of
 * one value (per username, and per commit and since for `wasTip`), so one
 * walk asks the forge once per person however many links name them.
 */

import type { Probes } from "../../setup/probes.ts";
import { listSigningKeys, normalizeKey, type ForgeRef } from "./forge-keys.ts";
import { pushAccessOf, repoAdminOf, repoLevel, type RepoLevel } from "./forge-permission.ts";
import { createPushRecord, wasBranchTip } from "./forge-push-record.ts";
import { isAncestor, type Git } from "./git.ts";
import type { Access, LiveChecks } from "./types.ts";

function memo<T>(): (key: string, ask: () => Promise<T>) => Promise<T> {
  const asked = new Map<string, Promise<T>>();
  return (key, ask) => {
    const known = asked.get(key);
    if (known) return known;
    const next = ask();
    asked.set(key, next);
    // A throw is not an answer: drop it so the next call asks again.
    next.catch(() => asked.delete(key));
    return next;
  };
}

/**
 * Keys and permission each look a GitLab user up by name; this shares one
 * successful lookup per name across both for the life of the value.
 */
function sharingGitlabLookups(p: Probes): Probes {
  const lookups = new Map<string, ReturnType<Probes["exec"]>>();
  return {
    ...p,
    exec(argv, opts) {
      const query = argv.find((arg) => arg.startsWith("users?username="));
      if (query === undefined) return p.exec(argv, opts);
      const known = lookups.get(query.toLowerCase());
      if (known) return known;
      const next = p.exec(argv, opts);
      lookups.set(query.toLowerCase(), next);
      next.then((r) => r.code !== 0 && lookups.delete(query.toLowerCase()), () => lookups.delete(query.toLowerCase()));
      return next;
    },
  };
}

/** `git` reads the org clone, for whether a push's tip is an ancestor of `since`. */
export function realLiveChecks(probes: Probes, forgeRef: ForgeRef, branch: string, git: Git): LiveChecks {
  // A copy, so the caller's own repo level (cached per ForgeRef) lives exactly as long as this value.
  const ref = { ...forgeRef };
  const p = ref.provider === "gitlab" ? sharingGitlabLookups(probes) : probes;
  const record = createPushRecord(p, ref, branch);
  const ancestry = memo<boolean>();
  // A tip this clone does not hold (pushed, then force-pushed away) is no ancestor of `since`, whose history it holds; any other failure throws.
  const ancestor = (a: string, b: string) =>
    ancestry(`${a}\0${b}`, async () => {
      try {
        return await isAncestor(git, a, b);
      } catch (err) {
        // rev-parse --verify --quiet exits 1 only when the commit is positively absent; 128 is git failing, which must read unknown.
        if ((await git.run(["rev-parse", "--verify", "--quiet", `${a}^{commit}`])).code === 1) return false;
        throw err;
      }
    });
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
      return tips(`${commit}\0${since}`, () => wasBranchTip(p, ref, branch, commit, { since, isAncestor: ancestor, record }));
    },
  };
}

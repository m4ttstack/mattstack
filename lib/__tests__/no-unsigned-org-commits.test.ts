/**
 * rt commits in an org clone only through `commitSigned` and moves one only through `checkedPull`
 * (`lib/team/signing/`), so a signed org never gets a commit nobody signed or a tip nobody checked. This scans
 * `lib/team`, `lib/skills`, `lib/daemon` and `commands` for a git argv whose subcommand commits or moves a branch
 * (`commit`, `commit-tree`, `pull`, `rebase`, `merge`, `cherry-pick`, `reset`, `update-ref`, `checkout -B`: an array
 * literal that starts with it, after an optional `"git"` and `-c`/`-C` pairs). Comments do not
 * count. The choke points may hold any number; every other module that holds one is listed with its reason and its
 * exact count, so a new raw site there still fails. The conversion script lives under `scripts/`, outside the scan.
 * It is a line heuristic: an argv built in steps is not seen, so review still owns those. Named no-* so it runs on
 * every PR.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..", "..");
const SCAN = ["lib/team", "lib/skills", "lib/daemon", "commands"];
const SKIP_DIRS = new Set(["node_modules", "dist", "__tests__", "fixtures", "test"]);
const RAW_RE = /(?<![\w\]])\[\s*(?:"git",\s*)?(?:"-[cC]",\s*(?:"[^"]*"|[\w.]+),\s*)*"(commit|pull|rebase|merge|cherry-pick|reset|commit-tree|update-ref|checkout",\s*"-B)"/;
const COMMENT_RE = /^\s*(\*|\/\/|\/\*)/;

const CHOKE_POINTS = new Set([
  "lib/team/signing/commit-signed.ts",
  "lib/team/signing/checked-pull.ts",
  "lib/team/signing/resign-rebase.ts",
  "lib/team/signing/revert.ts",
  "lib/team/signing/restore.ts",
  "lib/team/signing/org-writes.ts",
  "lib/team/signing/trust-store.ts",
  "lib/team/signing/sign-all.ts",
]);

const NOT_AN_ORG_CLONE: Record<string, { lines: number; why: string }> = {
  "lib/daemon/home-snapshot.ts": { lines: 9, why: "the engine's plain path: the home repo (which never pulls), and an org clone only while its signing reports the org unsigned, where commitSigned and checkedPull are plain git too; and a zone saved locally under its own ref, which never moves the branch" },
  "lib/daemon/reconciler/freshen.ts": { lines: 2, why: "fast-forwards a worktree of a code repo" },
  "lib/team/org-data-branch.ts": { lines: 2, why: "carries a layout 3 clone's commits onto its data branch; no layout 3 org is signed, and a signed org has no record there, so the move holds" },
  "lib/team/rename.ts": { lines: 1, why: "takes back its own rename commit after a failed push, with its local link (forgetUndoneSign)" },
  "lib/team/create.ts": { lines: 3, why: "unstages the paths of a commit that failed, and writes main's pointer branch, which holds no org data and no walk reads" },
  "lib/daemon/reconciler/reactor.ts": { lines: 1, why: "fast-forwards a worktree of a code repo" },
  "lib/daemon/handlers/worktree-triage.ts": { lines: 1, why: "commits in a worktree of a code repo" },
  "lib/daemon/handlers/mr.ts": { lines: 1, why: "a set of pull request action names, not git argv" },
  "lib/skills/sync.ts": { lines: 6, why: "pulls the engine's own checkout, and pulls, commits, unstages and undoes in a pack repo of its own; a pack inside an org clone commits and undoes through realOrgCloneGit" },
  "commands/sync.ts": { lines: 1, why: "reads the patch a person's own rebase stopped on" },
  "commands/git/rebase.ts": { lines: 10, why: "rt's git verbs act on the repo a person runs them in; a hand move of an org clone is caught by the readers" },
  "commands/git/reset.ts": { lines: 8, why: "rt's git verbs act on the repo a person runs them in" },
  "commands/git/pull.ts": { lines: 1, why: "rt's git verbs act on the repo a person runs them in" },
};

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* sources(full);
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      yield full;
    }
  }
}

function rawSites(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const top of SCAN) {
    for (const file of sources(join(ROOT, top))) {
      const rel = relative(ROOT, file);
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (COMMENT_RE.test(line) || !RAW_RE.test(line)) return;
          out.set(rel, [...(out.get(rel) ?? []), `${rel}:${i + 1}: ${line.trim().slice(0, 140)}`]);
        });
    }
  }
  return out;
}

describe("no unsigned org commits", () => {
  test("every git commit, pull, rebase or merge outside the choke points is a listed non-org site", () => {
    const problems: string[] = [];
    const sites = rawSites();
    for (const [rel, lines] of sites) {
      if (CHOKE_POINTS.has(rel)) continue;
      const allowed = NOT_AN_ORG_CLONE[rel];
      if (allowed === undefined) {
        problems.push(`${lines.join("\n")}\n  -> commit through commitSigned and move the clone through checkedPull (lib/team/signing/), or list the module here with why it never touches an org clone`);
      } else if (allowed.lines !== lines.length) {
        problems.push(`${rel} holds ${lines.length} raw git lines, listed with ${allowed.lines}:\n${lines.join("\n")}`);
      }
    }
    for (const rel of Object.keys(NOT_AN_ORG_CLONE)) {
      if (!sites.has(rel)) problems.push(`${rel} is listed but holds no raw git line; drop it from the list`);
    }
    expect(problems).toEqual([]);
  });

  test("the heuristic sees the forms rt writes", () => {
    for (const line of ['["git", "commit", "-q"]', '["pull", "--ff-only"]', '["git", "-c", "commit.gpgsign=false", "rebase", "-q"]', '["git", "-C", dir, "merge", "--ff-only"]']) {
      expect(RAW_RE.test(line)).toBe(true);
    }
    expect(RAW_RE.test('kind: "fork" | "merge"')).toBe(false);
    expect(RAW_RE.test('type Merge = HerdLaneRow["merge"];')).toBe(false);
  });
});

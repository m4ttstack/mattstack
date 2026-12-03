import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { writeFileSync } from "fs";
import { join } from "path";
import { childEnv } from "../../../subprocess.ts";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { chainWorld } from "./chain-world.ts";
import { walkToHead } from "./records.ts";
import type { ExecResult } from "../../../setup/probes.ts";
import { fakeProbes } from "../../../setup/__tests__/fakes.ts";
import { forgeRefOf } from "../forge-call.ts";
import { acceptedRoot, readRootPin, ROOT_PIN_NAME, writeRootPin } from "../root-pin.ts";

const SHA = "a".repeat(40);
const notFound: ExecResult = { code: 1, stdout: '{"message":"Not Found"}', stderr: "gh: Not Found (HTTP 404)" };
const forbidden: ExecResult = { code: 1, stdout: '{"message":"Must have admin rights to Repository."}', stderr: "gh: Must have admin rights to Repository. (HTTP 403)" };

/** A forge holding repo variables in `vars`; `refuse` answers every write with a 403. */
function forge(provider: "github" | "gitlab", o: { vars?: Record<string, string>; refuse?: boolean; down?: boolean } = {}) {
  const vars = new Map(Object.entries(o.vars ?? {}));
  const calls: string[] = [];
  const base = provider === "github" ? "/repos/acme/org/actions/variables" : "projects/acme%2Forg/variables";
  const exec = async (argv: string[], opts?: { input?: string }): Promise<ExecResult> => {
    const method = argv[argv.indexOf("-X") + 1]!;
    const path = argv[argv.indexOf("-X") + 2]!;
    calls.push(`${method} ${path}`);
    if (o.down) return { code: 1, stdout: "", stderr: "connection reset (HTTP 502)" };
    const body = opts?.input === undefined ? {} : (JSON.parse(opts.input) as Record<string, string>);
    if (method === "GET" && path === `${base}/${ROOT_PIN_NAME}`) {
      const value = vars.get(ROOT_PIN_NAME);
      if (value === undefined) return notFound;
      return { code: 0, stdout: JSON.stringify(provider === "github" ? { name: ROOT_PIN_NAME, value } : { key: ROOT_PIN_NAME, value }), stderr: "" };
    }
    if (o.refuse) return forbidden;
    if ((method === "PATCH" || method === "PUT") && path === `${base}/${ROOT_PIN_NAME}`) {
      if (!vars.has(ROOT_PIN_NAME)) return notFound;
      vars.set(ROOT_PIN_NAME, body.value!);
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (method === "POST" && path === base) {
      vars.set(provider === "github" ? body.name! : body.key!, body.value!);
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return notFound;
  };
  const remote = provider === "github" ? "https://github.com/acme/org.git" : "https://gitlab.com/acme/org.git";
  return { p: fakeProbes({ exec }), ref: forgeRefOf(remote, "token")!, vars, calls };
}

for (const provider of ["github", "gitlab"] as const) {
  describe(`the root pin on ${provider}`, () => {
    test("a pinned root reads back as the commit, and an absent one as absent", async () => {
      const pinned = forge(provider, { vars: { [ROOT_PIN_NAME]: SHA } });
      expect(await readRootPin(pinned.p, pinned.ref)).toEqual({ kind: "pinned", commit: SHA });
      const absent = forge(provider);
      expect(await readRootPin(absent.p, absent.ref)).toEqual({ kind: "absent" });
    });

    test("a forge that does not answer, or a value that is not a commit, reads as unreadable", async () => {
      const down = forge(provider, { down: true });
      expect((await readRootPin(down.p, down.ref)).kind).toBe("unreadable");
      const junk = forge(provider, { vars: { [ROOT_PIN_NAME]: "not a sha" } });
      expect((await readRootPin(junk.p, junk.ref)).kind).toBe("unreadable");
    });

    test("writing creates the variable, then replaces it", async () => {
      const f = forge(provider);
      expect(await writeRootPin(f.p, f.ref, SHA)).toBe("written");
      expect(f.vars.get(ROOT_PIN_NAME)).toBe(SHA);
      const other = "b".repeat(40);
      expect(await writeRootPin(f.p, f.ref, other)).toBe("written");
      expect(f.vars.get(ROOT_PIN_NAME)).toBe(other);
    });

    test("a forge that refuses the write says why", async () => {
      const f = forge(provider, { refuse: true });
      expect(await writeRootPin(f.p, f.ref, SHA)).toEqual({ refused: expect.stringContaining("admin") });
    });
  });
}

describe("acceptedRoot", () => {
  afterEach(() => cleanupOrgWorlds());

  test("an anchored record never pins a back-dated copy of the root that a merge made the first parent of its line", async () => {
    const w = await chainWorld();
    const env = { ...childEnv(), GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z" };
    const copy = execFileSync("git", ["-C", w.root, "commit-tree", `${w.conversion}^{tree}`, "-p", `${w.conversion}^`, "-m", "back-dated"], { env, encoding: "utf8" }).trim();
    const legit = (await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "one\n"), signer: "owner1" })).commit;
    const merge = w.git_("commit-tree", `${legit}^{tree}`, "-p", copy, "-p", legit, "-m", "merge").trim();
    w.git_("reset", "-q", "--hard", merge);
    await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "two\n"), signer: "owner1" });
    const walked = await walkToHead(w);
    // An anchored Mac's record starts at its anchor's mark, not at the root.
    const anchored = { ...walked, state: { ...walked.state, start: legit } };
    const root = await acceptedRoot(w.git, anchored, w.git_("rev-parse", "HEAD").trim());
    expect(root).not.toBe(copy);
    expect([w.conversion, null]).toContain(root);
  });
});

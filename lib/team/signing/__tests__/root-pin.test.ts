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

type Place = "github" | "gitlab-group" | "gitlab-personal";

const PROJECT_ID = 42;
const GROUP_ID = 7;
const GROUP_KEY = `${ROOT_PIN_NAME}_${PROJECT_ID}`;

/**
 * A forge holding variables: a GitHub repo's, or on GitLab the project's group's (keyed by project id) for a project in a
 * group, and the project's own for one in a personal namespace. `vars` are the pin's place; `projectVars` are a GitLab
 * project's own, which a project Maintainer can write. `refuse` answers every write with a 403.
 */
function forge(place: Place, o: { vars?: Record<string, string>; projectVars?: Record<string, string>; refuse?: boolean; down?: boolean; projectHidden?: boolean } = {}) {
  const provider = place === "github" ? "github" : "gitlab";
  const vars = new Map(Object.entries(o.vars ?? {}));
  const projectVars = new Map(Object.entries(o.projectVars ?? {}));
  const calls: string[] = [];
  const base = place === "github" ? "/repos/acme/org/actions/variables" : place === "gitlab-group" ? `groups/${GROUP_ID}/variables` : "projects/acme%2Forg/variables";
  const key = place === "gitlab-group" ? GROUP_KEY : ROOT_PIN_NAME;
  const exec = async (argv: string[], opts?: { input?: string }): Promise<ExecResult> => {
    const method = argv[argv.indexOf("-X") + 1]!;
    const path = argv[argv.indexOf("-X") + 2]!;
    calls.push(`${method} ${path}`);
    if (o.down) return { code: 1, stdout: "", stderr: "connection reset (HTTP 502)" };
    const body = opts?.input === undefined ? {} : (JSON.parse(opts.input) as Record<string, string>);
    if (method === "GET" && path === "projects/acme%2Forg") {
      if (o.projectHidden) return { code: 1, stdout: '{"message":"404 Project Not Found"}', stderr: "glab: 404 Project Not Found (HTTP 404)" };
      return { code: 0, stdout: JSON.stringify({ id: PROJECT_ID, namespace: place === "gitlab-group" ? { id: GROUP_ID, kind: "group", full_path: "acme" } : { id: 3, kind: "user", full_path: "acme" } }), stderr: "" };
    }
    if (method === "GET" && path === `projects/acme%2Forg/variables/${ROOT_PIN_NAME}` && place === "gitlab-group") {
      const value = projectVars.get(ROOT_PIN_NAME);
      return value === undefined ? notFound : { code: 0, stdout: JSON.stringify({ key: ROOT_PIN_NAME, value }), stderr: "" };
    }
    if (method === "GET" && path === `${base}/${key}`) {
      const value = vars.get(key);
      if (value === undefined) return notFound;
      return { code: 0, stdout: JSON.stringify(provider === "github" ? { name: key, value } : { key, value }), stderr: "" };
    }
    if (o.refuse) return forbidden;
    if ((method === "PATCH" || method === "PUT") && path === `${base}/${key}`) {
      if (!vars.has(key)) return notFound;
      vars.set(key, body.value!);
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (method === "POST" && path === base) {
      vars.set(provider === "github" ? body.name! : body.key!, body.value!);
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return notFound;
  };
  const remote = provider === "github" ? "https://github.com/acme/org.git" : "https://gitlab.com/acme/org.git";
  return { p: fakeProbes({ exec }), ref: forgeRefOf(remote, "token")!, vars, key, calls };
}

describe("a forge with no setting only a repo admin can write", () => {
  test("GitHub, where anyone with write access can change a repository variable, keeps no pin and is never asked", async () => {
    const f = forge("github", { vars: { [ROOT_PIN_NAME]: SHA } });
    expect(await readRootPin(f.p, f.ref)).toMatchObject({ kind: "unsupported", place: "github" });
    expect(await writeRootPin(f.p, f.ref, SHA)).toMatchObject({ unsupported: expect.stringContaining("write access") });
    expect(f.calls).toEqual([]);
  });

  test("a GitLab project in a personal namespace, whose Maintainers can write project variables, keeps no pin", async () => {
    const f = forge("gitlab-personal", { vars: { [ROOT_PIN_NAME]: SHA } });
    expect(await readRootPin(f.p, f.ref)).toMatchObject({ kind: "unsupported", place: "gitlab-personal" });
    expect(await writeRootPin(f.p, f.ref, "b".repeat(40))).toMatchObject({ unsupported: expect.stringContaining("personal namespace") });
    expect(f.vars.get(ROOT_PIN_NAME)).toBe(SHA);
    expect(f.calls.filter((c) => c.includes("variables"))).toEqual([]);
  });
});

for (const place of ["gitlab-group"] as const) {
  describe(`the root pin on ${place}`, () => {
    test("a pinned root reads back as the commit, and an absent one as absent", async () => {
      const key = place === "gitlab-group" ? GROUP_KEY : ROOT_PIN_NAME;
      const pinned = forge(place, { vars: { [key]: SHA } });
      expect(await readRootPin(pinned.p, pinned.ref)).toEqual({ kind: "pinned", commit: SHA });
      const absent = forge(place);
      expect(await readRootPin(absent.p, absent.ref)).toEqual({ kind: "absent" });
    });

    test("a forge that does not answer, or a value that is not a commit, reads as unreadable", async () => {
      const key = place === "gitlab-group" ? GROUP_KEY : ROOT_PIN_NAME;
      const down = forge(place, { down: true });
      expect((await readRootPin(down.p, down.ref)).kind).toBe("unreadable");
      const junk = forge(place, { vars: { [key]: "not a sha" } });
      expect((await readRootPin(junk.p, junk.ref)).kind).toBe("unreadable");
    });

    test("writing creates the variable, then replaces it", async () => {
      const f = forge(place);
      expect(await writeRootPin(f.p, f.ref, SHA)).toBe("written");
      expect(f.vars.get(f.key)).toBe(SHA);
      const other = "b".repeat(40);
      expect(await writeRootPin(f.p, f.ref, other)).toBe("written");
      expect(f.vars.get(f.key)).toBe(other);
    });

    test("a forge that refuses the write says why", async () => {
      const f = forge(place, { refuse: true });
      expect(await writeRootPin(f.p, f.ref, SHA)).toEqual({ refused: expect.stringContaining("admin") });
    });
  });
}

describe("the root pin on a GitLab project in a group", () => {
  test("lives in a CI/CD variable on the group, keyed by the project's id, which only the group's Owners can write", async () => {
    const f = forge("gitlab-group");
    expect(await writeRootPin(f.p, f.ref, SHA)).toBe("written");
    expect(f.calls.filter((c) => !c.startsWith("GET projects/acme%2Forg"))).toEqual([`PUT groups/${GROUP_ID}/variables/${GROUP_KEY}`, `POST groups/${GROUP_ID}/variables`]);
  });

  test("never reads a project variable, which a project Maintainer can write", async () => {
    const f = forge("gitlab-group", { projectVars: { [ROOT_PIN_NAME]: "c".repeat(40) } });
    expect(await readRootPin(f.p, f.ref)).toEqual({ kind: "absent" });
    expect(f.calls).not.toContain(`GET projects/acme%2Forg/variables/${ROOT_PIN_NAME}`);
  });

  test("a project GitLab will not show reads as unreadable and refuses the write", async () => {
    const f = forge("gitlab-group", { projectHidden: true, vars: { [GROUP_KEY]: SHA } });
    expect((await readRootPin(f.p, f.ref)).kind).toBe("unreadable");
    expect(await writeRootPin(f.p, f.ref, SHA)).toEqual({ refused: expect.any(String) });
    expect(f.vars.get(GROUP_KEY)).toBe(SHA);
  });
});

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

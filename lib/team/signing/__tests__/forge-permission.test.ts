import { describe, expect, test } from "bun:test";
import type { ExecResult } from "../../../setup/probes.ts";
import { fakeProbes } from "../../../setup/__tests__/fakes.ts";
import { fakeGitHub, fakeGitLab, type FakeForge, type FakeForgeOpts } from "../../__tests__/forge-fakes.ts";
import { forgeRefOf } from "../forge-keys.ts";
import { pushAccessOf, repoAdminOf, repoLevel } from "../forge-permission.ts";

const USERS = ["me", "dev1", "dev2", "ghost"];

type Wrap = (forge: FakeForge) => FakeForge["exec"];

const FORGES = {
  github: (opts: FakeForgeOpts, wrap?: Wrap) => {
    const forge = fakeGitHub({ caller: "me", ...opts });
    return { forge, p: fakeProbes({ exec: wrap ? wrap(forge) : forge.exec }), ref: forgeRefOf("git@github.com:acme/widgets.git", "token")! };
  },
  gitlab: (opts: FakeForgeOpts, wrap?: Wrap) => {
    const forge = fakeGitLab({ caller: "me", ...opts });
    return { forge, p: fakeProbes({ exec: wrap ? wrap(forge) : forge.exec }), ref: forgeRefOf("https://gitlab.com/acme/widgets.git", "token")! };
  },
};

const rateLimited: Wrap = (forge) => (argv, o) => {
  const call = argv.join(" ");
  if (/collaborators\/dev1\/permission|members\/all\//.test(call)) return { code: 1, stdout: '{"message":"API rate limit exceeded"}', stderr: "gh: API rate limit exceeded for user (HTTP 403)" } satisfies ExecResult;
  return forge.exec(argv, o);
};

const refuses403: Wrap = (forge) => (argv, o) => {
  if (/collaborators\/dev1\/permission|members\/all\//.test(argv.join(" "))) return { code: 1, stdout: '{"message":"Forbidden"}', stderr: "gh: Forbidden (HTTP 403)" } satisfies ExecResult;
  return forge.exec(argv, o);
};

const noPermissionsOnRepo: Wrap = (forge) => (argv, o) => {
  const r = forge.exec(argv, o);
  if (!argv.join(" ").endsWith("GET /repos/acme/widgets")) return r;
  const body = JSON.parse(r.stdout) as Record<string, unknown>;
  delete body.permissions;
  return { ...r, stdout: JSON.stringify(body) };
};

const repoRefused: Wrap = (forge) => (argv, o) => {
  if (/GET (\/repos\/acme\/widgets|projects\/acme%2Fwidgets)$/.test(argv.join(" "))) return { code: 1, stdout: '{"message":"Not Found"}', stderr: "gh: Not Found (HTTP 404)" } satisfies ExecResult;
  return forge.exec(argv, o);
};

describe("repoLevel: GitHub", () => {
  test("a 404 to a read-only caller is unreadable, not none", async () => {
    const { p, ref } = FORGES.github({ users: USERS, members: { me: { level: "read" }, dev1: { level: "admin" } }, hidesPermissionsBelowPush: 404 });
    expect(await repoLevel(p, ref, "dev1")).toBe("unreadable");
  });

  test("a repo body with no permissions reads as a caller with none", async () => {
    const { p, ref } = FORGES.github({ users: USERS, members: { me: { level: "write" } }, hidesPermissionsBelowPush: 404 }, noPermissionsOnRepo);
    expect(await repoLevel(p, ref, "dev1")).toBe("unreadable");
  });

  test("GitHub maintain is push, not admin", async () => {
    const { p, ref } = FORGES.github({ users: USERS, members: { me: { level: "admin" }, dev1: { level: "write", roleName: "maintain" } } });
    expect(await repoLevel(p, ref, "dev1")).toBe("push");
  });

  test("admin, write, read and a custom role map by role and coarse permission", async () => {
    const { p, ref } = FORGES.github({
      users: USERS,
      members: { me: { level: "admin" }, dev1: { level: "admin" }, dev2: { level: "write", roleName: "release-manager" }, ghost: { level: "read" } },
    });
    expect(await repoLevel(p, ref, "dev1")).toBe("admin");
    expect(await repoLevel(p, ref, "dev2")).toBe("push");
    expect(await repoLevel(p, ref, "ghost")).toBe("read");
  });
});

describe("repoLevel: GitLab", () => {
  test("GitLab Maintainer (40) is push, not admin; Owner (50) is admin", async () => {
    const { p, ref } = FORGES.gitlab({ users: USERS, members: { me: { level: "admin" }, dev1: { level: "admin" }, dev2: { level: "admin", gitlabLevel: 50 } } });
    expect(await repoLevel(p, ref, "dev1")).toBe("push");
    expect(await repoLevel(p, ref, "dev2")).toBe("admin");
  });

  test("Developer is push, Reporter and Guest are read, an invitation is none", async () => {
    const { p, ref } = FORGES.gitlab({ users: USERS, members: { me: { level: "admin" }, dev1: { level: "write" }, dev2: { level: "guest" }, ghost: { level: "write", pending: true } } });
    expect(await repoLevel(p, ref, "dev1")).toBe("push");
    expect(await repoLevel(p, ref, "dev2")).toBe("read");
    expect(await repoLevel(p, ref, "ghost")).toBe("none");
  });

  test("a 404 to a Reporter caller is a real non-member: GitLab shows members to every member", async () => {
    const { p, ref } = FORGES.gitlab({ users: USERS, members: { me: { level: "read" } } });
    expect(await repoLevel(p, ref, "dev1")).toBe("none");
  });

  test("a caller's access through a group counts", async () => {
    const { p, ref } = FORGES.gitlab({ users: USERS, members: {}, callerGroupLevel: 30, hidesPermissionsBelowPush: 404 });
    expect(await repoLevel(p, ref, "dev1")).toBe("none");
  });

  test("a personal namespace's owner, whom GitLab shows as Maintainer (40) on older projects, is admin; another Maintainer there is push", async () => {
    const { p, ref } = FORGES.gitlab({ users: [...USERS, "acme"], personalNamespace: true, members: { me: { level: "admin" }, acme: { level: "admin", gitlabLevel: 40 }, dev1: { level: "admin", gitlabLevel: 40 } } });
    expect(await repoLevel(p, ref, "acme")).toBe("admin");
    expect(await repoLevel(p, ref, "ACME")).toBe("admin");
    expect(await repoLevel(p, ref, "dev1")).toBe("push");
  });

  test("a Maintainer whose name matches a group's path is still push", async () => {
    const { p, ref } = FORGES.gitlab({ users: [...USERS, "acme"], members: { me: { level: "admin" }, acme: { level: "admin", gitlabLevel: 40 } } });
    expect(await repoLevel(p, ref, "acme")).toBe("push");
  });

  test("an account the forge does not know is none", async () => {
    const { p, ref } = FORGES.gitlab({ users: USERS, members: { me: { level: "admin" } } });
    expect(await repoLevel(p, ref, "nobody")).toBe("none");
  });
});

for (const [name, make] of Object.entries(FORGES)) {
  describe(`repoLevel refusals: ${name}`, () => {
    test("a 403 to a read-only caller is unreadable", async () => {
      const { p, ref } = make({ users: USERS, members: { me: { level: "read" }, dev1: { level: "admin" } }, hidesPermissionsBelowPush: 403 });
      expect(await repoLevel(p, ref, "dev1")).toBe("unreadable");
    });

    test("a caller with no access at all gets unreadable too", async () => {
      const { p, ref } = make({ users: USERS, members: { dev1: { level: "admin" } }, hidesPermissionsBelowPush: 404 });
      expect(await repoLevel(p, ref, "dev1")).toBe("unreadable");
    });

    test("a timeout or rate limit is unknown", async () => {
      const members = { me: { level: "admin" as const }, dev1: { level: "admin" as const } };
      for (const outage of ["timeout", 502, 401] as const) expect(await repoLevel(make({ users: USERS, members, outage }).p, make({ users: USERS, members, outage }).ref, "dev1")).toBe("unknown");
      const limited = make({ users: USERS, members }, rateLimited);
      expect(await repoLevel(limited.p, limited.ref, "dev1")).toBe("unknown");
    });

    test("a 403 to a caller with push is unknown", async () => {
      const { p, ref } = make({ users: USERS, members: { me: { level: "write" }, dev1: { level: "admin" } } }, refuses403);
      expect(await repoLevel(p, ref, "dev1")).toBe("unknown");
    });

    test("a non-collaborator seen by a caller with push is none", async () => {
      const { p, ref } = make({ users: USERS, members: { me: { level: "write" } }, hidesPermissionsBelowPush: 404 });
      expect(await repoLevel(p, ref, "dev1")).toBe("none");
    });

    test("a caller level read from a refusal is not kept, so a fixed token is asked again", async () => {
      const { p, ref } = make({ users: USERS, members: { me: { level: "read" }, dev1: { level: "admin" } }, hidesPermissionsBelowPush: 404 }, repoRefused);
      await repoLevel(p, ref, "dev1");
      await repoLevel(p, ref, "dev1");
      expect(p.calls.exec.filter((argv) => /GET (\/repos\/acme\/widgets|projects\/acme%2Fwidgets)$/.test(argv.join(" ")))).toHaveLength(2);
    });

    test("the caller's own level is asked once per ForgeRef", async () => {
      const { forge, p, ref } = make({ users: USERS, members: { me: { level: "read" }, dev1: { level: "admin" }, dev2: { level: "write" } }, hidesPermissionsBelowPush: 404 });
      await repoLevel(p, ref, "dev1");
      await repoLevel(p, ref, "dev2");
      const own = forge.calls.filter((c) => c === "GET /repos/acme/widgets" || c === "GET projects/acme%2Fwidgets");
      expect(own).toHaveLength(1);
    });
  });
}

test("pushAccessOf and repoAdminOf map the levels", () => {
  expect(pushAccessOf("admin")).toBe("yes");
  expect(pushAccessOf("push")).toBe("yes");
  expect(pushAccessOf("read")).toBe("no");
  expect(pushAccessOf("none")).toBe("no");
  expect(repoAdminOf("admin")).toBe("yes");
  expect(repoAdminOf("push")).toBe("no");
  expect(pushAccessOf("unknown")).toBe("unknown");
  expect(pushAccessOf("unreadable")).toBe("unreadable");
  expect(repoAdminOf("unknown")).toBe("unknown");
  expect(repoAdminOf("unreadable")).toBe("unreadable");
});

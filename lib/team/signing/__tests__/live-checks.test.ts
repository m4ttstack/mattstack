import { describe, expect, test } from "bun:test";
import { fakeProbes } from "../../../setup/__tests__/fakes.ts";
import { fakeGitHub, fakeGitLab, type FakeForgeOpts } from "../../__tests__/forge-fakes.ts";
import { forgeRefOf } from "../forge-keys.ts";
import type { Git } from "../git.ts";
import { realLiveChecks } from "../live-checks.ts";
import { FakeKeychain } from "./fake-keychain.ts";
import { ensureSigningKey } from "../keychain-key.ts";

const KEY = (await ensureSigningKey(new FakeKeychain())).publicKey;
const OTHER = (await ensureSigningKey(new FakeKeychain())).publicKey;

// History on main: c1 <- c2 <- c3, and m1, a side commit merged by c3 that was never a tip.
const PARENTS: Record<string, string[]> = { c1: [], c2: ["c1"], m1: ["c1"], c3: ["c2", "m1"] };
function ancestors(c: string, seen = new Set<string>()): Set<string> {
  for (const parent of PARENTS[c] ?? []) if (!seen.has(parent)) (seen.add(parent), ancestors(parent, seen));
  return seen;
}
let gitRuns = 0;
const git: Git = {
  async run(args) {
    gitRuns++;
    if (args[0] === "rev-parse" && args[1] === "--verify") {
      const tip = args[3]!.replace("^{commit}", "");
      return { code: tip.startsWith("gone") ? 1 : tip === "flaky" ? 128 : 0, stdout: "" };
    }
    if (args[0] !== "merge-base" || args[1] !== "--is-ancestor") throw new Error(`unexpected git ${args.join(" ")}`);
    const [a, b] = [args[2]!, args[3]!];
    if (a.startsWith("gone") || a === "broken" || a === "flaky") return { code: 128, stdout: "" };
    return { code: a === b || ancestors(b).has(a) ? 0 : 1, stdout: "" };
  },
  async bytes() {
    throw new Error("unexpected git bytes");
  },
};

function world(opts: Partial<FakeForgeOpts> = {}) {
  const forge = fakeGitHub({
    users: ["me", "dev1", "dev2"],
    caller: "me",
    members: { me: { level: "admin" }, dev1: { level: "admin" }, dev2: { level: "write", roleName: "maintain" } },
    signingKeys: { dev1: [{ title: "mattstack studio", key: `${KEY} mattstack` }] },
    pushes: { main: [{ tip: "c1", pusher: "dev1" }, { tip: "c2", pusher: "dev1" }, { tip: "c3", pusher: "dev2" }] },
    ...opts,
  });
  const p = fakeProbes({ exec: forge.exec });
  const live = realLiveChecks(p, forgeRefOf("git@github.com:acme/widgets.git", "token")!, "main", git);
  return { forge, live };
}

describe("realLiveChecks", () => {
  test("a listed key is yes", async () => {
    expect(await world().live.keyListed("dev1", KEY)).toBe("yes");
  });

  test("an unlisted key is no", async () => {
    const { live } = world();
    expect(await live.keyListed("dev1", OTHER)).toBe("no");
    expect(await live.keyListed("dev2", KEY)).toBe("no");
  });

  test("forgeKeys lists a user's signing keys, comment-free", async () => {
    expect(await world().live.forgeKeys("dev1")).toEqual([KEY]);
  });

  test("push access and repo admin follow the repo level", async () => {
    const { live } = world();
    expect(await live.pushAccess("dev2")).toBe("yes");
    expect(await live.repoAdmin("dev2")).toBe("no");
    expect(await live.repoAdmin("dev1")).toBe("yes");
  });

  test("wasTip reads the push record back to since", async () => {
    const { live } = world();
    expect(await live.wasTip("c3", "c1")).toBe("yes");
    expect(await live.wasTip("m1", "c1")).toBe("no");
  });

  test("a forge outage is unknown for all five", async () => {
    const { live } = world({ outage: 503 });
    expect(await live.keyListed("dev1", KEY)).toBe("unknown");
    expect(await live.forgeKeys("dev1")).toBe("unknown");
    expect(await live.pushAccess("dev1")).toBe("unknown");
    expect(await live.repoAdmin("dev1")).toBe("unknown");
    expect(await live.wasTip("c3", "c1")).toBe("unknown");
  });

  test("a read-only caller gets unreadable from pushAccess", async () => {
    const { live } = world({ members: { me: { level: "read" }, dev1: { level: "admin" } }, hidesPermissionsBelowPush: 404 });
    expect(await live.pushAccess("dev1")).toBe("unreadable");
    expect(await live.repoAdmin("dev1")).toBe("unreadable");
  });

  test("two keyListed calls for one user make one API call", async () => {
    const { forge, live } = world();
    await live.keyListed("dev1", KEY);
    await live.keyListed("dev1", OTHER);
    await live.forgeKeys("dev1");
    expect(forge.calls.filter((c) => c.includes("/users/dev1/ssh_signing_keys"))).toHaveLength(1);
  });

  test("pushAccess and repoAdmin for one user share one permission call", async () => {
    const { forge, live } = world();
    await live.pushAccess("dev1");
    await live.repoAdmin("dev1");
    expect(forge.calls.filter((c) => c.includes("/collaborators/dev1/permission"))).toHaveLength(1);
  });

  test("wasTip asks the forge once per commit and since", async () => {
    const { forge, live } = world();
    await live.wasTip("c3", "c1");
    await live.wasTip("c3", "c1");
    expect(forge.calls.filter((c) => c.includes("/activity"))).toHaveLength(1);
  });

  test("usernames that differ only in case share one call", async () => {
    const { forge, live } = world();
    await live.keyListed("dev1", KEY);
    await live.keyListed("Dev1", KEY);
    expect(forge.calls.filter((c) => c.toLowerCase().includes("/users/dev1/ssh_signing_keys"))).toHaveLength(1);
  });

  test("two calls at once for one user share one forge call", async () => {
    const { forge, live } = world();
    await Promise.all([live.keyListed("dev1", KEY), live.keyListed("dev1", OTHER), live.pushAccess("dev1"), live.repoAdmin("dev1")]);
    expect(forge.calls.filter((c) => c.includes("/users/dev1/ssh_signing_keys"))).toHaveLength(1);
    expect(forge.calls.filter((c) => c.includes("/collaborators/dev1/permission"))).toHaveLength(1);
  });

  test("a call that throws is not kept, so the next call asks again", async () => {
    const forge = fakeGitHub({ users: ["me", "dev1"], caller: "me", signingKeys: { dev1: [{ title: "mattstack studio", key: KEY }] } });
    let throws = true;
    const p = fakeProbes({
      exec: (argv, o) => {
        if (throws && argv.join(" ").includes("ssh_signing_keys")) {
          throws = false;
          throw new Error("probe blew up");
        }
        return forge.exec(argv, o);
      },
    });
    const live = realLiveChecks(p, forgeRefOf("git@github.com:acme/widgets.git", "token")!, "main", git);
    await expect(live.keyListed("dev1", KEY)).rejects.toThrow("probe blew up");
    expect(await live.keyListed("dev1", KEY)).toBe("yes");
  });
});

describe("realLiveChecks on GitLab", () => {
  test("a person's GitLab user id is looked up once for keys and permission", async () => {
    const forge = fakeGitLab({ users: ["me", "dev1"], caller: "me", members: { me: { level: "admin" }, dev1: { level: "admin", gitlabLevel: 50 } }, signingKeys: { dev1: [{ title: "mattstack studio", key: KEY }] } });
    const live = realLiveChecks(fakeProbes({ exec: forge.exec }), forgeRefOf("https://gitlab.com/acme/widgets.git", "token")!, "main", git);
    expect(await live.keyListed("dev1", KEY)).toBe("yes");
    expect(await live.repoAdmin("dev1")).toBe("yes");
    expect(forge.calls.filter((c) => c.includes("users?username=dev1"))).toHaveLength(1);
  });
});

describe("final review fixes", () => {
  test("forgeKeys for a forge user that does not exist is no keys, never unknown", async () => {
    expect(await world().live.forgeKeys("ghost")).toEqual([]);
  });

  test("several wasTip calls back to one since read the push record once and ask git each pair once", async () => {
    const { forge, live } = world();
    gitRuns = 0;
    await live.wasTip("m1", "c1");
    const firstRuns = gitRuns;
    await live.wasTip("x9", "c1");
    await live.wasTip("c2", "c1");
    expect(forge.calls.filter((c) => c.includes("/activity"))).toHaveLength(1);
    expect(gitRuns).toBe(firstRuns);
  });

  test("the caller's own level is asked again by a new live-checks value on the same ref", async () => {
    const forge = fakeGitHub({ users: ["me", "dev1"], caller: "me", members: { me: { level: "read" }, dev1: { level: "admin" } }, hidesPermissionsBelowPush: 404 });
    const p = fakeProbes({ exec: forge.exec });
    const ref = forgeRefOf("git@github.com:acme/widgets.git", "token")!;
    await realLiveChecks(p, ref, "main", git).pushAccess("dev1");
    await realLiveChecks(p, ref, "main", git).pushAccess("dev1");
    expect(forge.calls.filter((c) => c === "GET /repos/acme/widgets")).toHaveLength(2);
  });
});

describe("usher round 1", () => {
  test("a tip this clone does not hold is passed over; a failed check on a tip it holds is unknown", async () => {
    const gone = world({ pushes: { main: [{ tip: "c1", pusher: "dev1" }, { tip: "gone1", pusher: "dev1" }, { tip: "c3", pusher: "dev1" }] } });
    expect(await gone.live.wasTip("m1", "c1")).toBe("no");
    const broken = world({ pushes: { main: [{ tip: "c1", pusher: "dev1" }, { tip: "broken", pusher: "dev1" }, { tip: "c3", pusher: "dev1" }] } });
    expect(await broken.live.wasTip("m1", "c1")).toBe("unknown");
  });
});

describe("usher round 2", () => {
  test("a tip whose presence git cannot confirm is unknown, never passed over", async () => {
    const { live } = world({ pushes: { main: [{ tip: "c2", pusher: "dev1" }, { tip: "c1", pusher: "dev1" }, { tip: "flaky", pusher: "dev1" }] } });
    expect(await live.wasTip("c2", "c1")).toBe("unknown");
  });
});

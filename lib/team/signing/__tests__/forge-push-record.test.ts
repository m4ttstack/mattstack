import { describe, expect, test } from "bun:test";
import { fakeProbes } from "../../../setup/__tests__/fakes.ts";
import { fakeGitHub, fakeGitLab, type FakeForgeOpts, type FakePush } from "../../__tests__/forge-fakes.ts";
import { forgeRefOf } from "../forge-keys.ts";
import { pusherOf, wasBranchTip } from "../forge-push-record.ts";

// History on main: c1 <- c2 <- c3 <- c4, and m1, a side commit merged in by c3 that was never a tip.
const PARENTS: Record<string, string[]> = { c1: [], c2: ["c1"], m1: ["c1"], c3: ["c2", "m1"], c4: ["c3"] };
const ancestorsOf = (c: string): Set<string> => {
  const seen = new Set<string>();
  const walk = (x: string) => {
    for (const parent of PARENTS[x] ?? []) if (!seen.has(parent)) (seen.add(parent), walk(parent));
  };
  walk(c);
  return seen;
};
const isAncestor = async (a: string, b: string) => a === b || ancestorsOf(b).has(a);

const push = (tip: string, pusher = "dev1", at?: string): FakePush => ({ tip, pusher, ...(at ? { at } : {}) });
const LONG = Array.from({ length: 250 }, (_, i) => push(`p${i + 1}`));
const byIndex = async (a: string, b: string) => Number(a.slice(1)) <= Number(b.slice(1));
const recordCalls = (calls: string[]) => calls.filter((c) => c.includes("/activity") || c.includes("/events")).length;
const FULL = { main: [push("c1"), push("c2"), push("c3", "dev2"), push("c4")] };

const FORGES = {
  github: (opts: Partial<FakeForgeOpts>) => {
    const forge = fakeGitHub({ users: ["dev1", "dev2"], ...opts });
    return { forge, p: fakeProbes({ exec: forge.exec }), ref: forgeRefOf("git@github.com:acme/widgets.git", "token")! };
  },
  gitlab: (opts: Partial<FakeForgeOpts>) => {
    const forge = fakeGitLab({ users: ["dev1", "dev2"], ...opts });
    return { forge, p: fakeProbes({ exec: forge.exec }), ref: forgeRefOf("https://gitlab.com/acme/widgets.git", "token")! };
  },
};

for (const [name, make] of Object.entries(FORGES)) {
  describe(`wasBranchTip: ${name}`, () => {
    test("a pushed tip is yes", async () => {
      const { p, ref } = make({ pushes: FULL });
      expect(await wasBranchTip(p, ref, "main", "c3", { since: "c1", isAncestor })).toBe("yes");
      expect(await wasBranchTip(p, ref, "main", "c4", { since: "c1", isAncestor })).toBe("yes");
    });

    test("a commit that only arrived as a merge parent is no", async () => {
      const { p, ref } = make({ pushes: FULL });
      expect(await wasBranchTip(p, ref, "main", "m1", { since: "c1", isAncestor })).toBe("no");
    });

    test("the scan stops at a push whose tip is an ancestor of since", async () => {
      const { p, ref } = make({ pushes: { main: [push("c1"), push("c4")] } });
      expect(await wasBranchTip(p, ref, "main", "c2", { since: "c3", isAncestor })).toBe("no");
    });

    test("since itself counts as a tip", async () => {
      const { p, ref } = make({ pushes: FULL });
      expect(await wasBranchTip(p, ref, "main", "c2", { since: "c2", isAncestor })).toBe("yes");
    });

    test("record order decides, never the dates on the record", async () => {
      // The forge dates the c3 push later than c4's, as a skewed clock would; commits' author dates are never read either.
      const { p, ref } = make({ pushes: { main: [push("c1", "dev1", "2026-12-01T10:00:00Z"), push("c3", "dev2", "2026-12-01T23:00:00Z"), push("c4", "dev1", "2026-12-01T11:00:00Z")] } });
      expect(await wasBranchTip(p, ref, "main", "c3", { since: "c1", isAncestor })).toBe("yes");
    });

    test("a tip on another branch does not count", async () => {
      const { p, ref } = make({ pushes: { main: [push("c1"), push("c4")], other: [push("m1")] } });
      expect(await wasBranchTip(p, ref, "main", "m1", { since: "c1", isAncestor })).toBe("no");
    });

    test("a record that ends before reaching since is unknown", async () => {
      const { p, ref } = make({ pushes: { main: [push("c3"), push("c4")] } });
      expect(await wasBranchTip(p, ref, "main", "m1", { since: "c2", isAncestor })).toBe("unknown");
    });

    test("the first page that settles the answer is the last one read", async () => {
      const { forge, p, ref } = make({ pushes: { main: LONG } });
      expect(await wasBranchTip(p, ref, "main", "p250", { since: "p1", isAncestor: byIndex })).toBe("yes");
      expect(recordCalls(forge.calls)).toBe(1);
    });

    test("a tip deep in a long record is found across pages", async () => {
      const { forge, p, ref } = make({ pushes: { main: LONG } });
      expect(await wasBranchTip(p, ref, "main", "p5", { since: "p1", isAncestor: byIndex })).toBe("yes");
      expect(recordCalls(forge.calls)).toBe(3);
      expect(await pusherOf(p, ref, "main", "p5")).toBe("dev1");
    });

    test("an ancestry check that fails stops the scan as unknown, so an older push cannot answer yes", async () => {
      const { p, ref } = make({ pushes: { main: [push("c2"), push("c1"), push("c4")] } });
      const broken = async (a: string, b: string) => {
        if (a === "c1") throw new Error("git merge-base failed");
        return isAncestor(a, b);
      };
      expect(await wasBranchTip(p, ref, "main", "c2", { since: "c3", isAncestor: broken })).toBe("unknown");
    });

    test("a refusal is unreadable", async () => {
      const { p, ref } = make({ pushes: FULL, pushRecordRefused: true });
      expect(await wasBranchTip(p, ref, "main", "c3", { since: "c1", isAncestor })).toBe("unreadable");
    });

    test("an outage is unknown", async () => {
      for (const outage of ["timeout", 503, 401] as const) {
        const { p, ref } = make({ pushes: FULL, outage });
        expect(await wasBranchTip(p, ref, "main", "c3", { since: "c1", isAncestor })).toBe("unknown");
      }
    });
  });

  describe(`pusherOf: ${name}`, () => {
    test("names who pushed the commit as the tip", async () => {
      const { p, ref } = make({ pushes: FULL });
      expect(await pusherOf(p, ref, "main", "c3")).toBe("dev2");
    });

    test("null when the commit was never a tip, or the record is refused", async () => {
      expect(await pusherOf(make({ pushes: FULL }).p, make({ pushes: FULL }).ref, "main", "m1")).toBeNull();
      const refused = make({ pushes: FULL, pushRecordRefused: true });
      expect(await pusherOf(refused.p, refused.ref, "main", "c3")).toBeNull();
    });
  });
}

describe("#1308 review: who pushed", () => {
  test("pusherOf reads pusher.login when the activity entry carries it, and falls back to actor.login", async () => {
    const entries = [
      { id: 2, before: "c1", after: "c2", ref: "refs/heads/main", activity_type: "push", pusher: { login: "dev2" } },
      { id: 1, before: "0".repeat(40), after: "c1", ref: "refs/heads/main", activity_type: "push", actor: { login: "dev1" } },
    ];
    const p = fakeProbes({ exec: (argv) => (argv.join(" ").includes("/activity") ? { code: 0, stdout: `HTTP/2.0 200 OK\n\r\n${JSON.stringify(entries)}`, stderr: "" } : { code: 1, stdout: "", stderr: "unexpected" }) });
    const ref = forgeRefOf("git@github.com:acme/widgets.git", "t")!;
    expect(await pusherOf(p, ref, "main", "c2")).toBe("dev2");
    expect(await pusherOf(p, ref, "main", "c1")).toBe("dev1");
  });
});

describe("#1309 review: GitLab bulk push events", () => {
  const events = (rows: unknown[]) =>
    fakeProbes({ exec: (argv) => (argv.join(" ").includes("/events") ? { code: 0, stdout: JSON.stringify(rows), stderr: "" } : { code: 1, stdout: "", stderr: "unexpected" }) });
  const ref = forgeRefOf("https://gitlab.com/acme/widgets.git", "t")!;
  const pushed = (tip: string) => ({ action_name: "pushed to", author_username: "dev1", push_data: { commit_to: tip, ref: "main", ref_type: "branch", action: "pushed" } });
  const bulk = { action_name: "pushed to", author_username: "dev2", push_data: { commit_count: 0, commit_from: null, commit_to: null, ref: null, ref_count: 3, ref_type: "branch", action: "pushed" } };

  test("a bulk push event crossed before since makes a missing tip unknown, not no", async () => {
    expect(await wasBranchTip(events([pushed("c4"), bulk, pushed("c1")]), ref, "main", "m1", { since: "c1", isAncestor })).toBe("unknown");
  });

  test("a complete record back to since still says no", async () => {
    expect(await wasBranchTip(events([pushed("c4"), pushed("c1")]), ref, "main", "m1", { since: "c1", isAncestor })).toBe("no");
  });

  test("a branch deletion is not an incomplete event", async () => {
    const removed = { action_name: "deleted", push_data: { commit_to: null, ref: "main", ref_type: "branch", action: "removed" } };
    expect(await wasBranchTip(events([pushed("c4"), removed, pushed("c1")]), ref, "main", "m1", { since: "c1", isAncestor })).toBe("no");
  });
});

describe("talia #9633: GitLab bulk branch deletions", () => {
  test("a bulk deletion with no ref is not evidence of a missing tip", async () => {
    const rows = [
      { action_name: "pushed to", push_data: { commit_to: "c4", ref: "main", ref_type: "branch", action: "pushed" } },
      { action_name: "deleted", push_data: { commit_to: null, ref: null, ref_count: 4, ref_type: "branch", action: "removed" } },
      { action_name: "pushed to", push_data: { commit_to: "c1", ref: "main", ref_type: "branch", action: "pushed" } },
    ];
    const p = fakeProbes({ exec: (argv) => (argv.join(" ").includes("/events") ? { code: 0, stdout: JSON.stringify(rows), stderr: "" } : { code: 1, stdout: "", stderr: "unexpected" }) });
    expect(await wasBranchTip(p, forgeRefOf("https://gitlab.com/acme/widgets.git", "t")!, "main", "m1", { since: "c1", isAncestor })).toBe("no");
  });
});


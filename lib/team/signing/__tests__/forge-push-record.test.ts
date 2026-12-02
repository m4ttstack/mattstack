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
const FULL = { main: [push("c1"), push("c2"), push("c3", "dev2"), push("c4")] };

const FORGES = {
  github: (opts: Partial<FakeForgeOpts>) => {
    const forge = fakeGitHub({ users: ["dev1", "dev2"], ...opts });
    return { p: fakeProbes({ exec: forge.exec }), ref: forgeRefOf("git@github.com:acme/widgets.git", "token")! };
  },
  gitlab: (opts: Partial<FakeForgeOpts>) => {
    const forge = fakeGitLab({ users: ["dev1", "dev2"], ...opts });
    return { p: fakeProbes({ exec: forge.exec }), ref: forgeRefOf("https://gitlab.com/acme/widgets.git", "token")! };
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

    test("a genuine tip whose author date is hours in the future is still yes", async () => {
      // The forge dates the c3 push later than c4's, as a skewed clock or a hand-set date would; record order alone decides.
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

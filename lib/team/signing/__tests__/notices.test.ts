import { describe, expect, test } from "bun:test";
import { NOTIFICATION_DEFAULTS, NOTIFICATION_EVENT_KEYS } from "../../../../packages/rt-client/src/settings/notification-events.ts";
import { isNoticeRecipient, memoryLimiter, NOTICE_KEYS, noticeFor, ownerNotices, type NoticeKind } from "../notices.ts";
import type { CheckedPull } from "../checked-pull.ts";
import type { TrustRecord } from "../trust-store.ts";

const roles = { owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } };
const sam = { name: "sam", verified: false };
const HOUR = 60 * 60 * 1000;

function pull(scopesHeld: CheckedPull["scopesHeld"], mergesDecided: string[] = []): CheckedPull {
  return { outcome: "fast-forwarded", record: {} as TrustRecord, scopesHeld, mergesDecided };
}

describe("owner notices", () => {
  test("each kind yields its plain sentence", () => {
    const cases: [NoticeKind, string][] = [
      ["tampered", "widgets was changed outside mattstack by sam (unverified). rt keeps the last copy it checked until an owner's rt puts it back."],
      ["reverted", "widgets was changed outside mattstack by sam (unverified). rt put it back."],
      ["stale-signer", "The latest change to widgets was signed by sam (unverified), who no longer has access. Keep it or put it back with rt team review widgets --team acme."],
      ["rewound", "The org's history was rewritten by sam (unverified), so widgets waits for an owner's rt to restore it."],
      ["restore-stopped", "rt stopped restoring widgets: a different change already follows in the org's history, so an org owner decides which one stays."],
      ["merge-pushed", "sam (unverified) pushed a merge into the org's data. rt checked both sides."],
    ];
    for (const [kind, body] of cases) {
      const n = noticeFor(kind, "team:widgets", sam, "acme");
      expect(n?.key).toBe(NOTICE_KEYS[kind]);
      expect(n?.body).toBe(body);
    }
  });

  test("a pusher the forge's push record names carries no label, and no pusher reads as someone", () => {
    expect(noticeFor("reverted", "org", { name: "sam", verified: true }, "acme")?.body).toBe("The org's shared files were changed outside mattstack by sam. rt put it back.");
    expect(noticeFor("reverted", "team:widgets", null, "acme")?.body).toBe("widgets was changed outside mattstack by someone. rt put it back.");
  });

  test("every notice key is a notification event that defaults to on", () => {
    for (const key of Object.values(NOTICE_KEYS)) {
      expect(NOTIFICATION_EVENT_KEYS as readonly string[]).toContain(key);
      expect(NOTIFICATION_DEFAULTS[key]).toBe(true);
    }
  });

  test("only the scope's owners and the org's admins and owners are recipients; a member never is", () => {
    expect(isNoticeRecipient(roles, "team:widgets", "dev2")).toBe(true);
    expect(isNoticeRecipient(roles, "team:widgets", "dev1")).toBe(true);
    expect(isNoticeRecipient(roles, "team:widgets", "owner1")).toBe(true);
    expect(isNoticeRecipient(roles, "org", "dev2")).toBe(false);
    expect(isNoticeRecipient(roles, "team:widgets", "dev3")).toBe(false);
    expect(ownerNotices({ org: "acme", tip: "t1", pull: pull([{ scope: "team:widgets", kind: "tampered" }]), username: "dev3", roles, pusher: sam, limiter: memoryLimiter(), now: 0 })).toEqual([]);
  });

  test("a standing hold is told once; a new change to the scope is told again, at most once an hour", () => {
    const limiter = memoryLimiter();
    const held = pull([{ scope: "team:widgets", kind: "tampered" }]);
    const at = (tip: string, now: number) => ownerNotices({ org: "acme", tip, pull: held, username: "dev2", roles, pusher: sam, limiter, now });
    expect(at("t1", 0)).toHaveLength(1);
    expect(at("t1", HOUR + 1)).toEqual([]);
    expect(at("t2", HOUR - 1)).toEqual([]);
    expect(at("t3", HOUR + 2)).toHaveLength(1);
    expect(at("t3", 3 * HOUR)).toEqual([]);
  });

  test("a standing tamper is one event even when unrelated pushes move the tip", () => {
    const limiter = memoryLimiter();
    const record = { outcomes: { "team:widgets": { kind: "tampered", at: { commit: "a1", seq: 1, manifestHash: "h" }, reason: "r" } }, state: { mark: "m1" } } as unknown as TrustRecord;
    const held: CheckedPull = { outcome: "fast-forwarded", record, scopesHeld: [{ scope: "team:widgets", kind: "tampered" }] };
    expect(ownerNotices({ org: "acme", tip: "t1", pull: held, username: "dev2", roles, pusher: sam, limiter, now: 0 })).toHaveLength(1);
    expect(ownerNotices({ org: "acme", tip: "t2", pull: held, username: "dev2", roles, pusher: sam, limiter, now: 2 * HOUR })).toEqual([]);
  });

  test("a dry run reads the limiter without marking it", () => {
    const limiter = memoryLimiter();
    const held = pull([{ scope: "team:widgets", kind: "tampered" }]);
    expect(ownerNotices({ org: "acme", tip: "t1", pull: held, username: "dev2", roles, pusher: null, limiter, now: 0, dryRun: true })).toHaveLength(1);
    expect(ownerNotices({ org: "acme", tip: "t1", pull: held, username: "dev2", roles, pusher: sam, limiter, now: 1 })).toHaveLength(1);
    expect(ownerNotices({ org: "acme", tip: "t1", pull: held, username: "dev2", roles, pusher: null, limiter, now: 2, dryRun: true })).toEqual([]);
  });

  test("a stale signer is named from their own signature, verified, never from whoever pushed later", () => {
    const sent = ownerNotices({ org: "acme", tip: "t1", pull: pull([{ scope: "team:widgets", kind: "stale-signer" }]), username: "dev2", roles, pusher: { name: "dev1", verified: true }, limiter: memoryLimiter(), now: 0, signers: { "team:widgets": { name: "leaver", verified: true } } });
    expect(sent[0]?.body).toContain("signed by leaver, who no longer has access");
  });

  test("a rewound scope this owner's rt just restored sends no rewound notice", () => {
    const sent = ownerNotices({ org: "acme", tip: "t1", pull: pull([{ scope: "team:widgets", kind: "rewound" }]), username: "dev2", roles, pusher: sam, limiter: memoryLimiter(), now: 0, restored: true });
    expect(sent).toEqual([]);
  });

  test("a hold and its put-back share the hour", () => {
    const limiter = memoryLimiter();
    const held = pull([{ scope: "team:widgets", kind: "tampered" }]);
    expect(ownerNotices({ org: "acme", tip: "t1", pull: held, username: "dev1", roles, pusher: sam, limiter, now: 0, reverted: ["team:widgets"] })).toHaveLength(1);
    expect(ownerNotices({ org: "acme", tip: "t1", pull: held, username: "dev1", roles, pusher: sam, limiter, now: 1 })).toEqual([]);
  });

  test("a reverted scope says it was put back instead of held", () => {
    const sent = ownerNotices({ org: "acme", tip: "t1", pull: pull([{ scope: "team:widgets", kind: "tampered" }]), username: "dev1", roles, pusher: sam, limiter: memoryLimiter(), now: 0, reverted: ["team:widgets"] });
    expect(sent.map((n) => n.key)).toEqual([NOTICE_KEYS.reverted]);
  });

  test("a decided merge with no scope change still sends org_merge_pushed", () => {
    const sent = ownerNotices({ org: "acme", tip: "t1", pull: pull([], ["c".repeat(40)]), username: "dev1", roles, pusher: sam, limiter: memoryLimiter(), now: 0 });
    expect(sent).toEqual([expect.objectContaining({ key: NOTICE_KEYS["merge-pushed"], scope: "org" })]);
  });

  test("a stopped restore names its scope", () => {
    const sent = ownerNotices({ org: "acme", tip: "t1", pull: pull([{ scope: "team:widgets", kind: "rewound" }]), username: "dev2", roles, pusher: sam, limiter: memoryLimiter(), now: 0, restoreStopped: ["team:widgets"] });
    expect(sent.map((n) => n.key).sort()).toEqual([NOTICE_KEYS["restore-stopped"], NOTICE_KEYS.rewound].sort());
  });
});

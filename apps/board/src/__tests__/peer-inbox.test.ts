import { describe, expect, test } from 'bun:test';

import type { AnnouncementPayload } from '@mattstack/rt-client';
import type { Envelope, NudgeResult } from '../peer/envelope.ts';
import { materializeEnvelope, type MaterializeDeps } from '../peer/inbox.ts';
import type { NudgeState } from '../peer/nudges.ts';
import type { PeerReviewState } from '../peer/peer-reviews.ts';
import type { ReceivedReadyNotice } from '../peer/ready-notice.ts';

const URL_A = 'https://gitlab.com/acme/webapp/-/merge_requests/4821';

interface FinishCall {
  mrUrl: string;
  finish: {
    result: 'done' | 'failed' | 'stopped';
    outcome?: string;
    reason?: string;
    at: number;
  };
  ifSentBefore: number;
  nudgeId?: string;
}

/** Recording fake deps -- every call is pushed to its own array so tests can
    assert both "was it called" and "with exactly what". */
function fakeDeps(): MaterializeDeps & {
  peerReviews: PeerReviewState[];
  nudges: NudgeState[];
  resolutions: Array<{
    mrUrl: string;
    resolution: {
      result: NudgeResult | 'confirmed' | 'parked';
      reason?: string;
      at: number;
    };
  }>;
  finishes: FinishCall[];
  announced: Array<{ id: string; payload: AnnouncementPayload; from: string }>;
  readyNotices: ReceivedReadyNotice[];
  /** The sender each resolve or finish call named, in call order. */
  froms: Array<string | undefined>;
  logs: string[];
} {
  const peerReviews: PeerReviewState[] = [];
  const nudges: NudgeState[] = [];
  const resolutions: Array<{
    mrUrl: string;
    resolution: {
      result: NudgeResult | 'confirmed' | 'parked';
      reason?: string;
      at: number;
    };
  }> = [];
  const finishes: FinishCall[] = [];
  const froms: Array<string | undefined> = [];
  const logs: string[] = [];
  const readyNotices: ReceivedReadyNotice[] = [];
  const announced: Array<{
    id: string;
    payload: AnnouncementPayload;
    from: string;
  }> = [];
  return {
    announced,
    readyNotices,
    writeReadyNotice(n) {
      readyNotices.push(n);
    },
    isOrgAdmin: u => u === 'admin1',
    async notifyAnnouncement(id, payload, from) {
      announced.push({ id, payload, from });
    },
    keepAnnouncement() {},
    froms,
    peerReviews,
    nudges,
    resolutions,
    finishes,
    logs,
    writePeerReview(s) {
      peerReviews.push(s);
      return true;
    },
    writeNudge(n) {
      nudges.push(n);
    },
    resolveSentNudge(mrUrl, resolution, from) {
      resolutions.push({ mrUrl, resolution });
      froms.push(from);
    },
    finishSentNudge(mrUrl, finish, ifSentBefore, nudgeId, from) {
      froms.push(from);
      finishes.push({
        mrUrl,
        finish,
        ifSentBefore,
        ...(nudgeId !== undefined ? { nudgeId } : {}),
      });
    },
    log(line) {
      logs.push(line);
    },
  };
}

function envelope(over: Partial<Envelope> = {}): Envelope {
  return {
    id: 'env-1',
    to: 'ada',
    from: 'grace',
    type: 'review-state',
    sentAt: 100,
    receivedAt: 200,
    payload: {},
    ...over,
  };
}

describe('materializeEnvelope', () => {
  describe('review-state', () => {
    test('writes a peer review with reviewer merged from envelope.from', () => {
      const deps = fakeDeps();
      const e = envelope({
        from: 'grace',
        payload: {
          mrUrl: URL_A,
          iid: 4821,
          status: 'reviewing',
          updatedAt: 500,
        },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.peerReviews).toEqual([
        {
          mrUrl: URL_A,
          iid: 4821,
          status: 'reviewing',
          updatedAt: 500,
          reviewer: 'grace',
          receivedAt: 200,
        },
      ]);
    });

    test('inbox: parked resolves the sent ask; a later reviewing puts it back to confirmed', () => {
      const deps = fakeDeps();
      const state = (status: string, updatedAt: number, extra = {}) =>
        envelope({
          payload: {
            mrUrl: URL_A,
            iid: 4821,
            status,
            updatedAt,
            nudgeId: 'ask-1',
            ...extra,
          },
        });
      materializeEnvelope(state('parked', 500, { parkedAt: 450 }), deps, 1000);
      materializeEnvelope(state('reviewing', 600), deps, 2000);
      expect(deps.peerReviews[0]).toMatchObject({
        status: 'parked',
        parkedAt: 450,
      });
      expect(deps.resolutions).toEqual([
        { mrUrl: URL_A, resolution: { result: 'parked', at: 1000 } },
        { mrUrl: URL_A, resolution: { result: 'confirmed', at: 2000 } },
      ]);
      expect(deps.finishes).toEqual([]);
      expect(deps.froms).toEqual(['grace', 'grace']);
    });

    test('a stopped review-state finishes the ask as stopped, with its reason', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          payload: {
            mrUrl: URL_A,
            iid: 4821,
            status: 'stopped',
            reason: 'abandoned',
            updatedAt: 500,
            nudgeId: 'ask-1',
          },
        }),
        deps,
        1000
      );
      expect(deps.peerReviews[0]).toMatchObject({
        status: 'stopped',
        reason: 'abandoned',
      });
      expect(deps.resolutions).toEqual([]);
      expect(deps.finishes).toEqual([
        {
          mrUrl: URL_A,
          finish: { result: 'stopped', reason: 'abandoned', at: 1000 },
          ifSentBefore: 500,
          nudgeId: 'ask-1',
        },
      ]);
    });

    test('a non-author peer review leaves sent nudges alone', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          from: 'mira',
          payload: { mrUrl: URL_A, iid: 4821, status: 'done', updatedAt: 500 },
        }),
        deps,
        1000
      );
      expect(deps.peerReviews).toHaveLength(1);
      expect(deps.nudges).toEqual([]);
      expect(deps.froms.length).toBeGreaterThan(0);
      expect(deps.froms.every(f => f === 'mira')).toBe(true);
    });

    test("status 'reviewing' also confirms any pending sent nudge for the MR", () => {
      const deps = fakeDeps();
      const e = envelope({
        payload: {
          mrUrl: URL_A,
          iid: 4821,
          status: 'reviewing',
          updatedAt: 500,
        },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.resolutions).toEqual([
        { mrUrl: URL_A, resolution: { result: 'confirmed', at: 1000 } },
      ]);
    });

    test("status 'queued' also confirms any pending sent nudge for the MR", () => {
      const deps = fakeDeps();
      const e = envelope({
        payload: { mrUrl: URL_A, iid: 4821, status: 'queued', updatedAt: 500 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.resolutions).toEqual([
        { mrUrl: URL_A, resolution: { result: 'confirmed', at: 1000 } },
      ]);
    });

    test("status 'done' does not resolve a sent nudge", () => {
      const deps = fakeDeps();
      const e = envelope({
        payload: { mrUrl: URL_A, iid: 4821, status: 'done', updatedAt: 500 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.peerReviews.length).toBe(1);
      expect(deps.resolutions).toEqual([]);
    });

    test("status 'done' finishes the sent nudge with the verdict, guarded on the review's updatedAt", () => {
      const deps = fakeDeps();
      const e = envelope({
        payload: {
          mrUrl: URL_A,
          iid: 4821,
          status: 'done',
          outcome: 'comment',
          updatedAt: 500,
        },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.finishes).toEqual([
        {
          mrUrl: URL_A,
          finish: { result: 'done', outcome: 'comment', at: 1000 },
          ifSentBefore: 500,
        },
      ]);
    });

    test("status 'error' fails the sent nudge", () => {
      const deps = fakeDeps();
      const e = envelope({
        payload: { mrUrl: URL_A, iid: 4821, status: 'error', updatedAt: 500 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.finishes).toEqual([
        {
          mrUrl: URL_A,
          finish: { result: 'failed', at: 1000 },
          ifSentBefore: 500,
        },
      ]);
    });

    test('every resolve and finish names the sender, so the store can ignore a different teammate', () => {
      const deps = fakeDeps();
      for (const status of ['reviewing', 'done', 'error'])
        materializeEnvelope(
          envelope({
            from: 'bob',
            payload: { mrUrl: URL_A, iid: 4821, status, updatedAt: 500 },
          }),
          deps,
          1000
        );
      expect(deps.froms).toEqual(['bob', 'bob', 'bob']);
    });

    test('an in-flight status never finishes the sent nudge', () => {
      for (const status of ['queued', 'reviewing'] as const) {
        const deps = fakeDeps();
        const e = envelope({
          payload: { mrUrl: URL_A, iid: 4821, status, updatedAt: 500 },
        });
        materializeEnvelope(e, deps, 1000);
        expect(deps.finishes).toEqual([]);
      }
    });

    test('malformed review-state payload only logs, never writes or resolves', () => {
      const deps = fakeDeps();
      const e = envelope({ from: 'grace', payload: { mrUrl: URL_A } });
      materializeEnvelope(e, deps, 1000);
      expect(deps.peerReviews).toEqual([]);
      expect(deps.resolutions).toEqual([]);
      expect(deps.nudges).toEqual([]);
      expect(deps.logs.length).toBe(1);
      expect(deps.logs[0]).toContain('grace');
      expect(deps.logs[0]).toContain(e.id);
    });
  });

  describe('re-review-request', () => {
    test('writes a nudge from envelope id/from/receivedAt and payload mrUrl/iid/note', () => {
      const deps = fakeDeps();
      const e = envelope({
        id: 'env-42',
        type: 're-review-request',
        from: 'ada',
        receivedAt: 777,
        payload: {
          mrUrl: URL_A,
          iid: 4821,
          note: 'please re-check the migration',
        },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.nudges).toEqual([
        {
          id: 'env-42',
          mrUrl: URL_A,
          iid: 4821,
          from: 'ada',
          note: 'please re-check the migration',
          receivedAt: 777,
          materializedAt: 1000,
        },
      ]);
      expect(deps.resolutions).toEqual([]);
      expect(deps.peerReviews).toEqual([]);
    });

    test('malformed re-review-request payload only logs', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 're-review-request',
        from: 'ada',
        payload: { mrUrl: URL_A },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.nudges).toEqual([]);
      expect(deps.logs.length).toBe(1);
    });
  });

  describe('review-request', () => {
    test('writes a kind:"review" nudge from envelope and payload fields', () => {
      const deps = fakeDeps();
      const e = envelope({
        id: 'env-77',
        type: 'review-request',
        from: 'ada',
        receivedAt: 888,
        payload: { mrUrl: URL_A, iid: 4821, note: 'fresh eyes please' },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.nudges).toEqual([
        {
          id: 'env-77',
          mrUrl: URL_A,
          iid: 4821,
          from: 'ada',
          note: 'fresh eyes please',
          receivedAt: 888,
          materializedAt: 1000,
          kind: 'review',
        },
      ]);
      expect(deps.resolutions).toEqual([]);
      expect(deps.peerReviews).toEqual([]);
    });

    test('carries the title and source branch onto the nudge', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          type: 'review-request',
          payload: {
            mrUrl: URL_A,
            iid: 4821,
            title: 'debounce the claim search',
            sourceBranch: 'acme-1388-x',
          },
        }),
        deps,
        1000
      );
      expect(deps.nudges[0]).toMatchObject({
        title: 'debounce the claim search',
        sourceBranch: 'acme-1388-x',
      });
    });

    test('malformed review-request payload only logs', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'review-request',
        from: 'ada',
        payload: { iid: 4821 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.nudges).toEqual([]);
      expect(deps.logs.length).toBe(1);
    });
  });

  describe('respond-request', () => {
    test('writes a kind:"respond" nudge', () => {
      const deps = fakeDeps();
      const e = envelope({
        id: 'env-88',
        type: 'respond-request',
        from: 'jo',
        receivedAt: 900,
        payload: { mrUrl: URL_A, iid: 4821 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.nudges).toEqual([
        {
          id: 'env-88',
          mrUrl: URL_A,
          iid: 4821,
          from: 'jo',
          note: undefined,
          receivedAt: 900,
          materializedAt: 1000,
          kind: 'respond',
        },
      ]);
    });
  });

  describe('respond-state', () => {
    test('a non-terminal respond state confirms the sent ask', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'respond-state',
        from: 'pat',
        payload: { mrUrl: URL_A, iid: 4821, status: 'triaging', updatedAt: 5 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.resolutions).toEqual([
        { mrUrl: URL_A, resolution: { result: 'confirmed', at: 1000 } },
      ]);
      expect(deps.finishes).toEqual([]);
      expect(deps.peerReviews).toEqual([]);
    });

    test('a done respond state finishes the sent ask', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'respond-state',
        from: 'pat',
        payload: { mrUrl: URL_A, iid: 4821, status: 'done', updatedAt: 7 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.finishes).toEqual([
        {
          mrUrl: URL_A,
          finish: { result: 'done', at: 1000 },
          ifSentBefore: 7,
        },
      ]);
      expect(deps.peerReviews).toEqual([]);
    });

    test('an errored respond state fails the sent ask', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'respond-state',
        from: 'pat',
        payload: { mrUrl: URL_A, iid: 4821, status: 'error', updatedAt: 7 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.finishes).toEqual([
        {
          mrUrl: URL_A,
          finish: { result: 'failed', at: 1000 },
          ifSentBefore: 7,
        },
      ]);
      expect(deps.resolutions).toEqual([]);
    });

    test('a done respond state carrying the nudge id finishes by id, not clocks', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'respond-state',
        from: 'pat',
        payload: {
          mrUrl: URL_A,
          iid: 4821,
          status: 'done',
          updatedAt: 7,
          nudgeId: 'ask-9',
        },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.finishes).toEqual([
        {
          mrUrl: URL_A,
          finish: { result: 'done', at: 1000 },
          ifSentBefore: 7,
          nudgeId: 'ask-9',
        },
      ]);
    });

    test('malformed respond-state only logs', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'respond-state',
        from: 'pat',
        payload: { mrUrl: URL_A },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.resolutions).toEqual([]);
      expect(deps.logs.length).toBe(1);
    });
  });

  describe('nudge-outcome', () => {
    test('resolves the sent nudge with result/reason/at', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'nudge-outcome',
        payload: {
          mrUrl: URL_A,
          iid: 4821,
          nudgeId: 'env-42',
          result: 'launched',
          reason: 'shipped it',
        },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.resolutions).toEqual([
        {
          mrUrl: URL_A,
          resolution: { result: 'launched', reason: 'shipped it', at: 1000 },
        },
      ]);
    });

    test('malformed nudge-outcome payload only logs', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'nudge-outcome',
        from: 'grace',
        payload: { mrUrl: URL_A, iid: 4821 },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.resolutions).toEqual([]);
      expect(deps.logs.length).toBe(1);
    });
  });

  describe('unknown envelope type', () => {
    test('only logs -- no writes, no resolves', () => {
      const deps = fakeDeps();
      const e = envelope({
        type: 'smoke-signal',
        from: 'grace',
        payload: { anything: true },
      });
      materializeEnvelope(e, deps, 1000);
      expect(deps.peerReviews).toEqual([]);
      expect(deps.nudges).toEqual([]);
      expect(deps.resolutions).toEqual([]);
      expect(deps.logs.length).toBe(1);
      expect(deps.logs[0]).toContain('smoke-signal');
      expect(deps.logs[0]).toContain('grace');
    });
  });

  describe('now default', () => {
    test('defaults now to Date.now() when omitted', () => {
      const deps = fakeDeps();
      const before = Date.now();
      const e = envelope({
        type: 'nudge-outcome',
        payload: {
          mrUrl: URL_A,
          iid: 4821,
          nudgeId: 'env-42',
          result: 'rejected',
        },
      });
      materializeEnvelope(e, deps);
      const after = Date.now();
      expect(deps.resolutions.length).toBe(1);
      const at = deps.resolutions[0]!.resolution.at;
      expect(at >= before && at <= after).toBe(true);
    });
  });

  describe('ask echo', () => {
    test('an error review-state passes its reason to finish', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          payload: {
            mrUrl: URL_A,
            iid: 4821,
            status: 'error',
            updatedAt: 500,
            reason: 'pane closed',
            nudgeId: 'ask-1',
          },
        }),
        deps,
        1000
      );
      expect(deps.finishes[0]?.finish).toEqual({
        result: 'failed',
        reason: 'pane closed',
        at: 1000,
      });
    });

    test('a done review-state never carries a reason into finish', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          payload: {
            mrUrl: URL_A,
            iid: 4821,
            status: 'done',
            updatedAt: 500,
            reason: 'ignored',
          },
        }),
        deps,
        1000
      );
      expect(deps.finishes[0]?.finish.reason).toBeUndefined();
    });

    test('a finishing review-state passes its nudgeId to finish', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          payload: {
            mrUrl: URL_A,
            iid: 4821,
            status: 'done',
            outcome: 'comment',
            updatedAt: 500,
            nudgeId: 'ask-1',
          },
        }),
        deps,
        1000
      );
      expect(deps.finishes[0]?.nudgeId).toBe('ask-1');
    });

    test('a review-state with no nudgeId still finishes on the updatedAt guard', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          payload: { mrUrl: URL_A, iid: 4821, status: 'done', updatedAt: 500 },
        }),
        deps,
        1000
      );
      expect(deps.finishes[0]).toEqual({
        mrUrl: URL_A,
        finish: { result: 'done', at: 1000 },
        ifSentBefore: 500,
      });
    });

    test('an inbound ask records when this board materialized it', () => {
      const deps = fakeDeps();
      materializeEnvelope(
        envelope({
          id: 'env-9',
          type: 're-review-request',
          payload: { mrUrl: URL_A, iid: 4821 },
        }),
        deps,
        1234
      );
      expect(deps.nudges[0]?.materializedAt).toBe(1234);
    });
  });

  test('a nudge-outcome passes decline fields to the resolver', () => {
    const calls: unknown[] = [];
    materializeEnvelope(
      {
        id: 'e',
        to: 'rae',
        from: 'mira',
        type: 'nudge-outcome',
        sentAt: 1,
        receivedAt: 1,
        payload: {
          mrUrl: 'u',
          iid: 1,
          nudgeId: 'n',
          result: 'rejected',
          reason: 'not my area',
          declined: true,
          declineNote: 'ask Tom',
        },
      },
      { ...fakeDeps(), resolveSentNudge: (_u, r) => calls.push(r) },
      5
    );
    expect(calls).toEqual([
      {
        result: 'rejected',
        reason: 'not my area',
        declined: true,
        declineNote: 'ask Tom',
        at: 5,
      },
    ]);
  });
});

const now = 1_000_000_000;
const DAY = 86_400_000;

function announcement(over: Partial<Envelope> = {}): Envelope {
  return envelope({
    type: 'announcement',
    payload: { title: 'Update rt', message: 'Today please' },
    ...over,
  });
}

describe('announcement', () => {
  test('from an org admin notifies with the envelope id', () => {
    const deps = fakeDeps();
    materializeEnvelope(
      announcement({ id: 'a1', from: 'admin1', receivedAt: now }),
      deps,
      now
    );
    expect(deps.announced).toEqual([
      {
        id: 'a1',
        payload: { title: 'Update rt', message: 'Today please' },
        from: 'admin1',
      },
    ]);
  });
  test('from anyone else is dropped and logged', () => {
    const deps = fakeDeps();
    materializeEnvelope(
      announcement({ from: 'member1', receivedAt: now }),
      deps,
      now
    );
    expect(deps.announced).toEqual([]);
    expect(deps.logs).toHaveLength(1);
  });
  test('over a day old is dropped', () => {
    const deps = fakeDeps();
    materializeEnvelope(
      announcement({ from: 'admin1', receivedAt: now - DAY - 1 }),
      deps,
      now
    );
    expect(deps.announced).toEqual([]);
  });
  test('exactly a day old still shows', () => {
    const deps = fakeDeps();
    materializeEnvelope(
      announcement({ from: 'admin1', receivedAt: now - DAY }),
      deps,
      now
    );
    expect(deps.announced).toHaveLength(1);
  });
  test('a malformed one is logged', () => {
    const deps = fakeDeps();
    materializeEnvelope(
      announcement({
        from: 'admin1',
        receivedAt: now,
        payload: { title: '' },
      }),
      deps,
      now
    );
    expect(deps.announced).toEqual([]);
    expect(deps.logs).toHaveLength(1);
  });
});

describe('ready-notice', () => {
  test('writes the notice with the sender and the relay clock', () => {
    const deps = fakeDeps();
    materializeEnvelope(
      envelope({
        type: 'ready-notice',
        from: 'bob',
        receivedAt: 300,
        payload: { mrUrl: URL_A, iid: 4 },
      }),
      deps,
      1000
    );
    expect(deps.readyNotices).toEqual([
      { mrUrl: URL_A, iid: 4, from: 'bob', receivedAt: 300 },
    ]);
    expect(deps.logs).toEqual([]);
  });
  test('a payload without iid is logged and dropped', () => {
    const deps = fakeDeps();
    materializeEnvelope(
      envelope({
        type: 'ready-notice',
        from: 'bob',
        payload: { mrUrl: URL_A },
      }),
      deps
    );
    expect(deps.readyNotices).toEqual([]);
    expect(deps.logs.join('\n')).toContain('malformed ready-notice');
  });
});

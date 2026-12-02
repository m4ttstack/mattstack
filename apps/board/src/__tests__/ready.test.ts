import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_READY,
  readyCanMatch,
  readySignal,
  resolveReadyRules,
  type ReadyRules,
  type ReadyRule,
} from '../ready.ts';

describe('resolveReadyRules', () => {
  test('unset ready is slack post only', () => {
    expect(resolveReadyRules(undefined, undefined)).toEqual(DEFAULT_READY);
  });
  test('labels come from label actions', () => {
    const cfg = resolveReadyRules({ signals: ['label'] }, [
      { kind: 'label', names: ['Ready-For-Review'] },
      { kind: 'slack' },
      { kind: 'label', names: ['ready-for-review'] },
    ]);
    expect(cfg.labels).toEqual(['Ready-For-Review']);
    expect(cfg.actions.map(a => a.kind)).toEqual(['label', 'slack', 'label']);
  });
  test('unknown signal names are dropped', () => {
    expect(
      resolveReadyRules({ signals: ['posted', 'label'] }, []).signals
    ).toEqual(['label']);
  });
  test('a non-array signals value means slack post only', () => {
    expect(resolveReadyRules({ signals: 'label' }, []).signals).toEqual([
      'slackPost',
    ]);
  });
  test('malformed action entries are dropped', () => {
    expect(
      resolveReadyRules({}, [{ kind: 'label' }, { kind: 'slack' }, 'x'])
        .actions
    ).toEqual([{ kind: 'slack' }]);
  });
  test('a label action with a comma in a name is dropped', () => {
    expect(
      resolveReadyRules({}, [{ kind: 'label', names: ['ready, now'] }]).actions
    ).toEqual([]);
  });
  test('a non-array actions value means no actions', () => {
    expect(resolveReadyRules({}, { kind: 'slack' }).actions).toEqual([]);
  });
});

describe('readySignal', () => {
  test('label signal matches case-insensitively', () => {
    const cfg = {
      signals: ['label'],
      labels: ['Ready-For-Review'],
      actions: [],
    } as ReadyRules;
    expect(readySignal({ labels: ['ready-for-review'] }, cfg)).toBe('label');
  });
  test('a row without labels never matches the label signal', () => {
    const cfg = {
      signals: ['label'],
      labels: ['ready-for-review'],
      actions: [],
    } as ReadyRules;
    expect(readySignal({}, cfg)).toBeNull();
  });
  test('first configured signal wins', () => {
    const cfg = {
      signals: ['reviewers', 'slackPost'],
      labels: [],
      actions: [],
    } as ReadyRules;
    expect(
      readySignal(
        { slack: { posted: true }, reviews: { reviewers: [{}] } },
        cfg
      )
    ).toBe('reviewers');
  });
  test('default config matches a slack post only', () => {
    expect(readySignal({ slack: { posted: true } }, DEFAULT_READY)).toBe(
      'slackPost'
    );
    expect(
      readySignal({ slack: null, labels: ['x'] }, DEFAULT_READY)
    ).toBeNull();
  });
  test('the notDraft signal matches any MR out of draft', () => {
    const cfg = resolveReadyRules({ signals: ['notDraft'] }, []);
    expect(cfg.signals).toEqual(['notDraft']);
    expect(readySignal({ isDraft: false }, cfg)).toBe('notDraft');
    expect(readySignal({ isDraft: true }, cfg)).toBeNull();
  });
  test('empty signals means nothing is ready', () => {
    expect(
      readySignal(
        { slack: { posted: true } },
        resolveReadyRules({ signals: [] }, [])
      )
    ).toBeNull();
  });
});

describe('the ready rule', () => {
  const labelAction = [{ kind: 'label', names: ['ready-for-review'] }];
  const nested = {
    and: ['notDraft', { or: ['label', 'slackPost'] }],
  };

  test('signals alone resolve to an or rule over them', () => {
    expect(
      resolveReadyRules({ signals: ['reviewers', 'slackPost'] }, []).rule
    ).toEqual({ or: ['reviewers', 'slackPost'] });
  });
  test('a rule wins over the signals list', () => {
    const cfg = resolveReadyRules(
      { signals: ['slackPost'], rule: 'notDraft' },
      []
    );
    expect(
      readySignal({ slack: { posted: true }, isDraft: true }, cfg)
    ).toBeNull();
    expect(readySignal({ isDraft: false }, cfg)).toBe('notDraft');
  });
  test('and needs every part', () => {
    const cfg = resolveReadyRules(
      { rule: { and: ['notDraft', 'reviewers'] } },
      []
    );
    expect(readySignal({ isDraft: false }, cfg)).toBeNull();
    expect(
      readySignal({ isDraft: false, reviews: { reviewers: [{}] } }, cfg)
    ).toBe('notDraft');
  });
  test('or needs any part, and names the first that matched', () => {
    const cfg = resolveReadyRules(
      { rule: { or: ['notDraft', 'reviewers'] } },
      []
    );
    expect(
      readySignal({ isDraft: true, reviews: { reviewers: [{}] } }, cfg)
    ).toBe('reviewers');
    expect(readySignal({ isDraft: true }, cfg)).toBeNull();
  });
  test('rules nest', () => {
    const cfg = resolveReadyRules({ rule: nested }, labelAction);
    expect(readySignal({ isDraft: false, slack: { posted: true } }, cfg)).toBe(
      'notDraft'
    );
    expect(
      readySignal({ isDraft: false, labels: ['Ready-For-Review'] }, cfg)
    ).toBe('notDraft');
    expect(
      readySignal({ isDraft: true, slack: { posted: true } }, cfg)
    ).toBeNull();
    expect(readySignal({ isDraft: false }, cfg)).toBeNull();
  });
  test('a rule nested past four levels falls back, as the setter refuses it', () => {
    const four: ReadyRule = {
      or: [{ and: [{ or: [{ and: ['notDraft'] }] }] }],
    };
    const five = { or: [{ and: [{ or: [{ and: [{ or: ['notDraft'] }] }] }] }] };
    expect(
      resolveReadyRules({ signals: ['label'], rule: four }, []).rule
    ).toEqual(four);
    expect(
      resolveReadyRules({ signals: ['label'], rule: five }, []).rule
    ).toEqual({
      or: ['label'],
    });
  });
  test('a malformed rule falls back to the signals', () => {
    for (const rule of [
      'posted',
      { not: 'notDraft' },
      { and: [] },
      { and: ['notDraft'], or: ['label'] },
      { or: ['notDraft', { var: 'label' }] },
      ['notDraft'],
    ]) {
      expect(resolveReadyRules({ signals: ['label'], rule }, []).rule).toEqual(
        {
          or: ['label'],
        }
      );
    }
  });
  test("signals lists the rule's signals, in order, once each", () => {
    expect(
      resolveReadyRules(
        {
          rule: {
            or: [{ and: ['notDraft', 'label'] }, 'notDraft', 'slackPost'],
          },
        },
        []
      ).signals
    ).toEqual(['notDraft', 'label', 'slackPost']);
  });
  test('an and holding a label part never matches without label names', () => {
    const cfg = resolveReadyRules(
      { rule: { and: ['notDraft', 'label'] } },
      []
    );
    expect(
      readySignal({ isDraft: false, labels: ['ready-for-review'] }, cfg)
    ).toBeNull();
    expect(readyCanMatch(cfg, true)).toBe(false);
  });
});

describe('readyCanMatch', () => {
  test('an or can match when any part can', () => {
    const cfg = resolveReadyRules({ rule: { or: ['label', 'notDraft'] } }, []);
    expect(readyCanMatch(cfg, false)).toBe(true);
  });
  test('a Slack part needs Slack', () => {
    const cfg = resolveReadyRules(
      { rule: { and: ['notDraft', 'slackPost'] } },
      []
    );
    expect(readyCanMatch(cfg, false)).toBe(false);
    expect(readyCanMatch(cfg, true)).toBe(true);
  });
  test('empty signals can never match', () => {
    expect(readyCanMatch(resolveReadyRules({ signals: [] }, []), true)).toBe(
      false
    );
  });
  test('a hand-built config without a rule reads its signals', () => {
    const cfg = {
      signals: ['notDraft'],
      labels: [],
      actions: [],
    } as ReadyRules;
    expect(readyCanMatch(cfg, false)).toBe(true);
    expect(readySignal({ isDraft: false }, cfg)).toBe('notDraft');
  });
});

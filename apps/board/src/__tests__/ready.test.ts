import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_READY,
  readySignal,
  resolveReadyConfig,
  type ReadyConfig,
} from '../ready.ts';

describe('resolveReadyConfig', () => {
  test('unset ready is slack post only', () => {
    expect(resolveReadyConfig(undefined, undefined)).toEqual(DEFAULT_READY);
  });
  test('labels come from label actions', () => {
    const cfg = resolveReadyConfig({ signals: ['label'] }, [
      { kind: 'label', names: ['Ready-For-Review'] },
      { kind: 'slack' },
      { kind: 'label', names: ['ready-for-review'] },
    ]);
    expect(cfg.labels).toEqual(['Ready-For-Review']);
    expect(cfg.actions.map(a => a.kind)).toEqual(['label', 'slack', 'label']);
  });
  test('unknown signal names are dropped', () => {
    expect(
      resolveReadyConfig({ signals: ['posted', 'label'] }, []).signals
    ).toEqual(['label']);
  });
  test('a non-array signals value means slack post only', () => {
    expect(resolveReadyConfig({ signals: 'label' }, []).signals).toEqual([
      'slackPost',
    ]);
  });
  test('malformed action entries are dropped', () => {
    expect(
      resolveReadyConfig({}, [{ kind: 'label' }, { kind: 'slack' }, 'x'])
        .actions
    ).toEqual([{ kind: 'slack' }]);
  });
  test('a label action with a comma in a name is dropped', () => {
    expect(
      resolveReadyConfig({}, [{ kind: 'label', names: ['ready, now'] }]).actions
    ).toEqual([]);
  });
  test('a non-array actions value means no actions', () => {
    expect(resolveReadyConfig({}, { kind: 'slack' }).actions).toEqual([]);
  });
});

describe('readySignal', () => {
  test('label signal matches case-insensitively', () => {
    const cfg = {
      signals: ['label'],
      labels: ['Ready-For-Review'],
      actions: [],
    } as ReadyConfig;
    expect(readySignal({ labels: ['ready-for-review'] }, cfg)).toBe('label');
  });
  test('a row without labels never matches the label signal', () => {
    const cfg = {
      signals: ['label'],
      labels: ['ready-for-review'],
      actions: [],
    } as ReadyConfig;
    expect(readySignal({}, cfg)).toBeNull();
  });
  test('first configured signal wins', () => {
    const cfg = {
      signals: ['reviewers', 'slackPost'],
      labels: [],
      actions: [],
    } as ReadyConfig;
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
    const cfg = resolveReadyConfig({ signals: ['notDraft'] }, []);
    expect(cfg.signals).toEqual(['notDraft']);
    expect(readySignal({ isDraft: false }, cfg)).toBe('notDraft');
    expect(readySignal({ isDraft: true }, cfg)).toBeNull();
  });
  test('empty signals means nothing is ready', () => {
    expect(
      readySignal(
        { slack: { posted: true } },
        resolveReadyConfig({ signals: [] }, [])
      )
    ).toBeNull();
  });
});

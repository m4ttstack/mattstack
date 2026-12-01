import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_READY,
  resolveReadyConfig,
  type ReadyConfig,
} from '../../../ready.ts';
import { ALL_TURN } from '../../../turn.ts';
import { showTip } from '../ShowChips.tsx';

const cfg = (signals: ReadyConfig['signals']): ReadyConfig => ({
  signals,
  labels: [],
  actions: [],
});

const ruled = (rule: unknown): ReadyConfig => resolveReadyConfig({ rule }, []);

describe('the Ready chip tip', () => {
  test('names an and over an or in words', () => {
    expect(
      showTip(
        'ready',
        ALL_TURN,
        'gitlab',
        ruled({ and: ['notDraft', { or: ['label', 'slackPost'] }] }),
        'team'
      )
    ).toBe('Ready for review: out of draft, and labelled or posted in #team.');
  });
  test('names an or over an and in words', () => {
    expect(
      showTip(
        'ready',
        ALL_TURN,
        'gitlab',
        ruled({ or: [{ and: ['notDraft', 'reviewers'] }, 'label'] }),
        null
      )
    ).toBe(
      'Ready for review: out of draft and reviewers assigned, or labelled.'
    );
  });
  test('brackets a third level', () => {
    expect(
      showTip(
        'ready',
        ALL_TURN,
        'gitlab',
        ruled({
          and: [
            'notDraft',
            { or: ['label', { and: ['reviewers', 'slackPost'] }] },
          ],
        }),
        'team'
      )
    ).toBe(
      'Ready for review: out of draft, and labelled or (reviewers assigned and posted in #team).'
    );
  });
  test('a bare signal rule names that signal', () => {
    expect(showTip('ready', ALL_TURN, 'gitlab', ruled('notDraft'), null)).toBe(
      'Ready for review: out of draft.'
    );
  });
  test('a rule of only a Slack post keeps the Posted wording', () => {
    expect(showTip('ready', ALL_TURN, 'gitlab', ruled('slackPost'), null)).toBe(
      'Posted to the team Slack channel.'
    );
  });
  test('the default config keeps the Posted wording', () => {
    expect(
      showTip('ready', ALL_TURN, 'gitlab', DEFAULT_READY, 'team-mrs')
    ).toBe('Posted to the team Slack channel.');
  });
  test('names each signal, in order, joined with or', () => {
    expect(
      showTip(
        'ready',
        ALL_TURN,
        'gitlab',
        cfg(['label', 'slackPost']),
        'team-mrs'
      )
    ).toBe('Ready for review: labelled or posted in #team-mrs.');
  });
  test('without a channel the Slack signal names the team channel', () => {
    expect(
      showTip(
        'ready',
        ALL_TURN,
        'gitlab',
        cfg(['reviewers', 'slackPost']),
        null
      )
    ).toBe(
      'Ready for review: reviewers assigned or posted in the team channel.'
    );
  });
  test('names the notDraft signal', () => {
    expect(showTip('ready', ALL_TURN, 'gitlab', cfg(['notDraft']), null)).toBe(
      'Ready for review: out of draft.'
    );
  });
  test('no signals says nothing counts yet', () => {
    expect(showTip('ready', ALL_TURN, 'gitlab', cfg([]), null)).toBe(
      'Nothing counts as ready yet. Configure this behavior in settings.'
    );
  });
  test('Not ready keeps the Slack wording on the default config', () => {
    expect(showTip('notPosted', ALL_TURN, 'gitlab', DEFAULT_READY, null)).toBe(
      'Not posted to the team Slack channel.'
    );
  });
  test('Not ready under another config says not ready', () => {
    expect(showTip('notPosted', ALL_TURN, 'gitlab', cfg(['label']), null)).toBe(
      'Not ready for review yet.'
    );
  });
});

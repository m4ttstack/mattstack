import { describe, expect, test } from 'bun:test';

import {
  runReadyActions,
  UnknownReadyAction,
  type ReadyPorts,
  type StepOutcome,
} from '../ready-actions.ts';

type PortName =
  | 'clearDraft'
  | 'addLabels'
  | 'postTeam'
  | 'addReviewers'
  | 'requestTeam'
  | 'notifyPeers';

function fakePorts(
  answers: Partial<Record<PortName, StepOutcome | Error>> = {}
) {
  const calls: string[] = [];
  const answer = async (name: PortName): Promise<StepOutcome> => {
    const a = answers[name];
    if (a instanceof Error) throw a;
    return a ?? { ok: true };
  };
  const ports: ReadyPorts = {
    clearDraft: () => {
      calls.push('clearDraft');
      return answer('clearDraft');
    },
    addLabels: names => {
      calls.push(`addLabels:${names.join(',')}`);
      return answer('addLabels');
    },
    postTeam: () => {
      calls.push('postTeam');
      return answer('postTeam');
    },
    addReviewers: usernames => {
      calls.push(`addReviewers:${usernames.join(',')}`);
      return answer('addReviewers');
    },
    requestTeam: slug => {
      calls.push(`requestTeam:${slug}`);
      return answer('requestTeam');
    },
    notifyPeers: () => {
      calls.push('notifyPeers');
      return answer('notifyPeers');
    },
  };
  return { ports, calls };
}

describe('runReadyActions', () => {
  test('all clears draft first and never twice', async () => {
    const p = fakePorts();
    const steps = await runReadyActions({
      actions: [{ kind: 'slack' }, { kind: 'clearDraft' }],
      which: 'all',
      isDraft: true,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['clearDraft', 'postTeam']);
    expect(steps.map(s => [s.kind, s.status])).toEqual([
      ['clearDraft', 'done'],
      ['slack', 'done'],
    ]);
  });

  test('a failed clear draft stops the rest', async () => {
    const p = fakePorts({ clearDraft: { ok: false, error: 'forge said no' } });
    const steps = await runReadyActions({
      actions: [{ kind: 'label', names: ['r'] }],
      which: 'all',
      isDraft: true,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['clearDraft']);
    expect(steps[0]).toEqual({
      kind: 'clearDraft',
      status: 'failed',
      note: 'forge said no',
    });
    expect(steps[1]).toEqual({
      kind: 'label',
      status: 'skipped',
      note: 'draft not cleared',
    });
  });

  test('a clear draft that throws also stops the rest', async () => {
    const p = fakePorts({ clearDraft: new Error('socket closed') });
    const steps = await runReadyActions({
      actions: [{ kind: 'slack' }],
      which: 'all',
      isDraft: true,
      ports: p.ports,
    });
    expect(steps).toEqual([
      { kind: 'clearDraft', status: 'failed', note: 'socket closed' },
      { kind: 'slack', status: 'skipped', note: 'draft not cleared' },
    ]);
  });

  test('a non-draft skips clear draft and runs the rest', async () => {
    const p = fakePorts();
    const steps = await runReadyActions({
      actions: [{ kind: 'slack' }],
      which: 'all',
      isDraft: false,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['postTeam']);
    expect(steps[0]).toEqual({
      kind: 'clearDraft',
      status: 'skipped',
      note: 'not a draft',
    });
  });

  test('one action leaves draft alone', async () => {
    const p = fakePorts();
    await runReadyActions({
      actions: [{ kind: 'label', names: ['r'] }],
      which: 'label',
      isDraft: true,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['addLabels:r']);
  });

  test('clear draft alone is always available', async () => {
    const p = fakePorts();
    const steps = await runReadyActions({
      actions: [],
      which: 'clearDraft',
      isDraft: true,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['clearDraft']);
    expect(steps).toEqual([{ kind: 'clearDraft', status: 'done' }]);
  });

  test('two label entries run as two steps', async () => {
    const p = fakePorts();
    await runReadyActions({
      actions: [
        { kind: 'label', names: ['a'] },
        { kind: 'label', names: ['b', 'c'] },
      ],
      which: 'label',
      isDraft: false,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['addLabels:a', 'addLabels:b,c']);
  });

  test('later actions run after one fails', async () => {
    const p = fakePorts({ addLabels: new Error('boom') });
    const steps = await runReadyActions({
      actions: [{ kind: 'label', names: ['r'] }, { kind: 'slack' }],
      which: 'all',
      isDraft: false,
      ports: p.ports,
    });
    expect(steps.map(s => s.status)).toEqual(['skipped', 'failed', 'done']);
    expect(steps[1]!.note).toBe('boom');
  });

  test('a port note rides on a done step', async () => {
    const p = fakePorts({ postTeam: { ok: true, note: 'already in slack' } });
    const steps = await runReadyActions({
      actions: [{ kind: 'slack' }],
      which: 'slack',
      isDraft: false,
      ports: p.ports,
    });
    expect(steps).toEqual([
      { kind: 'slack', status: 'done', note: 'already in slack' },
    ]);
  });

  test('unconfigured action is refused', async () => {
    await expect(
      runReadyActions({
        actions: [],
        which: 'slack',
        isDraft: false,
        ports: fakePorts().ports,
      })
    ).rejects.toBeInstanceOf(UnknownReadyAction);
  });

  test('reviewers and githubTeam run with their usernames and slug', async () => {
    const p = fakePorts();
    const steps = await runReadyActions({
      actions: [
        { kind: 'reviewers', usernames: ['ana', 'bo'] },
        { kind: 'githubTeam', slug: 'core' },
      ],
      which: 'all',
      isDraft: false,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['addReviewers:ana,bo', 'requestTeam:core']);
    expect(steps.slice(1)).toEqual([
      { kind: 'reviewers', status: 'done' },
      { kind: 'githubTeam', status: 'done' },
    ]);
  });

  test("a refused team request is a failed step carrying the forge's reason", async () => {
    const p = fakePorts({
      requestTeam: { ok: false, error: 'works only on GitHub' },
    });
    const steps = await runReadyActions({
      actions: [{ kind: 'githubTeam', slug: 'core' }],
      which: 'githubTeam',
      isDraft: false,
      ports: p.ports,
    });
    expect(steps).toEqual([
      { kind: 'githubTeam', status: 'failed', note: 'works only on GitHub' },
    ]);
  });

  test('all runs reviewers, githubTeam and notifyPeers together in order', async () => {
    const p = fakePorts({
      requestTeam: { ok: false, error: 'works only on GitHub' },
      notifyPeers: { ok: true, note: 'notified 1 teammate' },
    });
    const steps = await runReadyActions({
      actions: [
        { kind: 'reviewers', usernames: ['ana'] },
        { kind: 'githubTeam', slug: 'core' },
        { kind: 'notifyPeers' },
      ],
      which: 'all',
      isDraft: true,
      ports: p.ports,
    });
    expect(p.calls).toEqual([
      'clearDraft',
      'addReviewers:ana',
      'requestTeam:core',
      'notifyPeers',
    ]);
    expect(steps).toEqual([
      { kind: 'clearDraft', status: 'done' },
      { kind: 'reviewers', status: 'done' },
      { kind: 'githubTeam', status: 'failed', note: 'works only on GitHub' },
      { kind: 'notifyPeers', status: 'done', note: 'notified 1 teammate' },
    ]);
  });

  test('notifyPeers alone runs the port and keeps its note', async () => {
    const p = fakePorts({
      notifyPeers: { ok: true, note: 'notified 2 teammates' },
    });
    const steps = await runReadyActions({
      actions: [{ kind: 'notifyPeers' }],
      which: 'notifyPeers',
      isDraft: true,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['notifyPeers']);
    expect(steps).toEqual([
      { kind: 'notifyPeers', status: 'done', note: 'notified 2 teammates' },
    ]);
  });

  test('all runs notifyPeers after clearDraft', async () => {
    const p = fakePorts();
    await runReadyActions({
      actions: [{ kind: 'notifyPeers' }],
      which: 'all',
      isDraft: true,
      ports: p.ports,
    });
    expect(p.calls).toEqual(['clearDraft', 'notifyPeers']);
  });

  test('a notifyPeers that throws is a failed step', async () => {
    const p = fakePorts({ notifyPeers: new Error('disk full') });
    const steps = await runReadyActions({
      actions: [{ kind: 'notifyPeers' }],
      which: 'notifyPeers',
      isDraft: false,
      ports: p.ports,
    });
    expect(steps).toEqual([
      { kind: 'notifyPeers', status: 'failed', note: 'disk full' },
    ]);
  });
});

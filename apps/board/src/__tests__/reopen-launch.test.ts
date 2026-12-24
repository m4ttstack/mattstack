import { describe, expect, test } from 'bun:test';

import type { AgentLaunchResult } from '../agent-launch.ts';
import {
  launchReopen,
  type ReopenCtx,
  type ReopenIo,
  type ReopenStatePatch,
} from '../reopen-launch.ts';

const MR_URL = 'https://gitlab.com/acme/webapp/-/merge_requests/4821';

function baseCtx(overrides: Partial<ReopenCtx> = {}): ReopenCtx {
  return {
    mrUrl: MR_URL,
    iid: 4821,
    cwd: '/tmp/reviews',
    repo: 'gh-acme-webapp',
    workspaceLabel: 'reviews',
    workspaceKind: 'review',
    statePath: '/tmp/state/review-4821.json',
    prompt: 'welcome back',
    author: 'alice',
    tabLabel: '!4821 alice ↺',
    claudeCommand: undefined,
    boardTabId: 'tab-a',
    pack: undefined,
    ...overrides,
  };
}

function paneResult(
  overrides: Partial<AgentLaunchResult> = {}
): AgentLaunchResult {
  return {
    agentId: 'agent-2',
    sessionId: 'sess-2',
    paneId: 'pane-3',
    tabId: 'tab-9',
    workspaceId: 'ws-1',
    focusedExisting: false,
    ...overrides,
  };
}

function makeIo(overrides: Partial<ReopenIo> = {}) {
  const writes: Array<{ path: string; patch: ReopenStatePatch; now?: number }> =
    [];
  const errors: string[] = [];
  const legacyCalls: Array<Record<string, unknown>> = [];
  const focused: Array<{ paneId?: string; tabId: string }> = [];
  const io: ReopenIo = {
    focus: async pane => {
      focused.push(pane);
    },
    resumeAgentPane: async () => paneResult(),
    launchLegacyResume: async opts => {
      legacyCalls.push(opts as unknown as Record<string, unknown>);
      return { tabId: 'tab-9', workspaceId: 'ws-1' };
    },
    writeState: (path, patch, now) => {
      writes.push({ path, patch, now });
    },
    logError: message => {
      errors.push(message);
    },
    ...overrides,
  };
  return { io, writes, errors, legacyCalls, focused };
}

describe('launchReopen', () => {
  test('an agentId on file resumes through the agent daemon and stamps reopenedAt with the write clock', async () => {
    const { io, writes } = makeIo();
    const result = await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx(),
      io
    );
    expect(result).toEqual({ kind: 'resumed' });
    expect(writes).toHaveLength(1);
    const write = writes[0]!;
    expect(write.path).toBe('/tmp/state/review-4821.json');
    expect(write.patch.status).toBe('done');
    expect(write.patch.tabId).toBe('tab-9');
    expect(write.patch.workspaceId).toBe('ws-1');
    expect(write.patch.agentId).toBe('agent-2');
    expect(write.patch.paneId).toBe('pane-3');
    expect(write.patch.reopenedAt).toBeDefined();
    expect(write.now).toBe(write.patch.reopenedAt!);
  });

  test('the write preserves the existing status rather than forcing done', async () => {
    const { io, writes } = makeIo();
    await launchReopen({ status: 'error', agentId: 'agent-1' }, baseCtx(), io);
    expect(writes[0]!.patch.status).toBe('error');
  });

  test('a focused existing pane writes nothing', async () => {
    const { io, writes } = makeIo({
      resumeAgentPane: async () => paneResult({ focusedExisting: true }),
    });
    const result = await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx(),
      io
    );
    expect(result).toEqual({ kind: 'resumed', focusedExisting: true });
    expect(writes).toEqual([]);
  });

  test('a bare sessionId resumes the legacy way and stamps reopenedAt with the write clock', async () => {
    const { io, writes, legacyCalls } = makeIo();
    const result = await launchReopen(
      { status: 'done', sessionId: 'sess-1' },
      baseCtx({ workspaceKind: 'respond', claudeCommand: 'claude-next' }),
      io
    );
    expect(result).toEqual({ kind: 'resumed' });
    expect(legacyCalls).toHaveLength(1);
    expect(legacyCalls[0]).toMatchObject({
      mrUrl: MR_URL,
      sessionId: 'sess-1',
      workspaceKind: 'respond',
      prompt: 'welcome back',
      claudeCommand: 'claude-next',
    });
    const write = writes[0]!;
    expect(write.patch.status).toBe('done');
    expect(write.patch.tabId).toBe('tab-9');
    expect(write.patch.workspaceId).toBe('ws-1');
    expect(write.patch.reopenedAt).toBeDefined();
    expect(write.now).toBe(write.patch.reopenedAt!);
  });

  test('a known pack rides both resume arms; no pack sends the clear signal', async () => {
    const agentCalls: Array<Record<string, unknown>> = [];
    const { io, legacyCalls } = makeIo({
      resumeAgentPane: async opts => {
        agentCalls.push(opts as unknown as Record<string, unknown>);
        return paneResult();
      },
    });
    await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx({ pack: 'widgets' }),
      io
    );
    await launchReopen({ status: 'done', agentId: 'agent-1' }, baseCtx(), io);
    await launchReopen(
      { status: 'done', sessionId: 'sess-1' },
      baseCtx({ pack: 'widgets' }),
      io
    );
    expect(agentCalls[0]?.env).toEqual({ MATTSTACK_PACK: 'widgets' });
    expect(agentCalls[1]?.env).toEqual({ MATTSTACK_PACK: '' });
    expect(legacyCalls[0]).toMatchObject({ pack: 'widgets' });
  });

  test('the agent arm records the board tab and pack presence it launched under', async () => {
    const agentCalls: Array<Record<string, unknown>> = [];
    const { io, writes } = makeIo({
      resumeAgentPane: async opts => {
        agentCalls.push(opts as unknown as Record<string, unknown>);
        return paneResult();
      },
    });
    await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx({ boardTabId: 'tab-a', pack: 'widgets' }),
      io
    );
    await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx({ boardTabId: 'tab-b', pack: undefined }),
      io
    );
    expect(writes[0]!.patch).toMatchObject({
      boardTabId: 'tab-a',
      noPack: false,
    });
    expect(writes[1]!.patch).toMatchObject({
      boardTabId: 'tab-b',
      noPack: true,
    });
    expect(agentCalls[1]?.env).toEqual({ MATTSTACK_PACK: '' });
  });

  test('the legacy arm records the board tab and pack presence it launched under', async () => {
    const { io, writes } = makeIo();
    await launchReopen(
      { status: 'done', sessionId: 'sess-1' },
      baseCtx({ boardTabId: 'tab-a', pack: 'widgets' }),
      io
    );
    await launchReopen(
      { status: 'done', sessionId: 'sess-1' },
      baseCtx({ boardTabId: 'tab-b', pack: undefined }),
      io
    );
    expect(writes[0]!.patch).toMatchObject({
      boardTabId: 'tab-a',
      noPack: false,
    });
    expect(writes[1]!.patch).toMatchObject({
      boardTabId: 'tab-b',
      noPack: true,
    });
  });

  test('neither agentId nor sessionId is no-session, with no launch and no write', async () => {
    const { io, writes, legacyCalls } = makeIo();
    const result = await launchReopen({ status: 'done' }, baseCtx(), io);
    expect(result).toEqual({ kind: 'no-session' });
    expect(writes).toEqual([]);
    expect(legacyCalls).toEqual([]);
  });

  test('a failing agent resume logs and leaves state untouched', async () => {
    const { io, writes, errors } = makeIo({
      resumeAgentPane: async () => {
        throw new Error('daemon down');
      },
    });
    const result = await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx(),
      io
    );
    expect(result).toEqual({ kind: 'error', message: 'daemon down' });
    expect(errors).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  test('a failing legacy resume logs and leaves state untouched', async () => {
    const { io, writes, errors } = makeIo({
      launchLegacyResume: async () => {
        throw new Error('herdr gone');
      },
    });
    const result = await launchReopen(
      { status: 'done', sessionId: 'sess-1' },
      baseCtx(),
      io
    );
    expect(result).toEqual({ kind: 'error', message: 'herdr gone' });
    expect(errors).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  test('an agentId wins over a sessionId when both are on file', async () => {
    const { io, legacyCalls, writes } = makeIo();
    await launchReopen(
      { status: 'done', agentId: 'agent-1', sessionId: 'sess-1' },
      baseCtx(),
      io
    );
    expect(legacyCalls).toEqual([]);
    expect(writes).toHaveLength(1);
  });

  test('a resume focuses the tab it opened, on either arm', async () => {
    const daemon = makeIo();
    await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx(),
      daemon.io
    );
    expect(daemon.focused).toEqual([{ paneId: 'pane-3', tabId: 'tab-9' }]);

    const legacy = makeIo();
    await launchReopen(
      { status: 'done', sessionId: 'sess-1' },
      baseCtx(),
      legacy.io
    );
    expect(legacy.focused).toEqual([{ tabId: 'tab-9' }]);
  });

  test('a tab the daemon already focused is not focused twice', async () => {
    const { io, focused } = makeIo({
      resumeAgentPane: async () => paneResult({ focusedExisting: true }),
    });
    await launchReopen({ status: 'done', agentId: 'agent-1' }, baseCtx(), io);
    expect(focused).toEqual([]);
  });

  test('a lane pane on file is focused before the resume dispatches, then the resumed pane', async () => {
    const order: string[] = [];
    const { io, focused } = makeIo({
      focus: async pane => {
        order.push(`focus ${pane.paneId ?? pane.tabId}`);
        focused.push(pane);
      },
      resumeAgentPane: async () => {
        order.push('resume');
        return paneResult();
      },
    });
    await launchReopen(
      { status: 'done', agentId: 'agent-1', paneId: 'pane-1', tabId: 'tab-1' },
      baseCtx(),
      io
    );
    expect(order).toEqual(['focus pane-1', 'resume', 'focus pane-3']);
    expect(focused[0]).toEqual({ paneId: 'pane-1', tabId: 'tab-1' });
  });

  test('a lane with no session on file focuses nothing', async () => {
    const { io, focused } = makeIo();
    await launchReopen(
      { status: 'done', paneId: 'pane-1', tabId: 'tab-1' },
      baseCtx(),
      io
    );
    expect(focused).toEqual([]);
  });

  test('a focus that fails only logs; the resume still counts', async () => {
    const { io, errors } = makeIo({
      focus: async () => {
        throw new Error('herdr gone');
      },
    });
    const result = await launchReopen(
      { status: 'done', agentId: 'agent-1' },
      baseCtx(),
      io
    );
    expect(result).toEqual({ kind: 'resumed' });
    expect(errors.some(e => e.includes('herdr gone'))).toBe(true);
  });
});

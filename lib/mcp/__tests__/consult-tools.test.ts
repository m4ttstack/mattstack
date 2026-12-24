import { expect, test } from 'bun:test';

import { consultTools } from '../consult-tools.ts';

test('no tool accepts a supplied identity, session or launch instructions', async () => {
  const calls: unknown[] = [];
  const tools = consultTools(async (name, payload) => {
    calls.push({ name, payload });
    return { ok: true, data: {} };
  });
  const env = { CLAUDE_CODE_SESSION_ID: 'r' } as NodeJS.ProcessEnv;
  for (const t of tools) {
    const input = {
      consultationId: 'id',
      ...(t.name === 'consult_reply' ? { reply: { agreeAll: true } } : {}),
    };
    for (const k of ['handle', 'sessionId', 'prompt', 'caller'])
      expect((await t.handler({ ...input, [k]: 'injected' }, env)).ok).toBe(false);
    expect((await t.handler(input, env)).ok).toBe(true);
  }
  expect(calls).toHaveLength(3);
  expect(calls[0]).toMatchObject({ payload: { caller: { sessionId: 'r' } } });
});

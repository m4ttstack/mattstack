import {
  paneSelf,
  rtCommand,
  type Caller,
  type Commands,
  type MrKey,
} from '../../packages/rt-client/src/index.ts';
import { selfPaneRef } from '../self-pane.ts';
import { selfUsername } from './mr-composite-tools.ts';
import { resolveMrTarget } from './mr-target.ts';
import { currentSessionEnv, err, fromResponse, type McpToolDef } from './shared.ts';

export async function callerOf(env: NodeJS.ProcessEnv): Promise<Caller | null> {
  try {
    const current = currentSessionEnv(env);
    const sessionId = current.CLAUDE_CODE_SESSION_ID;
    if (!sessionId) return null;
    const paneId = selfPaneRef(current);
    if (!paneId) return { sessionId };
    const res = await paneSelf({ sessionId }, { timeoutMs: 2000 });
    return res.ok && res.data?.paneId ? { sessionId, pane: res.data.paneId } : null;
  } catch {
    return null;
  }
}

type Data = Commands['mr:create']['data'];
export async function finishCreate(
  key: MrKey,
  caller: Caller | null,
  data: Data,
  claim = (payload: Commands['mr-owner:claim']['payload']) => rtCommand('mr-owner:claim', payload)
): Promise<Data & { ownerWarning?: string }> {
  try {
    if (!caller) throw Error('No caller session');
    const r = await claim({ key, caller, created: true });
    if (!r.ok) throw Error(r.error ?? 'Owner lookup failed');
    return data;
  } catch (e) {
    return { ...data, ownerWarning: 'MR created. Ownership could not be confirmed. ' + String(e) };
  }
}

export const mrClaim: McpToolDef = {
  name: 'mr_claim',
  description:
    'Claim an unowned MR or PR you authored for this signed-in chat agent. Only Board can replace or clear the owner.',
  inputSchema: {
    type: 'object',
    properties: { mrUrl: { type: 'string' } },
    required: ['mrUrl'],
    additionalProperties: false,
  },
  shellForms: { none: 'Local chat ownership has no forge command.' },
  async handler(input, env) {
    if (typeof input.mrUrl !== 'string' || Object.keys(input).length !== 1) return err('Supply only mrUrl');
    const caller = await callerOf(env);
    if (!caller) return err('Missing caller session');
    const target = await resolveMrTarget(input, { github: true });
    if (!target.ok) return err(target.error);
    const { identity: repo, iid } = target;
    const [self, mr] = await Promise.all([
      selfUsername({ command: rtCommand }, repo),
      rtCommand<Commands['mr:get']['data']>('mr:get', { repoName: repo, iid }),
    ]);
    if (!self.ok) return err(self.error);
    if (!mr.ok || !mr.data) return err(mr.error ?? 'MR unavailable');
    if (mr.data.mr.author.username !== self.username) return err('You can only claim your own MR');
    return fromResponse(await rtCommand('mr-owner:claim', { key: { repo, iid }, caller }));
  },
};

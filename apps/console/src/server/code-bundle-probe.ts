// Built like build:bundle builds the server and run from a folder with no
// node_modules (codeBundle.test.ts): prints `ok` only when the code check
// route type-checks from the bundle alone, TypeScript included.
import { codeSettingsRoutes, type CodeBoard } from './codeSettings';

const TYPES =
  'interface CodeMR { title: string }\ninterface CodeCtx { me: string | null }\ntype ReadyConfig = { ready: string | null; actions: { kind: string }[] };\n';
const board: CodeBoard = {
  types: async () => ({ types: TYPES, defaults: {} }),
  preview: async () => null,
};
const app = codeSettingsRoutes({
  board,
  pushOrg: async () => {
    throw new Error('the probe never saves');
  },
});

async function check(ts: string): Promise<unknown[]> {
  const res = await app.request(
    new Request('http://localhost/api/settings/code/board.code.ready/check', {
      method: 'POST',
      headers: { host: 'localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ ts }),
    })
  );
  if (res.status !== 200) throw new Error(`check answered ${res.status}`);
  return ((await res.json()) as { diagnostics: unknown[] }).diagnostics;
}

const good =
  'export default function (mr: CodeMR, ctx: CodeCtx): ReadyConfig {\n  return { ready: mr.title, actions: [] };\n}\n';
const clean = await check(good);
const typo = await check(good.replace('mr.title', 'mr.titel'));
if (clean.length !== 0 || typo.length === 0) {
  console.error(
    `console code bundle probe: clean ${JSON.stringify(clean)}, typo ${JSON.stringify(typo)}`
  );
  process.exit(1);
}
console.log('ok');

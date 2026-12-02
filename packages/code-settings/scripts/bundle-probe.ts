// Built into a bundle by bundle.test.ts and run from a folder with no
// node_modules: prints `ok` only when the sandbox and the checker work from
// the bundle alone (the embedded wasm, the generated lib texts).
import { checkCode, compileCode } from '@mattstack/code-settings/check';
import { loadSandbox } from '@mattstack/code-settings/sandbox';

const TYPES = 'interface Probe { n: number }\n';
const SIGNATURE = { params: ['Probe'], returns: 'number' };
const SOURCE =
  'export default function (mr: Probe): number {\n  return mr.n * 2;\n}\n';

function fail(why: string): never {
  console.error(`bundle probe: ${why}`);
  process.exit(1);
}

const compiled = compileCode(SOURCE);
if (!compiled.ok) fail(`compile: ${JSON.stringify(compiled.diagnostics)}`);
const clean = checkCode(SOURCE, TYPES, SIGNATURE);
if (clean.length > 0) fail(`check: ${JSON.stringify(clean)}`);
const typo = checkCode(SOURCE.replace('mr.n', 'mr.m'), TYPES, SIGNATURE);
if (typo.length === 0) fail('check missed a type error');
const sandbox = await loadSandbox();
const ran = sandbox.runBatch(compiled.js, [{ n: 2 }, { n: 5 }], {});
if (!ran.ok) fail(`run: ${ran.error}`);
if (JSON.stringify(ran.values) !== '[4,10]')
  fail(`run returned ${JSON.stringify(ran.values)}`);
console.log('ok');

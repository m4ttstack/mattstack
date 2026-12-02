// Builds dist/ for the entries that exist, so the package builds at every
// step of the plan that adds them (sandbox, then check, then convert).
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const entries = ['sandbox', 'check', 'convert']
  .map(name => join(root, 'src', `${name}.ts`))
  .filter(path => existsSync(path));

rmSync(join(root, 'dist'), { recursive: true, force: true });
if (entries.length > 0) {
  const result = await Bun.build({
    entrypoints: entries,
    outdir: join(root, 'dist'),
    target: 'node',
    format: 'esm',
    packages: 'external',
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  const tsc = Bun.spawnSync(['bunx', 'tsc', '-p', 'tsconfig.json'], {
    cwd: root,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (tsc.exitCode !== 0) process.exit(tsc.exitCode ?? 1);
}

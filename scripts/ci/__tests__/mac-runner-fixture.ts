import { afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../../../lib/subprocess.ts";

export const ROOT = join(import.meta.dir, "..", "..", "..");
const LIB = join(ROOT, "scripts/ci/mac-runner/lib.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "mac-runner-"));
  dirs.push(d);
  return d;
}

export function app(apps: string, name: string, id: string): string {
  const contents = join(apps, `${name}.app`, "Contents");
  mkdirSync(join(contents, "Helpers"), { recursive: true });
  writeFileSync(
    join(contents, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`,
  );
  const bun = join(contents, "Helpers", "bun");
  writeFileSync(bun, "#!/bin/sh\n");
  chmodSync(bun, 0o755);
  return bun;
}

/** Sources lib.sh with only the system tools on PATH, so no bun is found there. */
export function run(script: string, env: Record<string, string>) {
  const r = Bun.spawnSync(["/bin/bash", "-c", `source "${LIB}" && ${script}`], {
    env: { ...childEnv(), PATH: "/usr/bin:/bin", ...env },
  });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() };
}


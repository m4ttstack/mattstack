/**
 * Plan 1's published shapes (sshsig.ts and types.ts), held here until the
 * signed-data-1 branch merges. Then every import moves to plan 1's own
 * modules and this file is deleted.
 */

import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { childEnv } from "../../subprocess.ts";

export type Tri = "yes" | "no" | "unknown";

export type Access = Tri | "unreadable";

export type Signer = { username: string; publicKey: string; fingerprint: string; sign(bytes: Uint8Array): Promise<string> };

export const SIG_NAMESPACE = "mattstack-manifest";

async function run(argv: string[], input?: string): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn(argv, { env: childEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined) proc.stdin.write(input);
  proc.stdin.end();
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
}

export async function fingerprintOf(publicKey: string): Promise<string> {
  const r = await run(["ssh-keygen", "-lf", "-"], `${publicKey.trim()}\n`);
  const fp = /SHA256:\S+/.exec(r.stdout)?.[0];
  if (r.code !== 0 || !fp) throw new Error("ssh-keygen -lf: could not fingerprint the public key");
  return fp;
}

export async function verifySig(bytes: Uint8Array, sig: string, username: string, publicKey: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "mattstack-verify-"));
  try {
    writeFileSync(join(dir, "allowed"), `${username} ${publicKey.trim()}\n`);
    writeFileSync(join(dir, "sig"), sig);
    const r = await run(["ssh-keygen", "-Y", "verify", "-n", SIG_NAMESPACE, "-I", username, "-f", join(dir, "allowed"), "-s", join(dir, "sig")], new TextDecoder().decode(bytes));
    return r.code === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

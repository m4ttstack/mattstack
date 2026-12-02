import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCapture } from "../../subprocess.ts";
import { FORGE_HANDLE_RE } from "./types.ts";

export const SSHSIG_NAMESPACE = "mattstack-manifest";

export type Signer = { username: string; publicKey: string; fingerprint: string; sign(bytes: Uint8Array): Promise<string> };

const PUBLIC_KEY_RE = /^[a-z][a-z0-9@.-]* [A-Za-z0-9+/]+={0,3}$/;

/** runCapture's stdin is a string, so the bytes must be valid UTF-8; manifest bytes are canonical JSON, which always is. */
function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The `<type> <base64>` part of an OpenSSH public key line, without its comment. */
function bareKey(line: string): string {
  return line.trim().split(/\s+/).slice(0, 2).join(" ");
}

export async function fingerprintOf(publicKey: string): Promise<string> {
  const r = await runCapture(["ssh-keygen", "-lf", "-"], { stdin: `${bareKey(publicKey)}\n` });
  const fp = r.exitCode === 0 ? r.stdout.split(/\s+/).find((f) => f.startsWith("SHA256:")) : undefined;
  if (fp === undefined) throw new Error("ssh-keygen could not read that public key");
  return fp;
}

export async function fileSigner(username: string, privateKeyPath: string): Promise<Signer> {
  const publicKey = bareKey(await readFile(`${privateKeyPath}.pub`, "utf8"));
  const fingerprint = await fingerprintOf(publicKey);
  return {
    username,
    publicKey,
    fingerprint,
    async sign(bytes) {
      const text = utf8(bytes);
      if (text === null) throw new Error("only UTF-8 bytes can be signed");
      const r = await runCapture(["ssh-keygen", "-Y", "sign", "-n", SSHSIG_NAMESPACE, "-f", privateKeyPath], { stdin: text, stderr: "pipe" });
      if (r.exitCode !== 0 || !r.stdout.includes("BEGIN SSH SIGNATURE")) throw new Error(`ssh-keygen could not sign: ${r.stderr.trim()}`);
      return r.stdout;
    },
  };
}

export async function verifySig(bytes: Uint8Array, sig: string, username: string, publicKey: string): Promise<boolean> {
  const text = utf8(bytes);
  if (text === null || !FORGE_HANDLE_RE.test(username) || !PUBLIC_KEY_RE.test(publicKey)) return false;
  const dir = await mkdtemp(join(tmpdir(), "rt-sshsig-"));
  try {
    const signers = join(dir, "allowed_signers");
    const sigFile = join(dir, "data.sig");
    await writeFile(signers, `${username} ${publicKey}\n`);
    await writeFile(sigFile, sig);
    const r = await runCapture(["ssh-keygen", "-Y", "verify", "-n", SSHSIG_NAMESPACE, "-I", username, "-f", signers, "-s", sigFile], { stdin: text });
    return r.exitCode === 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

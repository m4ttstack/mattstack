import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCapture, type RunResult } from "../../subprocess.ts";
import { FORGE_HANDLE_RE } from "./types.ts";

export const SSHSIG_NAMESPACE = "mattstack-manifest";

export type Signer = { username: string; publicKey: string; fingerprint: string; sign(bytes: Uint8Array): Promise<string> };

/** The signature check could not run (ssh-keygen missing, killed or timed out, or no temp folder). A walk reads it as unverifiable, never as a bad signature, which would be tamper. */
export class SignatureCheckUnavailable extends Error {}

const PUBLIC_KEY_RE = /^[a-z][a-z0-9@.-]* [A-Za-z0-9+/]+={0,3}$/;

/** runCapture's stdin is a string, so the bytes must be valid UTF-8; manifest bytes are canonical JSON, which always is. */
function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The `<type> <base64>` part of an OpenSSH public key line, without its comment. */
export function bareKey(line: string): string {
  return line.trim().split(/\s+/).slice(0, 2).join(" ");
}

function why(r: RunResult): string {
  return r.timedOut === true ? "timed out" : `exit ${r.exitCode}${r.stderr.trim() !== "" ? `: ${r.stderr.trim()}` : ""}`;
}

/** Throws SignatureCheckUnavailable when ssh-keygen could not run, and a plain Error for a key it rejects (exit 255 naming the key). */
export async function fingerprintOf(publicKey: string): Promise<string> {
  const r = await runCapture(["ssh-keygen", "-lf", "-"], { stdin: `${bareKey(publicKey)}\n`, stderr: "pipe" });
  if (r.exitCode === 255 && KEY_REJECTED.test(`${r.stdout}\n${r.stderr}`)) throw new Error("ssh-keygen could not read that public key");
  if (r.exitCode !== 0) throw new SignatureCheckUnavailable(`ssh-keygen could not fingerprint the key (${why(r)})`);
  const fp = r.stdout.split(/\s+/).find((f) => f.startsWith("SHA256:"));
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
      if (r.exitCode !== 0 || !r.stdout.includes("BEGIN SSH SIGNATURE")) throw new Error(`ssh-keygen could not sign (${why(r)})`);
      return r.stdout;
    },
  };
}

/** What OpenSSH prints when it reached a verdict; checked against this Mac's ssh-keygen (OpenSSH 10.5) in the tests. */
const SIG_REJECTED = /Could not verify signature/;
const KEY_REJECTED = /is not a public key file/;
const INPUT_READ_FAILURE = /couldn'?t (read|open|load)|unable to (open|read|load)|no such file|permission denied/i;

/** True on exit 0, false on a 255 that rejects the signature; anything else, any other 255 included, throws SignatureCheckUnavailable. */
export async function verifySig(bytes: Uint8Array, sig: string, username: string, publicKey: string): Promise<boolean> {
  const text = utf8(bytes);
  if (/[\r\n]/.test(publicKey)) return false;
  const key = bareKey(publicKey);
  if (text === null || !FORGE_HANDLE_RE.test(username) || !PUBLIC_KEY_RE.test(key)) return false;
  let dir: string;
  try {
    dir = await mkdtemp(join(tmpdir(), "rt-sshsig-"));
  } catch (err) {
    throw new SignatureCheckUnavailable(`could not make a temp folder to check the signature (${(err as Error).message})`);
  }
  try {
    const signers = join(dir, "allowed_signers");
    const sigFile = join(dir, "data.sig");
    try {
      await writeFile(signers, `${username} ${key}\n`);
      await writeFile(sigFile, sig);
    } catch (err) {
      throw new SignatureCheckUnavailable(`could not write the signature check's files (${(err as Error).message})`);
    }
    const r = await runCapture(["ssh-keygen", "-Y", "verify", "-n", SSHSIG_NAMESPACE, "-I", username, "-f", signers, "-s", sigFile], { stdin: text, stderr: "pipe" });
    if (r.exitCode === 0) return true;
    // ssh-keygen also exits 255 on a startup failure or when it cannot read its own inputs; only a run that reached the
    // signature and rejected it is a bad signature.
    if (r.exitCode === 255 && SIG_REJECTED.test(r.stdout) && !INPUT_READ_FAILURE.test(r.stderr)) return false;
    throw new SignatureCheckUnavailable(`ssh-keygen could not check the signature (${why(r)})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

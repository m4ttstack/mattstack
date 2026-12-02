/**
 * This Mac's signing key: one SSH ed25519 key, the private half kept only in
 * the keychain (service `mattstack-signing-key`, account `mattstack`).
 *
 * The keychain value is the private key file base64-encoded on one line:
 * `security find-generic-password -w` prints a value holding newlines as
 * hex. The public key is read out of the private key itself (an unencrypted
 * openssh-key-v1 file carries it in the clear), never stored apart from it.
 *
 * The private key touches disk only inside a fresh 0700 `mkdtemp` folder:
 * for the length of one `ssh-keygen` mint and one `ssh-keygen -Y sign`,
 * removed in `finally` either way.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createRealAgeKeySeam, type AgeKeySeam } from "../../home/age-key.ts";
import { fingerprintOf, SSHSIG_NAMESPACE, type Signer } from "./sshsig.ts";

export type SigningKeySeam = AgeKeySeam;

export const createRealSigningKeySeam: () => SigningKeySeam = createRealAgeKeySeam;

const ACCOUNT = "mattstack";
const SERVICE = "mattstack-signing-key";
const ITEM_NOT_FOUND = 44;
const NOT_FOUND_MARKER = "could not be found";

export type SigningKeyRead = { privateKey: string; publicKey: string } | { absent: true };

const DIR_PREFIX = "mattstack-signing-";
/** Far longer than any mint or sign, so a folder this old belongs to a run that was killed before its `finally`. */
const STALE_MS = 10 * 60_000;

/** Best effort: removes the folders (and any key in them) that killed runs left behind. */
function sweepStale(): void {
  try {
    const now = Date.now();
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith(DIR_PREFIX)) continue;
      const dir = join(tmpdir(), name);
      try {
        if (now - statSync(dir).mtimeMs > STALE_MS) rmSync(dir, { recursive: true, force: true });
      } catch {
        // Gone already, or not ours to read: leave it.
      }
    }
  } catch {
    // An unreadable temp folder only means nothing is swept.
  }
}

function freshDir(): string {
  sweepStale();
  return mkdtempSync(join(tmpdir(), DIR_PREFIX));
}

/** The keychain holds an item rt cannot read as a signing key: only a reset replaces it. */
export class SigningKeyUnreadableError extends Error {
  constructor(why: string) {
    super(`the keychain's signing key ${why}: run rt team keys reset to make a new one`);
    this.name = "SigningKeyUnreadableError";
  }
}

/** ssh-keygen could not make a new key: the cause is the tool, not the keychain. */
export class SigningKeyMintError extends Error {
  constructor(stderr: string) {
    super(`ssh-keygen could not make a signing key\n${stderr}`);
    this.name = "SigningKeyMintError";
  }
}

/** Length-prefixed fields read from `buf`, every length checked against what is left. */
function fieldReader(buf: Buffer, start: number) {
  let at = start;
  return {
    u32(): number {
      if (at + 4 > buf.length) throw new SigningKeyUnreadableError("is truncated");
      const n = buf.readUInt32BE(at);
      at += 4;
      return n;
    },
    field(): Buffer {
      const len = this.u32();
      if (at + len > buf.length) throw new SigningKeyUnreadableError("is truncated");
      const value = buf.subarray(at, at + len);
      at += len;
      return value;
    },
  };
}

/** The `<type> <base64>` public key inside an unencrypted openssh-key-v1 private key. */
export function publicKeyOf(privateKey: string): string {
  const body = privateKey
    .replace(/-----BEGIN OPENSSH PRIVATE KEY-----/, "")
    .replace(/-----END OPENSSH PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const buf = Buffer.from(body, "base64");
  const magic = "openssh-key-v1\0";
  if (buf.subarray(0, magic.length).toString("latin1") !== magic) throw new SigningKeyUnreadableError("is not an OpenSSH private key");
  const key = fieldReader(buf, magic.length);
  const cipher = key.field().toString("latin1");
  key.field(); // kdf name
  key.field(); // kdf options
  if (cipher !== "none") throw new SigningKeyUnreadableError("is encrypted, and rt only reads an unencrypted key");
  if (key.u32() !== 1) throw new SigningKeyUnreadableError("must hold exactly one key");
  const blob = key.field();
  const type = fieldReader(blob, 0).field().toString("latin1");
  if (type !== "ssh-ed25519") throw new SigningKeyUnreadableError(`is ${type}, not ssh-ed25519`);
  return `${type} ${blob.toString("base64")}`;
}

export async function readSigningKey(seam: SigningKeySeam): Promise<SigningKeyRead> {
  const r = await seam.run(["security", "find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w"], { sensitive: true });
  if (r.code === 0) {
    const stored = r.stdout.trim();
    if (stored === "") throw new SigningKeyUnreadableError("is empty");
    const privateKey = Buffer.from(stored, "base64").toString("utf8");
    return { privateKey, publicKey: publicKeyOf(privateKey) };
  }
  if (r.code === ITEM_NOT_FOUND && r.stderr.toLowerCase().includes(NOT_FOUND_MARKER)) return { absent: true };
  throw new Error(`security find-generic-password: keychain unreachable (exit ${r.code}), so rt will not mint a signing key over one that may exist\n${r.stderr}`);
}

async function mint(seam: SigningKeySeam): Promise<string> {
  const dir = freshDir();
  try {
    const path = join(dir, "key");
    const r = await seam.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "mattstack", "-f", path]);
    if (r.code !== 0) throw new SigningKeyMintError(r.stderr);
    return readFileSync(path, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function store(seam: SigningKeySeam, privateKey: string, update: boolean): Promise<void> {
  const argv = ["security", "add-generic-password", "-a", ACCOUNT, "-s", SERVICE];
  if (update) argv.push("-U");
  argv.push("-w", Buffer.from(privateKey, "utf8").toString("base64"));
  const r = await seam.run(argv, { sensitive: true });
  if (r.code !== 0) throw new Error(`security add-generic-password could not store the signing key in the keychain\n${r.stderr}`);
}

/**
 * Mints only on a provable absent. The first store carries no `-U`, so an
 * item that appeared meanwhile makes the write fail instead of being replaced.
 */
export async function ensureSigningKey(seam: SigningKeySeam): Promise<{ publicKey: string; minted: boolean }> {
  const existing = await readSigningKey(seam);
  if (!("absent" in existing)) return { publicKey: existing.publicKey, minted: false };
  const privateKey = await mint(seam);
  await store(seam, privateKey, false);
  return { publicKey: publicKeyOf(privateKey), minted: true };
}

/** Overwrites an item rt cannot read (reported as no previous key); an unreachable keychain still throws. */
export async function replaceSigningKey(seam: SigningKeySeam): Promise<{ publicKey: string; previous: string | null }> {
  let previous: string | null = null;
  let itemExists = false;
  try {
    const existing = await readSigningKey(seam);
    if (!("absent" in existing)) {
      previous = existing.publicKey;
      itemExists = true;
    }
  } catch (err) {
    if (!(err instanceof SigningKeyUnreadableError)) throw err;
    itemExists = true;
  }
  const privateKey = await mint(seam);
  await store(seam, privateKey, itemExists);
  return { publicKey: publicKeyOf(privateKey), previous };
}

export async function keychainSigner(seam: SigningKeySeam, username: string): Promise<Signer> {
  const existing = await readSigningKey(seam);
  if ("absent" in existing) throw new Error("this Mac has no signing key yet: run rt team keys register");
  const { privateKey, publicKey } = existing;
  return {
    username,
    publicKey,
    fingerprint: await fingerprintOf(publicKey),
    async sign(bytes: Uint8Array): Promise<string> {
      // Plan 1's verifySig reads only UTF-8 (manifests are canonical JSON), so other bytes could never verify.
      try {
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new Error("only UTF-8 bytes can be signed");
      }
      const dir = freshDir();
      try {
        const keyPath = join(dir, "key");
        const dataPath = join(dir, "data");
        writeFileSync(keyPath, privateKey, { mode: 0o600 });
        writeFileSync(dataPath, bytes);
        const r = await seam.run(["ssh-keygen", "-Y", "sign", "-n", SSHSIG_NAMESPACE, "-f", keyPath, dataPath], { sensitive: true });
        if (r.code !== 0) throw new Error(`ssh-keygen -Y sign failed (exit ${r.code})\n${r.stderr}`);
        return readFileSync(`${dataPath}.sig`, "utf8");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

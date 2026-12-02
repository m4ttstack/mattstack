import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { childEnv } from "../../../subprocess.ts";
import { SignatureCheckUnavailable, fileSigner, fingerprintOf, verifySig } from "../sshsig.ts";
import { makeKey } from "./keys.ts";

let tmp: string;
beforeEach(() => { tmp = realpathSync(mkdtempSync(join(tmpdir(), "rt-sshsig-"))); });
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const bytes = (s: string) => new TextEncoder().encode(s);

test("a signature verifies for its signer and bytes", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  expect(sig).toContain("BEGIN SSH SIGNATURE");
  expect(await verifySig(bytes("hello"), sig, "dev1", s.publicKey)).toBe(true);
});

test("a signer with a 40-character GitLab username verifies", async () => {
  const name = `d${"e".repeat(39)}`;
  const s = await fileSigner(name, await makeKey(tmp, "long"));
  expect(await verifySig(bytes("hello"), await s.sign(bytes("hello")), name, s.publicKey)).toBe(true);
});

test("it fails for other bytes or another key; the allowed-signers name does not bind identity", async () => {
  const a = await fileSigner("dev1", await makeKey(tmp, "a"));
  const b = await fileSigner("dev2", await makeKey(tmp, "b"));
  const sig = await a.sign(bytes("hello"));
  expect(await verifySig(bytes("hellp"), sig, "dev1", a.publicKey)).toBe(false);
  expect(await verifySig(bytes("hello"), sig, "dev1", b.publicKey)).toBe(false);
  expect(await verifySig(bytes("hello"), sig, "dev2", a.publicKey)).toBe(true);
});

test("a signature in another namespace does not verify", async () => {
  const key = await makeKey(tmp, "dev1");
  const s = await fileSigner("dev1", key);
  const sig = execFileSync("ssh-keygen", ["-Y", "sign", "-n", "other", "-f", key], { input: "hello", env: childEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
  expect(await verifySig(bytes("hello"), sig, "dev1", s.publicKey)).toBe(false);
});

test("junk signatures, usernames and keys fail closed", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  expect(await verifySig(bytes("hello"), "not a signature", "dev1", s.publicKey)).toBe(false);
  expect(await verifySig(bytes("hello"), sig, "dev1\nevil", s.publicKey)).toBe(false);
  expect(await verifySig(bytes("hello"), sig, "dev1", `${s.publicKey}\nssh-ed25519 AAAA other`)).toBe(false);
});

test("fileSigner reads the public key and its fingerprint", async () => {
  const key = await makeKey(tmp, "dev1");
  const s = await fileSigner("dev1", key);
  expect(s.username).toBe("dev1");
  expect(s.publicKey).toBe(readFileSync(`${key}.pub`, "utf8").trim().split(/\s+/).slice(0, 2).join(" "));
  expect(s.fingerprint).toMatch(/^SHA256:/);
  expect(await fingerprintOf(s.publicKey)).toBe(s.fingerprint);
});

test("fingerprintOf rejects a key ssh-keygen cannot read", async () => {
  await expect(fingerprintOf("ssh-ed25519 notbase64")).rejects.toThrow();
});

async function withPath<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prior = process.env.PATH;
  process.env.PATH = path;
  try {
    return await fn();
  } finally {
    process.env.PATH = prior;
  }
}

test("a check that could not run is never read as a bad signature", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  await expect(withPath("/nonexistent", () => verifySig(bytes("hello"), sig, "dev1", s.publicKey))).rejects.toBeInstanceOf(SignatureCheckUnavailable);
});

test("a signing failure says why, even when ssh-keygen printed nothing", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  await expect(withPath("/nonexistent", () => s.sign(bytes("hello")))).rejects.toThrow(/exit -1/);
});

test("a public key with a trailing comment verifies like the bare key", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  expect(await verifySig(bytes("hello"), sig, "dev1", `${s.publicKey} dev1@laptop`)).toBe(true);
  expect(await verifySig(bytes("hello"), sig, "dev1", `${s.publicKey}\r`)).toBe(false);
});

test("a leading byte-order mark is part of the signed bytes", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes("hello")]);
  const sig = await s.sign(withBom);
  expect(await verifySig(withBom, sig, "dev1", s.publicKey)).toBe(true);
  expect(await verifySig(bytes("hello"), sig, "dev1", s.publicKey)).toBe(false);
});

test("ssh-keygen killed by a signal is a check that could not run, not a bad signature", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  const stub = join(tmp, "stub");
  mkdirSync(stub);
  writeFileSync(join(stub, "ssh-keygen"), "#!/bin/sh\nkill -TERM $$\n");
  chmodSync(join(stub, "ssh-keygen"), 0o755);
  await expect(withPath(stub, () => verifySig(bytes("hello"), sig, "dev1", s.publicKey))).rejects.toBeInstanceOf(SignatureCheckUnavailable);
});

test("an ssh-keygen that cannot read its inputs is a check that could not run, even on exit 255", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  const stub = join(tmp, "stub-io");
  mkdirSync(stub);
  writeFileSync(join(stub, "ssh-keygen"), "#!/bin/sh\necho \"Couldn't read signature file: Permission denied\" >&2\nexit 255\n");
  chmodSync(join(stub, "ssh-keygen"), 0o755);
  await expect(withPath(stub, () => verifySig(bytes("hello"), sig, "dev1", s.publicKey))).rejects.toBeInstanceOf(SignatureCheckUnavailable);
});

test("an ssh-keygen that exits 255 without rejecting anything (a startup failure) is a check that could not run", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  const stub = join(tmp, "stub-fatal");
  mkdirSync(stub);
  writeFileSync(join(stub, "ssh-keygen"), "#!/bin/sh\necho \"No user exists for uid 501\" >&2\nexit 255\n");
  chmodSync(join(stub, "ssh-keygen"), 0o755);
  await expect(withPath(stub, () => verifySig(bytes("hello"), sig, "dev1", s.publicKey))).rejects.toBeInstanceOf(SignatureCheckUnavailable);
  await expect(withPath(stub, () => fingerprintOf(s.publicKey))).rejects.toBeInstanceOf(SignatureCheckUnavailable);
});

test("a temp folder that cannot be made is a check that could not run", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  const prior = process.env.TMPDIR;
  process.env.TMPDIR = join(tmp, "missing", "deeper");
  try {
    await expect(verifySig(bytes("hello"), sig, "dev1", s.publicKey)).rejects.toBeInstanceOf(SignatureCheckUnavailable);
  } finally {
    process.env.TMPDIR = prior;
  }
});

test("fingerprintOf: a key ssh-keygen rejects is an error, an ssh-keygen that cannot run is unavailable", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const rejected = await fingerprintOf("ssh-ed25519 notbase64").catch((e: unknown) => e);
  expect(rejected).toBeInstanceOf(Error);
  expect(rejected).not.toBeInstanceOf(SignatureCheckUnavailable);
  const stub = join(tmp, "stub");
  mkdirSync(stub);
  writeFileSync(join(stub, "ssh-keygen"), "#!/bin/sh\nexit 143\n");
  chmodSync(join(stub, "ssh-keygen"), 0o755);
  await expect(withPath(stub, () => fingerprintOf(s.publicKey))).rejects.toBeInstanceOf(SignatureCheckUnavailable);
  await expect(withPath("/nonexistent", () => fingerprintOf(s.publicKey))).rejects.toBeInstanceOf(SignatureCheckUnavailable);
});

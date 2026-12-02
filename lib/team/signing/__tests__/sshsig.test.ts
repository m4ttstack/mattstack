import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { childEnv } from "../../../subprocess.ts";
import { fileSigner, fingerprintOf, verifySig } from "../sshsig.ts";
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

import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { dirname } from "path";
import { ensureSigningKey, keychainSigner, publicKeyOf, readSigningKey, replaceSigningKey, SigningKeyMintError } from "../keychain-key.ts";
import { verifySig } from "../sshsig.ts";
import { FakeKeychain } from "./fake-keychain.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const keyDirOf = (seam: FakeKeychain, sub: string) => {
  const call = seam.argv.find((c) => c[0] === "ssh-keygen" && c.includes(sub));
  return dirname(call![call!.indexOf("-f") + 1]!);
};

let seam: FakeKeychain;
beforeEach(() => {
  seam = new FakeKeychain();
});

describe("the keychain signing key", () => {
  test("ensure mints once and reuses the stored key", async () => {
    const a = await ensureSigningKey(seam);
    const b = await ensureSigningKey(seam);
    expect(a.minted).toBe(true);
    expect(a.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+$/);
    expect(b).toEqual({ publicKey: a.publicKey, minted: false });
    expect(seam.adds).toBe(1);
  });

  test("the minted key files are removed and the stored value is one line", async () => {
    await ensureSigningKey(seam);
    expect(existsSync(keyDirOf(seam, "-t"))).toBe(false);
    expect(seam.item).not.toContain("\n");
  });

  test("a failed mint is a SigningKeyMintError and stores nothing", async () => {
    const run = seam.run.bind(seam);
    seam.run = async (cmd, opts) => (cmd[0] === "ssh-keygen" && cmd.includes("-t") ? { code: 1, stdout: "", stderr: "broken" } : run(cmd, opts));
    await expect(ensureSigningKey(seam)).rejects.toBeInstanceOf(SigningKeyMintError);
    expect(seam.adds).toBe(0);
  });

  test("an unreachable keychain throws and never mints", async () => {
    seam.failFind(51);
    await expect(ensureSigningKey(seam)).rejects.toThrow(/keychain unreachable/);
    expect(seam.adds).toBe(0);
  });

  test("read reports absent on a Mac with no key", async () => {
    expect(await readSigningKey(seam)).toEqual({ absent: true });
  });

  test("read returns the private key and the public key derived from it", async () => {
    const { publicKey } = await ensureSigningKey(seam);
    const read = await readSigningKey(seam);
    if ("absent" in read) throw new Error("expected a key");
    expect(read.publicKey).toBe(publicKey);
    expect(read.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
  });

  test("replace returns the old public key and stores a new one", async () => {
    const first = await ensureSigningKey(seam);
    const replaced = await replaceSigningKey(seam);
    expect(replaced.previous).toBe(first.publicKey);
    expect(replaced.publicKey).not.toBe(first.publicKey);
    expect((await ensureSigningKey(seam)).publicKey).toBe(replaced.publicKey);
  });

  test("replace on a Mac with no key has no previous", async () => {
    const replaced = await replaceSigningKey(seam);
    expect(replaced.previous).toBeNull();
    expect((await ensureSigningKey(seam)).publicKey).toBe(replaced.publicKey);
  });

  test("replace on an unreachable keychain throws and stores nothing", async () => {
    seam.failFind(51);
    await expect(replaceSigningKey(seam)).rejects.toThrow(/keychain unreachable/);
    expect(seam.adds).toBe(0);
  });

  test("keychainSigner's signature verifies with its public key", async () => {
    await ensureSigningKey(seam);
    const s = await keychainSigner(seam, "dev1");
    expect(s.username).toBe("dev1");
    expect(s.fingerprint).toMatch(/^SHA256:/);
    const b = bytes('{"seq":1}');
    expect(await verifySig(b, await s.sign(b), "dev1", s.publicKey)).toBe(true);
    expect(await verifySig(bytes('{"seq":2}'), await s.sign(b), "dev1", s.publicKey)).toBe(false);
  });

  test("bytes that are not UTF-8 are refused, as plan 1's signer refuses them", async () => {
    await ensureSigningKey(seam);
    const s = await keychainSigner(seam, "dev1");
    await expect(s.sign(new Uint8Array([0xff, 0xfe, 0x00, 0x80]))).rejects.toThrow(/only UTF-8/);
  });

  test("keychainSigner on a Mac with no key names the register command", async () => {
    await expect(keychainSigner(seam, "dev1")).rejects.toThrow(/rt team keys register/);
  });

  test("the temp key file is removed after a sign", async () => {
    await ensureSigningKey(seam);
    const s = await keychainSigner(seam, "dev1");
    await s.sign(bytes("x"));
    expect(existsSync(keyDirOf(seam, "-Y"))).toBe(false);
  });

  test("a sign sweeps signing folders a killed run left behind, and leaves fresh ones", async () => {
    await ensureSigningKey(seam);
    const s = await keychainSigner(seam, "dev1");
    const stale = join(tmpdir(), `mattstack-signing-stale-${process.pid}`);
    const fresh = join(tmpdir(), `mattstack-signing-fresh-${process.pid}`);
    mkdirSync(stale, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(stale, hourAgo, hourAgo);
    try {
      await s.sign(bytes("x"));
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
      rmSync(stale, { recursive: true, force: true });
    }
  });

  test("the temp key file is removed even when signing fails", async () => {
    await ensureSigningKey(seam);
    const s = await keychainSigner(seam, "dev1");
    seam.failSign();
    await expect(s.sign(bytes("x"))).rejects.toThrow(/ssh-keygen -Y sign/);
    expect(existsSync(keyDirOf(seam, "-Y"))).toBe(false);
  });

  test("exit 44 without the not-found words is unreachable, not absent", async () => {
    seam.failFind(44, "security: something else went wrong");
    await expect(ensureSigningKey(seam)).rejects.toThrow(/keychain unreachable/);
    expect(seam.adds).toBe(0);
  });

  test("a garbage item throws on read and is never minted over by ensure", async () => {
    seam.item = Buffer.from("not a key").toString("base64");
    await expect(ensureSigningKey(seam)).rejects.toThrow(/signing key/);
    expect(seam.adds).toBe(0);
  });

  test("replace overwrites an item rt cannot read, with no previous key", async () => {
    seam.item = Buffer.from("not a key").toString("base64");
    const replaced = await replaceSigningKey(seam);
    expect(replaced.previous).toBeNull();
    expect((await ensureSigningKey(seam)).publicKey).toBe(replaced.publicKey);
  });

  test("an unreadable item's error names the reset command", async () => {
    seam.item = Buffer.from("not a key").toString("base64");
    await expect(ensureSigningKey(seam)).rejects.toThrow(/rt team keys reset/);
  });

  test("an empty value read with exit 0 counts as an item rt cannot read, which replace overwrites", async () => {
    seam.item = "";
    await expect(readSigningKey(seam)).rejects.toThrow(/rt team keys reset/);
    const replaced = await replaceSigningKey(seam);
    expect(replaced.previous).toBeNull();
    expect((await ensureSigningKey(seam)).publicKey).toBe(replaced.publicKey);
  });

  test("an item that appears between the read and the write fails the mint instead of being replaced", async () => {
    seam.itemAppearsBeforeAdd();
    await expect(ensureSigningKey(seam)).rejects.toThrow(/could not store/);
    expect(seam.item).toBe("c29tZW9uZSBlbHNl");
  });
});

describe("publicKeyOf", () => {
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const str = (b: Buffer) => Buffer.concat([u32(b.length), b]);
  const pem = (body: Buffer) => `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.toString("base64")}\n-----END OPENSSH PRIVATE KEY-----\n`;
  const head = Buffer.concat([Buffer.from("openssh-key-v1\0", "latin1"), str(Buffer.from("none")), str(Buffer.from("none")), str(Buffer.alloc(0)), u32(1)]);

  test("a public blob too short to hold its type is truncated", () => {
    expect(() => publicKeyOf(pem(Buffer.concat([head, str(Buffer.from([0, 0]))])))).toThrow(/truncated/);
  });

  test("a type length past the blob's end is truncated", () => {
    expect(() => publicKeyOf(pem(Buffer.concat([head, str(Buffer.concat([u32(99), Buffer.from("ssh-ed25519")]))])))).toThrow(/truncated/);
  });

  test("an encrypted key is refused", () => {
    const encrypted = Buffer.concat([Buffer.from("openssh-key-v1\0", "latin1"), str(Buffer.from("aes256-ctr")), str(Buffer.from("bcrypt")), str(Buffer.alloc(0)), u32(1)]);
    expect(() => publicKeyOf(pem(encrypted))).toThrow(/encrypted/);
  });
});

describe("a test run never reaches the real keychain", () => {
  test("the real keychain seam refuses the security binary when a test run calls it, and runs nothing", async () => {
    const { createRealSigningKeySeam } = await import("../keychain-key.ts");
    await expect(createRealSigningKeySeam().run(["security", "find-generic-password", "-a", "mattstack", "-s", "mattstack-signing-key", "-w"])).rejects.toThrow(/test run reached the real keychain/);
  });

  test("the refusal tells a person whose shell sets NODE_ENV=test what to unset", async () => {
    const { createRealSigningKeySeam } = await import("../keychain-key.ts");
    await expect(createRealSigningKeySeam().run(["security", "find-generic-password", "-w"])).rejects.toThrow(/unset NODE_ENV or VITEST to use the keychain/);
  });
});

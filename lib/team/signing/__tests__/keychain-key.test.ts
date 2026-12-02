import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "fs";
import { dirname } from "path";
import { childEnv } from "../../../subprocess.ts";
import type { AgeExecResult } from "../../../home/age-key.ts";
import { ensureSigningKey, keychainSigner, readSigningKey, replaceSigningKey, type SigningKeySeam } from "../keychain-key.ts";
import { verifySig } from "../plan1-interim.ts";

const NOT_FOUND = "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.";

/** Fakes `security` with one in-memory item; every other command runs for real. */
export class FakeKeychain implements SigningKeySeam {
  item: string | null = null;
  adds = 0;
  argv: string[][] = [];
  private findFailure: number | null = null;
  private signFailure = false;

  failFind(code: number): void {
    this.findFailure = code;
  }

  failSign(): void {
    this.signFailure = true;
  }

  async run(cmd: string[], opts?: { input?: string }): Promise<AgeExecResult> {
    this.argv.push(cmd);
    if (cmd[0] === "security") {
      const service = cmd[cmd.indexOf("-s") + 1];
      if (service !== "mattstack-signing-key" || cmd[cmd.indexOf("-a") + 1] !== "mattstack") throw new Error(`wrong keychain item: ${cmd.join(" ")}`);
      if (cmd[1] === "find-generic-password") {
        if (this.findFailure !== null) return { code: this.findFailure, stdout: "", stderr: "security: keychain locked" };
        return this.item === null ? { code: 44, stdout: "", stderr: NOT_FOUND } : { code: 0, stdout: `${this.item}\n`, stderr: "" };
      }
      if (cmd[1] === "add-generic-password") {
        if (this.item !== null && !cmd.includes("-U")) return { code: 45, stdout: "", stderr: "security: The specified item already exists in the keychain." };
        this.adds++;
        this.item = cmd[cmd.indexOf("-w") + 1]!;
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected security call ${cmd.join(" ")}`);
    }
    if (this.signFailure && cmd[0] === "ssh-keygen" && cmd[1] === "-Y") return { code: 1, stdout: "", stderr: "ssh-keygen: sign failed" };
    const proc = Bun.spawn(cmd, { env: childEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    if (opts?.input !== undefined) proc.stdin.write(opts.input);
    proc.stdin.end();
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  }
}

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

  test("keychainSigner on a Mac with no key names the register command", async () => {
    await expect(keychainSigner(seam, "dev1")).rejects.toThrow(/rt team keys register/);
  });

  test("the temp key file is removed after a sign", async () => {
    await ensureSigningKey(seam);
    const s = await keychainSigner(seam, "dev1");
    await s.sign(bytes("x"));
    expect(existsSync(keyDirOf(seam, "-Y"))).toBe(false);
  });

  test("the temp key file is removed even when signing fails", async () => {
    await ensureSigningKey(seam);
    const s = await keychainSigner(seam, "dev1");
    seam.failSign();
    await expect(s.sign(bytes("x"))).rejects.toThrow(/ssh-keygen -Y sign/);
    expect(existsSync(keyDirOf(seam, "-Y"))).toBe(false);
  });
});

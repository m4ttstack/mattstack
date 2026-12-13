import { tmpdir } from "os";
import { seedOrg } from "../../../packages/rt-client/test/org-fixture.ts";
/**
 * Real-sops/age integration coverage for the team store. A fake exec seam
 * that always returns `code: 0` for `sops updatekeys` can't catch a missing
 * `SOPS_AGE_KEY` — real sops requires it (or a `keys.txt` this codebase
 * never writes) and exits 128 "failed to load age identities" without it —
 * so this file drives the REAL `sops`/`age` binaries against a real
 * filesystem tree instead. Only the keychain lookup is faked (two
 * locally-generated age identities stand in for "this machine's personal
 * key" without ever touching the real keychain). Skips itself when
 * `sops`/`age-keygen` aren't on PATH rather than failing CI on a machine
 * without them.
 */
import { beforeEach, afterEach, describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";
import {
  createRealSecretsExecSeam,
  type SecretsSeams,
} from "../store.ts";
import {
  addTeamRecipient,
  readAdminSecret,
  readTeamSecret,
  reencryptTeamSecrets,
  removeTeamRecipient,
  writeAdminSecret,
  writeTeamRecipients,
  writeTeamSecret,
} from "../team-store.ts";
import { orgsDir } from "../../rt-paths.ts";
import type { AgeExecResult, AgeKeySeam } from "../../home/age-key.ts";
import { openReply, sealReply } from "../../team/invite-crypto.ts";

const hasRealSops = Bun.which("sops") !== null && Bun.which("age-keygen") !== null;

async function runKeygen(args: string[]): Promise<{ stdout: string; code: number }> {
  const proc = Bun.spawn(["age-keygen", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, code };
}

async function generateAgeKeypair(): Promise<{ publicKey: string; privateKey: string }> {
  const classic = await runKeygen(["-pq=false"]);
  // An age-keygen older than 1.3 has no -pq flag and makes classic keys without it.
  const { stdout, code } = classic.code === 0 ? classic : await runKeygen([]);
  if (code !== 0) throw new Error("age-keygen failed");
  const publicKey = stdout.match(/^# public key: (age1\S+)/m)?.[1];
  const privateKey = stdout.match(/^(AGE-SECRET-KEY-1\S+)/m)?.[1];
  if (!publicKey || !privateKey) throw new Error(`could not parse age-keygen output: ${stdout}`);
  return { publicKey, privateKey };
}

/** Stands in for the real keychain — hands back exactly one fixed private key, never touching `security`. */
function fakeAgeKeySeamWithKey(privateKey: string): AgeKeySeam {
  return {
    async run(cmd): Promise<AgeExecResult> {
      if (cmd[0] === "security" && cmd[1] === "find-generic-password") {
        return { code: 0, stdout: `${privateKey}\n`, stderr: "" };
      }
      throw new Error(`fakeAgeKeySeamWithKey: unexpected call ${cmd.join(" ")}`);
    },
  };
}

describe.skipIf(!hasRealSops)("team-store against real sops + age", () => {
  let savedHome: string | undefined;
  beforeEach(() => {
    savedHome = process.env.HOME;
    process.env.HOME = mkdtempSync(join(tmpdir(), "rt-team-sops-role-"));
  });
  afterEach(() => {
    const fixtureHome = process.env.HOME;
    process.env.HOME = savedHome;
    if (fixtureHome) rmSync(fixtureHome, { recursive: true, force: true });
  });
  test("writeTeamRecipients + writeTeamSecret + addTeamRecipient + removeTeamRecipient all round-trip against real sops, with real SOPS_AGE_KEY injection into updatekeys", async () => {
    const slug = `realsops-${process.pid}`;
    seedOrg({ org: slug, username: "dev1", roles: { admins: ["dev1"], teams: {} } });
    const root = join(orgsDir(), slug);
    mkdirSync(join(root, "mattstack", "org", "secrets"), { recursive: true });

    const a = await generateAgeKeypair();
    const b = await generateAgeKeypair();

    const execSeam = createRealSecretsExecSeam(root);
    const seamsA: SecretsSeams = { ageKeySeam: fakeAgeKeySeamWithKey(a.privateKey), execSeam };
    const seamsB: SecretsSeams = { ageKeySeam: fakeAgeKeySeamWithKey(b.privateKey), execSeam };

    // 1. Single recipient (A), one real encrypt.
    writeTeamRecipients(slug, [a.publicKey], seamsA);
    await writeTeamSecret(slug, "board", "slackClientSecret", "real-sops-value", seamsA);
    expect(await readTeamSecret(slug, "board", "slackClientSecret", seamsA)).toBe("real-sops-value");

    // 2. addTeamRecipient(B) -> real `sops updatekeys -y`, which needs
    // SOPS_AGE_KEY injected the same way every other sops call gets it.
    // Both A and B must now decrypt the SAME ciphertext.
    const addResult = await addTeamRecipient(slug, b.publicKey, seamsA);
    expect(addResult.added).toBe(true);
    expect(addResult.reencrypted.length).toBe(1);
    expect(await readTeamSecret(slug, "board", "slackClientSecret", seamsA)).toBe("real-sops-value");
    expect(await readTeamSecret(slug, "board", "slackClientSecret", seamsB)).toBe("real-sops-value");

    // 3. A second domain file, so rotate-all (reencryptTeamSecrets, the
    // mechanic behind `rt secrets rotate --team <slug>` with no domain/key)
    // has more than one file to walk.
    await writeTeamSecret(slug, "rt", "switchboardAdminToken", "another-real-value", seamsB);
    const rotateAll = await reencryptTeamSecrets(slug, seamsA);
    expect(rotateAll.length).toBe(2);
    expect(await readTeamSecret(slug, "rt", "switchboardAdminToken", seamsB)).toBe("another-real-value");

    // 4. removeTeamRecipient(A) -> real re-encryption to [B] only. B still
    // decrypts every file; A — genuinely revoked now, not just on paper —
    // can no longer decrypt EITHER file.
    const removeResult = await removeTeamRecipient(slug, a.publicKey, seamsA);
    expect(removeResult.removed).toBe(true);
    expect(removeResult.reencrypted.length).toBe(2);
    expect(await readTeamSecret(slug, "board", "slackClientSecret", seamsB)).toBe("real-sops-value");
    expect(await readTeamSecret(slug, "rt", "switchboardAdminToken", seamsB)).toBe("another-real-value");
    await expect(readTeamSecret(slug, "board", "slackClientSecret", seamsA)).rejects.toThrow();
  }, 30_000);

  test("membersSync's add-recipient path end to end: a real sealed reply's age key becomes a real sops recipient", async () => {
    const slug = `realsops-members-${process.pid}`;
    seedOrg({ org: slug, username: "dev1", roles: { admins: ["dev1"], teams: {} } });
    const root = join(orgsDir(), slug);
    mkdirSync(join(root, "mattstack", "org", "secrets"), { recursive: true });

    const owner = await generateAgeKeypair();
    const joiner = await generateAgeKeypair();
    const execSeam = createRealSecretsExecSeam(root);
    const seamsOwner: SecretsSeams = { ageKeySeam: fakeAgeKeySeamWithKey(owner.privateKey), execSeam };
    const seamsJoiner: SecretsSeams = { ageKeySeam: fakeAgeKeySeamWithKey(joiner.privateKey), execSeam };

    writeTeamRecipients(slug, [owner.publicKey], seamsOwner);
    await writeTeamSecret(slug, "board", "slackClientSecret", "owner-only-value", seamsOwner);

    // The exact shape membersSync decrypts: a real AES-GCM reply blob carrying the joiner's real age public key.
    const inviteKey = new Uint8Array(32).fill(3);
    const idHex = "0102030405060708090a0b0c0d0e0f10";
    const blob = await sealReply({ v: 1, agePublicKey: joiner.publicKey, handle: "joiner" }, inviteKey, idHex);
    const opened = await openReply(blob, inviteKey, idHex);

    const addResult = await addTeamRecipient(slug, opened.agePublicKey, seamsOwner);

    expect(addResult.added).toBe(true);
    expect(addResult.reencrypted).toEqual([join(root, "mattstack", "org", "secrets", "board.json")]);
    expect(await readTeamSecret(slug, "board", "slackClientSecret", seamsJoiner)).toBe("owner-only-value");
  }, 30_000);

  test("the admins rule locks the admin-only file to its own recipients, and re-encryption follows each rule", async () => {
    const slug = `realsops-admins-${process.pid}`;
    seedOrg({ org: slug, username: "dev1", roles: { admins: ["dev1"], teams: {} } });
    const root = join(orgsDir(), slug);
    mkdirSync(join(root, "mattstack", "org", "secrets"), { recursive: true });
    mkdirSync(join(root, "mattstack", "org", "admin-secrets"), { recursive: true });

    const admin = await generateAgeKeypair();
    const member = await generateAgeKeypair();
    const execSeam = createRealSecretsExecSeam(root);
    const asAdmin: SecretsSeams = { ageKeySeam: fakeAgeKeySeamWithKey(admin.privateKey), execSeam };
    const asMember: SecretsSeams = { ageKeySeam: fakeAgeKeySeamWithKey(member.privateKey), execSeam };

    writeTeamRecipients(slug, [admin.publicKey, member.publicKey], asAdmin);
    writeTeamRecipients(slug, [admin.publicKey], asAdmin, "admins");
    await writeTeamSecret(slug, "board", "slackClientSecret", "for-everyone", asAdmin);
    await writeAdminSecret(slug, "rt", "switchboardAdminToken", "admins-only", asAdmin);

    expect(await readTeamSecret(slug, "board", "slackClientSecret", asMember)).toBe("for-everyone");
    expect(await readAdminSecret(slug, "rt", "switchboardAdminToken", asAdmin)).toBe("admins-only");
    expect(await readAdminSecret(slug, "rt", "switchboardAdminToken", asMember)).toBeNull();

    // Promote: the member's key joins the admins rule, and only the admin file is re-encrypted.
    writeTeamRecipients(slug, [admin.publicKey, member.publicKey], asAdmin, "admins");
    expect(await reencryptTeamSecrets(slug, asAdmin, undefined, "admins")).toHaveLength(1);
    expect(await readAdminSecret(slug, "rt", "switchboardAdminToken", asMember)).toBe("admins-only");

    // Demote: their key leaves the admins rule; the member-wide file is untouched.
    writeTeamRecipients(slug, [admin.publicKey], asAdmin, "admins");
    await reencryptTeamSecrets(slug, asAdmin, undefined, "admins");
    expect(await readAdminSecret(slug, "rt", "switchboardAdminToken", asMember)).toBeNull();
    expect(await readTeamSecret(slug, "board", "slackClientSecret", asMember)).toBe("for-everyone");
  }, 30_000);
});

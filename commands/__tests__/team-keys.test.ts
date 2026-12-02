import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { fakeProbes } from "../../lib/setup/__tests__/fakes.ts";
import { fakeGitHub, fakeGitLab, type FakeForgeOpts } from "../../lib/team/__tests__/forge-fakes.ts";
import { teamLocalPath } from "../../lib/team/team-local.ts";
import { FakeKeychain } from "../../lib/team/signing/__tests__/fake-keychain.ts";
import { ensureSigningKey } from "../../lib/team/signing/keychain-key.ts";
import { fingerprintOf } from "../../lib/team/signing/sshsig.ts";
import * as out from "../../lib/ui/out.ts";
import { renderPlain } from "../../lib/ui/out-plain.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { gatedToken, keysContext, keysBlocks, keysLockPath, keysResetPendingPath, registerKey, resetKeys, keysStatus, teamKeysRegister, teamKeysReset, teamKeysStatus, type KeysDeps } from "../team-keys.ts";

async function runExit(fn: () => Promise<void>): Promise<number | undefined> {
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit sentinel");
  });
  try {
    await fn();
    return undefined;
  } catch {
    return exit.mock.calls.at(-1)?.[0] as number | undefined;
  } finally {
    exit.mockRestore();
  }
}

const HOME = "/home/x";
const freshKey = async () => (await ensureSigningKey(new FakeKeychain())).publicKey;
const OTHER_KEY = await freshKey();
const LAPTOP_KEY = await freshKey();

type Exec = ReturnType<typeof fakeGitHub>["exec"];
const deletes = (writes: string[]) => writes.filter((w) => w.startsWith("DELETE"));

function world(
  me: string | null,
  forgeOpts: Partial<FakeForgeOpts> = {},
  o: { wrap?: (exec: Exec) => Exec; noRemote?: boolean; orgs?: string[]; provider?: "github" | "gitlab"; signedInAs?: string; fingerprint?: KeysDeps["fingerprint"] } = {},
) {
  const make = o.provider === "gitlab" ? fakeGitLab : fakeGitHub;
  const forge = make({ users: ["owner1", "dev1", "dev2", "dev3"], caller: o.signedInAs ?? me ?? "owner1", members: { owner1: { level: "admin" }, dev1: { level: "write" } }, ...forgeOpts });
  const remote = o.provider === "gitlab" ? "https://gitlab.com/acme/widgets.git" : "git@github.com:acme/widgets.git";
  const orgs = o.orgs ?? ["acme"];
  const files: Record<string, string> = {};
  for (const org of orgs) {
    files[`${HOME}/.mattstack/orgs/${org}/mattstack/org/settings.org.jsonc`] = JSON.stringify({ "mattstack.org": { owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } } });
    files[teamLocalPath(HOME, org)] = JSON.stringify(me === null ? {} : { forgeUsername: me });
    if (!o.noRemote) files[`${HOME}/.mattstack/orgs/${org}/.git/config`] = `[remote "origin"]\n\turl = ${remote}\n`;
  }
  const probes = fakeProbes({
    home: HOME,
    exec: o.wrap ? o.wrap(forge.exec) : forge.exec,
    files,
    dirs: { [`${HOME}/.mattstack/orgs`]: orgs },
  });
  const keychain = new FakeKeychain();
  const printed: string[] = [];
  const deps: KeysDeps = {
    probes,
    keychain,
    print: (s: string) => printed.push(s),
    hostname: () => "studio.local",
    forgeToken: async () => "token",
    fingerprint: o.fingerprint ?? fingerprintOf,
  };
  return { forge, keychain, deps, printed };
}

const ARGS = ["--team", "acme"];

// A --json run moves human text to stderr for the rest of the process.
afterEach(() => out.__test__.reset());

describe("keysContext", () => {
  test("reads the org, this Mac's username and role, and the forge from the org clone", async () => {
    const { deps } = world("dev1");
    const ctx = await keysContext(deps, ARGS);
    expect(ctx).toMatchObject({ slug: "acme", username: "dev1", role: { kind: "admin" } });
    expect(ctx.ref).toMatchObject({ provider: "github", owner: "acme", repo: "widgets", token: "token" });
  });
});

describe("rt team keys register", () => {
  test("register mints, adds to the forge once, and is idempotent", async () => {
    const { forge, keychain, deps } = world("owner1");
    const ctx = await keysContext(deps, ARGS);
    const first = await registerKey(ctx, deps);
    expect(first).toMatchObject({ registered: true, added: true, minted: true, removed: [] });
    expect(first.fingerprint).toMatch(/^SHA256:/);
    expect(forge.keys().owner1).toEqual([expect.objectContaining({ title: "mattstack studio" })]);
    const again = await registerKey(ctx, deps);
    expect(again).toMatchObject({ fingerprint: first.fingerprint, registered: true, added: false, minted: false });
    expect(forge.keys().owner1).toHaveLength(1);
    expect(keychain.adds).toBe(1);
  });

  test("a team owner may register", async () => {
    const { deps } = world("dev2");
    expect((await registerKey(await keysContext(deps, ARGS), deps)).registered).toBe(true);
  });

  test("register refuses for a member", async () => {
    const { forge, keychain, deps } = world("dev3");
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-not-a-signer" });
    expect(keychain.adds).toBe(0);
    expect(forge.writes).toEqual([]);
  });

  test("a forge that cannot be reached leaves the key unregistered and says so", async () => {
    const { deps } = world("owner1", { outage: 502 });
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
  });

  test("a token without the signing-key scope says to sign in again, for register and reset", async () => {
    const { deps } = world("owner1", { keyScopeMissing: true });
    const ctx = await keysContext(deps, ARGS);
    for (const run of [() => registerKey(ctx, deps), () => resetKeys(ctx, deps, false)]) {
      const err = (await run().catch((e: unknown) => e)) as { code: string; why?: string; next?: string };
      expect(err).toMatchObject({ code: "keys-scope", next: "rt setup github sign-in" });
      expect(err.why).toContain("admin:ssh_signing_key");
    }
  });
});

describe("rt team keys reset", () => {
  test("reset on a Mac with no key registers a new key and removes nothing", async () => {
    const { forge, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } });
    const result = await resetKeys(await keysContext(deps, ARGS), deps, false);
    expect(result.removed).toEqual([]);
    expect(result.registered).toBe(true);
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["mattstack laptop", "mattstack studio"]);
    expect(forge.writes.filter((w) => w.startsWith("DELETE"))).toEqual([]);
  });

  test("reset removes only this Mac's old key", async () => {
    const { forge, keychain, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } });
    const ctx = await keysContext(deps, ARGS);
    const before = await registerKey(ctx, deps);
    const { publicKey: old } = await ensureSigningKey(keychain);
    const result = await resetKeys(ctx, deps, false);
    expect(result.removed).toEqual([before.fingerprint]);
    expect(result.fingerprint).not.toBe(before.fingerprint);
    const keys = forge.keys().owner1!;
    expect(keys.map((k) => k.title)).toEqual(["mattstack laptop", "mattstack studio"]);
    expect(keys.some((k) => k.key.startsWith(old))).toBe(false);
  });

  test("reset --all removes only keys titled mattstack ...", async () => {
    const { forge, deps } = world("owner1", {
      signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }, { title: "my yubikey", key: OTHER_KEY }] },
    });
    const result = await resetKeys(await keysContext(deps, ARGS), deps, true);
    expect(result.removed).toEqual([await fingerprintOf(LAPTOP_KEY)]);
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["my yubikey", "mattstack studio"]);
  });

  test("reset with no earlier key points at --all when rt keys remain on the forge", async () => {
    const { deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack studio", key: LAPTOP_KEY }] } });
    const result = await resetKeys(await keysContext(deps, ARGS), deps, false);
    expect(result.leftOnForge).toBe(1);
    expect(renderPlain(keysBlocks("reset", result))).toContain("rt team keys reset --all");
  });

  test("reset refuses for a member and changes nothing", async () => {
    const { keychain, deps } = world("dev3");
    await expect(resetKeys(await keysContext(deps, ARGS), deps, false)).rejects.toMatchObject({ code: "keys-not-a-signer" });
    expect(keychain.adds).toBe(0);
  });

  test("a forge that cannot list the keys stops the reset before the keychain changes", async () => {
    const { keychain, deps } = world("owner1", { keyScopeMissing: true });
    await ensureSigningKey(keychain);
    const before = keychain.item;
    await expect(resetKeys(await keysContext(deps, ARGS), deps, false)).rejects.toMatchObject({ code: "keys-scope" });
    expect(keychain.item).toBe(before);
  });
});

describe("a signed org", () => {
  type Linked = Parameters<NonNullable<KeysDeps["keyLink"]>>[0];

  test("register ends with a self-service link that adds this Mac's key", async () => {
    const { deps } = world("dev1");
    const calls: Linked[] = [];
    deps.keyLink = async (o) => (calls.push(o), "1234567890abcdef");
    const result = await registerKey(await keysContext(deps, ARGS), deps);
    expect(result.linked).toBe("1234567890abcdef");
    expect(calls).toEqual([{ slug: "acme", username: "dev1", publicKey: expect.stringMatching(/^ssh-ed25519 /), dropKeys: [], oldFingerprints: [] }]);
    expect(renderPlain(keysBlocks("register", result))).toContain("Signed this Mac's key change into the org's data");
  });

  test("reset links the new key, drops the old one, and names the old key's fingerprint for the re-sign", async () => {
    const { keychain, deps } = world("dev1");
    const ctx = await keysContext(deps, ARGS);
    const before = await registerKey(ctx, deps);
    const { publicKey: old } = await ensureSigningKey(keychain);
    const calls: Linked[] = [];
    deps.keyLink = async (o) => (calls.push(o), "fedcba0987654321");
    const result = await resetKeys(ctx, deps, false);
    expect(result.linked).toBe("fedcba0987654321");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ slug: "acme", username: "dev1", dropKeys: [old], oldFingerprints: [before.fingerprint] });
    expect(calls[0]!.publicKey).not.toBe(old);
  });

  test("a reset whose link fails is finished by the next register: the old key is dropped and what it signed re-signed", async () => {
    const { keychain, deps } = world("dev1");
    const ctx = await keysContext(deps, ARGS);
    const before = await registerKey(ctx, deps);
    const { publicKey: old } = await ensureSigningKey(keychain);
    deps.keyLink = async () => {
      throw new Error("the forge did not answer");
    };
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-link-failed", next: "rt team keys register" });
    const calls: Linked[] = [];
    deps.keyLink = async (o) => (calls.push(o), "0123456789abcdef");
    const result = await registerKey(ctx, deps);
    expect(result.linked).toBe("0123456789abcdef");
    expect(calls).toEqual([expect.objectContaining({ dropKeys: [old], oldFingerprints: [before.fingerprint] })]);
    calls.length = 0;
    await registerKey(ctx, deps);
    expect(calls).toEqual([expect.objectContaining({ dropKeys: [], oldFingerprints: [] })]);
  });

  test("a reset run again after its link failed re-signs from every old key it owes, not just the first", async () => {
    const { keychain, deps } = world("dev1");
    const ctx = await keysContext(deps, ARGS);
    const first = await registerKey(ctx, deps);
    deps.keyLink = async () => {
      throw new Error("the re-sign was held");
    };
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-link-failed" });
    const second = (await ensureSigningKey(keychain)).publicKey;
    const secondPrint = await fingerprintOf(second);
    const calls: Linked[] = [];
    deps.keyLink = async (o) => (calls.push(o), "fedcba9876543210");
    await resetKeys(ctx, deps, false);
    expect(calls).toHaveLength(1);
    expect([...calls[0]!.oldFingerprints].sort()).toEqual([first.fingerprint, secondPrint].sort());
  });

  test("an unsigned org gets no link and no line about one", async () => {
    const { deps } = world("dev1");
    deps.keyLink = async () => null;
    const result = await registerKey(await keysContext(deps, ARGS), deps);
    expect(result.linked).toBeUndefined();
    expect(renderPlain(keysBlocks("register", result))).not.toContain("key change into the org's data");
  });
});

describe("rt team keys status", () => {
  test("status --json reports the fingerprint and registration", async () => {
    const { deps, printed } = world("owner1");
    const ctx = await keysContext(deps, ARGS);
    const reg = await registerKey(ctx, deps);
    await teamKeysStatus([...ARGS, "--json"], {}, deps);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ fingerprint: reg.fingerprint, registered: true, removed: [], role: "org-owner" });
  });

  test("status on a Mac with no key mints nothing", async () => {
    const { keychain, deps } = world("dev3");
    const result = await keysStatus(await keysContext(deps, ARGS), deps);
    expect(result).toEqual({ fingerprint: null, registered: false, removed: [], role: "member", unreadable: false });
    expect(keychain.adds).toBe(0);
  });

  test("status reads registered as null when the forge cannot be reached", async () => {
    const { keychain, deps } = world("owner1", { outage: "timeout" });
    await ensureSigningKey(keychain);
    expect((await keysStatus(await keysContext(deps, ARGS), deps)).registered).toBeNull();
  });
});

describe("the verbs' failures", () => {
  test("a member's register --json gets the refusal envelope and exit 2", async () => {
    const { deps, printed } = world("dev3");
    const { teamKeysRegister } = await import("../team-keys.ts");
    const exit = spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    try {
      await expect(teamKeysRegister([...ARGS, "--json"], {}, deps)).rejects.toThrow("exit");
      expect(exit.mock.calls.at(-1)?.[0]).toBe(2);
    } finally {
      exit.mockRestore();
    }
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ error: { code: "keys-not-a-signer" } });
  });
});

const failing = (pattern: RegExp, status: number, message: string) => (exec: Exec): Exec => (argv, opts) =>
  pattern.test(argv.join(" ")) ? { code: 1, stdout: JSON.stringify({ message }), stderr: `gh: ${message} (HTTP ${status})` } : exec(argv, opts);

describe("keychain trouble", () => {
  test("an item rt cannot read sends register to reset", async () => {
    const { keychain, deps } = world("owner1");
    keychain.item = Buffer.from("not a key").toString("base64");
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-unreadable", next: "rt team keys reset" });
  });

  test("status reports an unreadable item instead of failing", async () => {
    const { keychain, deps } = world("owner1");
    keychain.item = Buffer.from("not a key").toString("base64");
    expect(await keysStatus(await keysContext(deps, ARGS), deps)).toMatchObject({ fingerprint: null, registered: false, unreadable: true });
  });

  test("a locked keychain is a failure with an envelope, not an unexpected crash", async () => {
    const { keychain, deps, printed } = world("owner1");
    keychain.failFind(51);
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-keychain" });
    expect(await runExit(() => teamKeysStatus([...ARGS, "--json"], {}, deps))).toBe(2);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ error: { code: "keys-keychain" } });
  });
});

describe("key-making trouble", () => {
  test("ssh-keygen failing is not blamed on the keychain", async () => {
    const { keychain, deps } = world("owner1");
    const run = keychain.run.bind(keychain);
    keychain.run = async (cmd, opts) => (cmd[0] === "ssh-keygen" && cmd.includes("-t") ? { code: 1, stdout: "", stderr: "ssh-keygen: broken" } : run(cmd, opts));
    const err = await registerKey(await keysContext(deps, ARGS), deps).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "keys-keygen" });
    expect((err as { why?: string }).why ?? "").not.toContain("unlocked");
  });
});

describe("reset partial failures", () => {
  test("a key the forge will not remove stops the reset before the keychain changes, and a plain retry finishes it", async () => {
    let failDelete = true;
    const { forge, keychain, deps } = world("owner1", {}, {
      wrap: (exec) => (argv, opts) => (failDelete ? failing(/DELETE \/user\/ssh_signing_keys/, 502, "Server Error")(exec)(argv, opts) : exec(argv, opts)),
    });
    const ctx = await keysContext(deps, ARGS);
    const before = await registerKey(ctx, deps);
    const item = keychain.item;
    const err = (await resetKeys(ctx, deps, false).catch((e: unknown) => e)) as { code: string; message: string; why?: string; next?: string; extra: Record<string, unknown> };
    expect(err).toMatchObject({ code: "keys-remove-failed", next: "rt team keys reset" });
    expect(err.message).toContain(before.fingerprint);
    expect(err.why).toContain("https://github.com/settings/keys");
    expect(err.extra).toEqual({ stuck: [before.fingerprint], removed: [], keysPage: "https://github.com/settings/keys" });
    expect(keychain.item).toBe(item);
    expect(forge.keys().owner1).toHaveLength(1);
    failDelete = false;
    expect((await resetKeys(ctx, deps, false)).removed).toEqual([before.fingerprint]);
    expect(keychain.item).not.toBe(item);
  });

  test("an add that fails after the old key came off says where things stand", async () => {
    let failAdd = false;
    const { deps } = world("owner1", {}, { wrap: (exec) => (argv, opts) => (failAdd ? failing(/POST \/user\/ssh_signing_keys/, 422, "Validation Failed")(exec)(argv, opts) : exec(argv, opts)) });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    failAdd = true;
    const err = await resetKeys(ctx, deps, false).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "keys-forge-refused", next: "rt team keys register" });
    expect((err as { why?: string }).why).toContain("keychain already holds the new key");
    expect((err as { why?: string }).why).toContain("old key is off your forge account");
  });

  test("an outage on the add reads as unreachable, not refused", async () => {
    const { deps } = world("owner1", {}, { wrap: failing(/POST \/user\/ssh_signing_keys/, 502, "Server Error") });
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
  });
});

describe("context edges", () => {
  test("a Mac with no forge username recorded is told that, not that it needs no key", async () => {
    const { deps } = world(null);
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-no-username" });
  });

  test("the only org is picked when --team is left out", async () => {
    const { deps } = world("dev1");
    expect((await keysContext(deps, [])).slug).toBe("acme");
  });

  test("two orgs ask for --team with the verb that was run", async () => {
    const { deps } = world("dev1", {}, { orgs: ["acme", "beta"] });
    await expect(keysContext(deps, [], "reset")).rejects.toMatchObject({ code: "ambiguous-team", next: "rt team keys reset --team <slug>" });
  });

  test("a bare --team is a usage error that asks for the org and gives the usage line", async () => {
    const { deps } = world("dev1");
    await expect(keysContext(deps, ["--team"], "reset")).rejects.toMatchObject({ code: "usage", message: "Name the org after --team", next: "rt team keys reset [--all] [--team <org>] [--json]" });
    const cap = captureOut();
    let code: number | undefined;
    try {
      code = await runExit(() => teamKeysReset(["--team"], {}, deps));
    } finally {
      cap.restore();
    }
    expect(code).toBe(2);
    expect(cap.stderr()).toStartWith("Name the org after --team");
    expect(cap.stderr()).toContain("rt team keys reset [--all] [--team <org>] [--json]");
  });

  test("status without a forge remote still reports the key and the role", async () => {
    const { keychain, deps } = world("owner1", {}, { noRemote: true });
    await ensureSigningKey(keychain);
    const status = await keysStatus(await keysContext(deps, ARGS), deps);
    expect(status).toMatchObject({ registered: null, role: "org-owner" });
    expect(status.fingerprint).toMatch(/^SHA256:/);
  });

  test("a member with no forge remote gets the refusal, not a remote error", async () => {
    const { deps } = world("dev3", {}, { noRemote: true });
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-not-a-signer" });
  });
});

describe("the verbs' output", () => {
  test("a member's register at a terminal is a refused note on stderr and exit 2", async () => {
    const { deps } = world("dev3");
    const cap = captureOut();
    let code: number | undefined;
    try {
      code = await runExit(() => teamKeysRegister(ARGS, {}, deps));
    } finally {
      cap.restore();
    }
    expect(code).toBe(2);
    expect(cap.stderr()).toContain("Only owners and admins sign the org's data");
    expect(cap.stdout()).toBe("");
  });

  test("reset --json prints the envelope with what it removed", async () => {
    const { deps, printed } = world("owner1");
    const ctx = await keysContext(deps, ARGS);
    const before = await registerKey(ctx, deps);
    await teamKeysReset([...ARGS, "--json"], {}, deps);
    const env = JSON.parse(printed.at(-1)!);
    expect(env).toMatchObject({ registered: true, removed: [before.fingerprint] });
    expect(env.fingerprint).not.toBe(before.fingerprint);
  });
});

describe("final review fixes", () => {
  test("a forge sign-in that is another account writes nothing", async () => {
    const { forge, keychain, deps } = world("owner1", { signingKeys: { dev1: [{ title: "mattstack studio", key: LAPTOP_KEY }] } }, { signedInAs: "dev1" });
    const ctx = await keysContext(deps, ARGS);
    await expect(registerKey(ctx, deps)).rejects.toMatchObject({ code: "keys-wrong-account" });
    await expect(resetKeys(ctx, deps, true)).rejects.toMatchObject({ code: "keys-wrong-account" });
    expect(forge.writes).toEqual([]);
    expect(keychain.adds).toBe(1);
  });

  test("on GitLab, --all takes only keys rt added for signing, never an auth key titled mattstack", async () => {
    const { forge, deps } = world("owner1", {
      signingKeys: { owner1: [{ title: "mattstack old", key: LAPTOP_KEY, usage: "signing" }, { title: "mattstack laptop", key: OTHER_KEY, usage: "auth_and_signing" }] },
    }, { provider: "gitlab" });
    const result = await resetKeys(await keysContext(deps, ARGS), deps, true);
    expect(result.removed).toEqual([await fingerprintOf(LAPTOP_KEY)]);
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["mattstack laptop", "mattstack studio"]);
  });

  test("register and reset work end to end on GitLab", async () => {
    const { forge, deps } = world("owner1", {}, { provider: "gitlab" });
    const ctx = await keysContext(deps, ARGS);
    const reg = await registerKey(ctx, deps);
    expect(forge.keys().owner1).toEqual([expect.objectContaining({ title: "mattstack studio", usage: "signing" })]);
    const reset = await resetKeys(ctx, deps, false);
    expect(reset.removed).toEqual([reg.fingerprint]);
    expect(forge.keys().owner1).toHaveLength(1);
  });

  test("an expired GitLab key sends register to reset", async () => {
    const holder = new FakeKeychain();
    const { publicKey } = await ensureSigningKey(holder);
    const { keychain, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack studio", key: publicKey, usage: "signing", expires: "2020-01-01T00:00:00Z" }] } }, { provider: "gitlab" });
    keychain.item = holder.item;
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-expired", next: "rt team keys reset" });
  });

  test("a fingerprint that fails during reset leaves the keychain as it was, with an envelope-ready failure", async () => {
    const failing = async (key: string) => {
      if (key.startsWith(LAPTOP_KEY.slice(0, 40))) throw new Error("ssh-keygen killed");
      return fingerprintOf(key);
    };
    const { keychain, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } }, { fingerprint: failing });
    await ensureSigningKey(keychain);
    const before = keychain.item;
    await expect(resetKeys(await keysContext(deps, ARGS), deps, true)).rejects.toMatchObject({ code: "keys-keygen" });
    expect(keychain.item).toBe(before);
  });

  test("the --json envelopes carry added and, for reset, the rt keys left on the forge", async () => {
    const { deps, printed } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } });
    await teamKeysRegister([...ARGS, "--json"], {}, deps);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ added: true });
    await teamKeysReset([...ARGS, "--json"], {}, deps);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ added: true, leftOnForge: 1 });
  });
});

describe("usher round 1", () => {
  test("on a Mac with more than one org, a printed next command names the org", async () => {
    const { keychain, deps } = world("owner1", {}, { orgs: ["acme", "beta"] });
    keychain.item = Buffer.from("not a key").toString("base64");
    const cap = captureOut();
    let code: number | undefined;
    try {
      code = await runExit(() => teamKeysRegister(ARGS, {}, deps));
    } finally {
      cap.restore();
    }
    expect(code).toBe(2);
    expect(cap.stderr()).toContain("rt team keys reset --team acme");
  });

  test("a reset waits on another run's lock and refuses when it stays held", async () => {
    const { keychain, deps } = world("owner1");
    await ensureSigningKey(keychain);
    const item = keychain.item;
    expect(deps.probes.mkdirExclusive(keysLockPath(HOME))).toBe(true);
    deps.probes.writeFile(`${keysLockPath(HOME)}/at`, String(Date.now()));
    await expect(resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).rejects.toMatchObject({ code: "keys-busy" });
    expect(keychain.item).toBe(item);
  });

  test("a lock a killed run left behind is taken over", async () => {
    const { deps } = world("owner1");
    expect(deps.probes.mkdirExclusive(keysLockPath(HOME))).toBe(true);
    deps.probes.writeFile(`${keysLockPath(HOME)}/at`, String(Date.now() - 3_600_000));
    expect((await resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).registered).toBe(true);
    expect(deps.probes.exists(keysLockPath(HOME))).toBe(false);
  });

  test("a GitLab token is withheld from a host this Mac has not confirmed", () => {
    const token = { kind: "token", token: "glpat-x" } as const;
    expect(gatedToken(token, "https://gitlab.evil.example/acme/widgets.git", null)).toBeNull();
    expect(gatedToken(token, "https://gitlab.acme.dev/acme/widgets.git", "gitlab.acme.dev")).toBe("glpat-x");
    expect(gatedToken(token, "https://gitlab.com/acme/widgets.git", null)).toBe("glpat-x");
  });
});

describe("usher round 2", () => {
  test("a lock with no timestamp, left by a run killed right after taking it, is taken over", async () => {
    const { deps } = world("owner1");
    expect(deps.probes.mkdirExclusive(keysLockPath(HOME))).toBe(true);
    expect((await resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).registered).toBe(true);
    expect(deps.probes.exists(keysLockPath(HOME))).toBe(false);
  });

  test("a timestamp write that throws still releases the lock", async () => {
    const { deps } = world("owner1");
    const writeFile = deps.probes.writeFile.bind(deps.probes);
    const probes = { ...deps.probes, writeFile: (path: string, text: string, mode?: number) => (path.endsWith("keys.lock/at") ? (() => { throw new Error("disk full"); })() : writeFile(path, text, mode)) };
    await expect(resetKeys(await keysContext(deps, ARGS), { ...deps, probes, lockWaitMs: 1 }, false)).rejects.toThrow("disk full");
    expect(deps.probes.exists(keysLockPath(HOME))).toBe(false);
  });
});

describe("usher round 3: lock ownership", () => {
  test("a run whose lock was taken over leaves the new owner's lock in place", async () => {
    const { deps } = world("owner1");
    const lock = keysLockPath(HOME);
    const fs = deps.probes;
    // Another run takes the lock over while this one's register is in flight.
    const listSigning = deps.forgeToken;
    let stolen = false;
    const thief: KeysDeps = {
      ...deps,
      forgeToken: listSigning,
      fingerprint: async (key) => {
        if (!stolen) {
          stolen = true;
          fs.removeDir(lock);
          fs.mkdirExclusive(lock);
          fs.writeFile(`${lock}/at`, `${Date.now()} someone-else`);
        }
        return fingerprintOf(key);
      },
    };
    await registerKey(await keysContext(thief, ARGS), thief);
    expect(fs.exists(lock)).toBe(true);
    expect(fs.readFile(`${lock}/at`)).toContain("someone-else");
  });
});

describe("usher round 4", () => {
  test("a reclaim that finds a replacement lock in place puts it back and leaves it", async () => {
    const { keychain, deps } = world("owner1");
    await ensureSigningKey(keychain);
    const lock = keysLockPath(HOME);
    const p = deps.probes;
    expect(p.mkdirExclusive(lock)).toBe(true);
    p.writeFile(`${lock}/at`, `${Date.now() - 3_600_000} 999999-old`);
    let swapped = false;
    const rename = p.rename.bind(p);
    const probes = {
      ...p,
      rename: (from: string, to: string) => {
        if (from === lock && !swapped) {
          swapped = true;
          p.writeFile(`${lock}/at`, `${Date.now()} ${process.pid}-replacement`);
        }
        rename(from, to);
      },
    };
    const item = keychain.item;
    await expect(resetKeys(await keysContext(deps, ARGS), { ...deps, probes, lockWaitMs: 1 }, false)).rejects.toMatchObject({ code: "keys-busy" });
    expect(p.readFile(`${lock}/at`)).toContain("replacement");
    expect(keychain.item).toBe(item);
  });

  test("an old lock whose owner is still running is never taken over", async () => {
    const { deps } = world("owner1");
    const lock = keysLockPath(HOME);
    expect(deps.probes.mkdirExclusive(lock)).toBe(true);
    deps.probes.writeFile(`${lock}/at`, `${Date.now() - 3_600_000} ${process.pid}-alive`);
    await expect(resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).rejects.toMatchObject({ code: "keys-busy" });
    expect(deps.probes.exists(lock)).toBe(true);
  });

  test("a reset stopped after the old key came off the forge keeps register from putting it back", async () => {
    const { forge, keychain, deps } = world("owner1");
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    keychain.failAdds();
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    expect(forge.keys().owner1 ?? []).toHaveLength(0);
    await expect(registerKey(ctx, deps)).rejects.toMatchObject({ code: "keys-reset-unfinished", next: "rt team keys reset" });
    expect(forge.keys().owner1 ?? []).toHaveLength(0);
    keychain.failAdds(false);
    const done = await resetKeys(ctx, deps, false);
    expect(done.registered).toBe(true);
    expect((await registerKey(ctx, deps)).added).toBe(false);
  });
});

describe("usher round 5", () => {
  test("a reset stopped on one account blocks a reset on another account until the first is finished", async () => {
    const { keychain, deps } = world("owner1", {}, { orgs: ["acme", "beta"] });
    const acme = await keysContext(deps, ["--team", "acme"]);
    await registerKey(acme, deps);
    keychain.failAdds();
    await expect(resetKeys(acme, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    // The same Mac key, reached through another org whose forge account is a different one.
    const beta = { ...acme, slug: "beta", username: "owner1-other", ref: { ...acme.ref!, owner: "beta-org" } };
    await expect(resetKeys(beta, deps, false)).rejects.toMatchObject({ code: "keys-reset-unfinished", next: "rt team keys reset --team acme" });
    expect(JSON.parse(deps.probes.readFile(keysResetPendingPath(HOME))!)).toMatchObject({ account: "github.com/owner1", slug: "acme" });
    expect((await resetKeys(acme, deps, false)).registered).toBe(true);
  });
});


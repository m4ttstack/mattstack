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
import { gatedToken, keysContext, keysBlocks, keysLockPath, keysResetPendingPath, registerKey, resetKeys, keysStatus, keysStatusBlocks, teamKeysRegister, teamKeysReset, teamKeysStatus, type KeysDeps } from "../team-keys.ts";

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
  const raw = fakeProbes({
    home: HOME,
    exec: o.wrap ? o.wrap(forge.exec) : forge.exec,
    files,
    dirs: { [`${HOME}/.mattstack/orgs`]: orgs },
  });
  // The real renameSync refuses a directory onto one that has entries (the fake would merge them),
  // and a renamed file shows in its folder's listing (the fake's file rename leaves the listing alone).
  const rawRename = raw.rename.bind(raw);
  const probes = Object.assign(raw, {
    rename: (from: string, to: string) => {
      if (raw.readDir(to).length > 0) throw Object.assign(new Error(`ENOTEMPTY: rename '${from}' -> '${to}'`), { code: "ENOTEMPTY" });
      rawRename(from, to);
      const moved = raw.readFile(to);
      if (moved !== null) raw.writeFile(to, moved);
    },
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

  test("status for a signer whose key is not on the forge account names rt team keys register", () => {
    const text = renderPlain(keysStatusBlocks({ fingerprint: "SHA256:abc", registered: false, removed: [], role: "admin", unreadable: false }));
    expect(text).toContain("rt team keys register");
    expect(renderPlain(keysStatusBlocks({ fingerprint: "SHA256:abc", registered: true, removed: [], role: "admin", unreadable: false }))).not.toContain("rt team keys register");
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

  test("a GitLab token is withheld from a host this Mac has not confirmed", () => {
    const token = { kind: "token", token: "glpat-x" } as const;
    expect(gatedToken(token, "https://gitlab.evil.example/acme/widgets.git", null)).toBeNull();
    expect(gatedToken(token, "https://gitlab.acme.dev/acme/widgets.git", "gitlab.acme.dev")).toBe("glpat-x");
    expect(gatedToken(token, "https://gitlab.com/acme/widgets.git", null)).toBe("glpat-x");
  });
});

describe("usher round 4", () => {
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

describe("usher round 6", () => {
  test("a reset that had no old key to remove leaves register free, even when storing the new key fails", async () => {
    const { forge, keychain, deps } = world("owner1");
    await ensureSigningKey(keychain);
    keychain.failAdds();
    const ctx = await keysContext(deps, ARGS);
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    expect((await registerKey(ctx, deps)).added).toBe(true);
    expect(forge.keys().owner1).toHaveLength(1);
  });
});

describe("usher round 8: the keys lock is announce-then-check", () => {
  const marker = (deps: KeysDeps, id: string, pid: number) => {
    deps.probes.mkdirp(keysLockPath(HOME));
    const path = `${keysLockPath(HOME)}/${id}`;
    deps.probes.writeFile(path, `${Date.now()} ${pid}-${id}`);
    return path;
  };
  const liveMarkers = (deps: KeysDeps) => deps.probes.readDir(keysLockPath(HOME)).filter((name) => !name.startsWith(".") && deps.probes.exists(`${keysLockPath(HOME)}/${name}`));

  test("another live run's marker keeps this run waiting, then busy, and this run leaves no marker", async () => {
    const { keychain, deps } = world("owner1");
    await ensureSigningKey(keychain);
    const item = keychain.item;
    const other = marker(deps, "other", process.pid);
    await expect(resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).rejects.toMatchObject({ code: "keys-busy" });
    expect(keychain.item).toBe(item);
    expect(liveMarkers(deps)).toEqual(["other"]);
    expect(deps.probes.exists(other)).toBe(true);
  });

  test("a marker whose run has exited is cleared and this run goes ahead", async () => {
    const { deps } = world("owner1");
    const dead = marker(deps, "dead", 999999);
    expect((await resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).registered).toBe(true);
    expect(deps.probes.exists(dead)).toBe(false);
  });

  test("a marker with no readable owner counts as exited", async () => {
    const { deps } = world("owner1");
    deps.probes.mkdirp(keysLockPath(HOME));
    deps.probes.writeFile(`${keysLockPath(HOME)}/garbled`, "");
    expect((await resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).registered).toBe(true);
  });

  test("this run's marker appears whole: it is written aside and renamed into place", async () => {
    const { deps } = world("owner1");
    await registerKey(await keysContext(deps, ARGS), deps);
    const calls = (deps.probes as unknown as { calls: { renames: [string, string][] } }).calls;
    expect(calls.renames.some(([from, to]) => from.startsWith(`${keysLockPath(HOME)}/.tmp-`) && to.startsWith(`${keysLockPath(HOME)}/`) && !to.includes(".tmp-"))).toBe(true);
  });

  test("a run that announces and then sees another live marker backs off instead of entering", async () => {
    const { keychain, deps } = world("owner1");
    await ensureSigningKey(keychain);
    const item = keychain.item;
    const rename = deps.probes.rename.bind(deps.probes);
    const probes = Object.assign(Object.create(deps.probes), {
      rename: (from: string, to: string) => {
        rename(from, to);
        // Another run announced in the same instant.
        if (from.includes("/.tmp-")) marker(deps, "rival", process.pid);
      },
    });
    await expect(resetKeys(await keysContext(deps, ARGS), { ...deps, probes, lockWaitMs: 1 }, false)).rejects.toMatchObject({ code: "keys-busy" });
    expect(keychain.item).toBe(item);
  });

  test("this run's marker is released when its work throws, and a marker write that fails leaves nothing", async () => {
    const { deps } = world("owner1", { keyScopeMissing: true });
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-scope" });
    expect(liveMarkers(deps)).toEqual([]);
    const writeFile = deps.probes.writeFile.bind(deps.probes);
    const probes = Object.assign(Object.create(deps.probes), {
      writeFile: (path: string, text: string, mode?: number) => (path.includes("/keys.lock/.tmp-") ? (() => { throw new Error("disk full"); })() : writeFile(path, text, mode)),
    });
    await expect(registerKey(await keysContext(deps, ARGS), { ...deps, probes })).rejects.toThrow("disk full");
    expect(liveMarkers(deps)).toEqual([]);
  });

  test("two resets at once run one after the other", async () => {
    let inside = 0;
    let most = 0;
    const slowPrint = async (key: string) => {
      inside++;
      most = Math.max(most, inside);
      await Bun.sleep(5);
      inside--;
      return fingerprintOf(key);
    };
    const { deps } = world("owner1", {}, { fingerprint: slowPrint });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    most = 0;
    // The waiting run needs room to outlast the other's whole reset, which takes a while on a loaded machine.
    await Promise.all([resetKeys(ctx, { ...deps, lockWaitMs: 50 }, false), resetKeys(ctx, { ...deps, lockWaitMs: 50 }, false)]);
    expect(most).toBe(1);
  });
});

describe("usher round 7: the pending record", () => {
  test("account names that differ only in case are one account", async () => {
    const { keychain, deps } = world("owner1", {}, { orgs: ["acme", "beta"] });
    const acme = await keysContext(deps, ["--team", "acme"]);
    await registerKey(acme, deps);
    keychain.failAdds();
    await expect(resetKeys(acme, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    const sameAccount = { ...acme, slug: "beta", username: "Owner1" };
    expect((await resetKeys(sameAccount, deps, false)).registered).toBe(true);
  });

  test("a reset on another account refuses while a pending record exists, even with the keychain item unreadable", async () => {
    const { keychain, deps } = world("owner1", {}, { orgs: ["acme", "beta"] });
    const acme = await keysContext(deps, ["--team", "acme"]);
    await registerKey(acme, deps);
    keychain.failAdds();
    await expect(resetKeys(acme, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    keychain.item = Buffer.from("not a key").toString("base64");
    const beta = { ...acme, slug: "beta", username: "someone-else" };
    await expect(resetKeys(beta, deps, false)).rejects.toMatchObject({ code: "keys-reset-unfinished", next: "rt team keys reset --team acme" });
  });

  test("an interrupted reset --all is finished by the next plain reset", async () => {
    const { forge, keychain, deps } = world("owner1", {
      signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }, { title: "mattstack old", key: OTHER_KEY }] },
    }, {
      wrap: (exec) => {
        let deletes = 0;
        return (argv, opts) => {
          const call = argv.join(" ");
          if (/DELETE \/user\/ssh_signing_keys/.test(call) && ++deletes === 2 && failSecond) return { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" };
          return exec(argv, opts);
        };
      },
    });
    let failSecond = true;
    const ctx = await keysContext(deps, ARGS);
    await ensureSigningKey(keychain);
    await expect(resetKeys(ctx, deps, true)).rejects.toMatchObject({ code: "keys-remove-failed" });
    failSecond = false;
    await resetKeys(ctx, deps, false);
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["mattstack studio"]);
  });
});

describe("usher round 8: the pending record", () => {
  test("a retry keeps the key this Mac already took off the forge, so register still refuses it", async () => {
    let failOther = true;
    const { forge, keychain, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack old", key: OTHER_KEY }] } }, {
      wrap: (exec) => (argv, opts) => {
        if (failOther && /DELETE \/user\/ssh_signing_keys\/1$/.test(argv.join(" "))) return { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" };
        return exec(argv, opts);
      },
    });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    await expect(resetKeys(ctx, deps, true)).rejects.toMatchObject({ code: "keys-remove-failed" });
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["mattstack old"]);
    keychain.failAdds();
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-remove-failed" });
    failOther = false;
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    await expect(registerKey(ctx, deps)).rejects.toMatchObject({ code: "keys-reset-unfinished" });
  });

  test("the record is written aside and renamed into place", async () => {
    const { keychain, deps } = world("owner1");
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    keychain.failAdds();
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    const calls = (deps.probes as unknown as { calls: { renames: [string, string][] } }).calls;
    expect(calls.renames.some(([from, to]) => to === keysResetPendingPath(HOME) && from.startsWith(`${keysResetPendingPath(HOME)}.tmp-`))).toBe(true);
  });
});

describe("CodeRabbit on 8e84b43: lock markers", () => {
  test("a marker whose pid now belongs to a process started at another time is cleared", async () => {
    const { deps } = world("owner1");
    deps.probes.mkdirp(keysLockPath(HOME));
    const reused = `${keysLockPath(HOME)}/reused`;
    deps.probes.writeFile(reused, `${Date.now()} ${process.pid}-reused ${Math.round(performance.timeOrigin) - 3_600_000}`);
    expect((await resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).registered).toBe(true);
    expect(deps.probes.exists(reused)).toBe(false);
  });

  test("a live holder's marker is never cleared for its age", async () => {
    const { keychain, deps } = world("owner1");
    await ensureSigningKey(keychain);
    deps.probes.mkdirp(keysLockPath(HOME));
    const holder = `${keysLockPath(HOME)}/holder`;
    deps.probes.writeFile(holder, `${Date.now() - 3_600_000} ${process.pid}-holder ${Math.round(performance.timeOrigin)}`);
    await expect(resetKeys(await keysContext(deps, ARGS), { ...deps, lockWaitMs: 1 }, false)).rejects.toMatchObject({ code: "keys-busy" });
    expect(deps.probes.exists(holder)).toBe(true);
  });

  test("each announce uses a fresh marker name, so a withdrawn marker's path is never published again", async () => {
    const { deps } = world("owner1");
    const rename = deps.probes.rename.bind(deps.probes);
    let rivals = 0;
    const published: string[] = [];
    const probes = Object.assign(Object.create(deps.probes), {
      rename: (from: string, to: string) => {
        rename(from, to);
        if (from.includes("/.tmp-")) {
          published.push(to);
          // A rival announces twice, then goes away.
          if (rivals < 2) {
            rivals++;
            deps.probes.writeFile(`${keysLockPath(HOME)}/rival`, `${Date.now()} ${process.pid}-rival`);
          } else deps.probes.removeFile(`${keysLockPath(HOME)}/rival`);
        }
      },
      readDir: (path: string) => deps.probes.readDir(path),
    });
    // The rival leaves between this run's tries: drop it whenever this run withdraws.
    const removeFile = deps.probes.removeFile.bind(deps.probes);
    probes.removeFile = (path: string) => {
      removeFile(path);
      if (!path.endsWith("/rival")) removeFile(`${keysLockPath(HOME)}/rival`);
    };
    expect((await registerKey(await keysContext(deps, ARGS), { ...deps, probes, lockWaitMs: 1 })).registered).toBe(true);
    expect(published.length).toBeGreaterThanOrEqual(2);
    expect(new Set(published).size).toBe(published.length);
  });
});

describe("talia #9622: a reset stopped after the new key, and what a reset revoked", () => {
  test("a reset stopped after the keychain changed but before the forge took the new key is finished, not started again", async () => {
    let failAdd = false;
    const { forge, keychain, deps } = world("owner1", {}, {
      wrap: (exec) => (argv, opts) => (failAdd && /POST \/user\/ssh_signing_keys/.test(argv.join(" ")) ? { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" } : exec(argv, opts)),
    });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    failAdd = true;
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    const newItem = keychain.item;
    expect(forge.keys().owner1 ?? []).toHaveLength(0);
    failAdd = false;
    const done = await resetKeys(ctx, deps, false);
    expect(keychain.item).toBe(newItem);
    expect(done).toMatchObject({ minted: false, added: true, revoked: true });
    expect(forge.keys().owner1).toHaveLength(1);
    expect(deps.probes.exists(keysResetPendingPath(HOME))).toBe(false);
  });

  test("the reset output says whether the old key was revoked", async () => {
    const { deps, printed } = world("owner1");
    const ctx = await keysContext(deps, ARGS);
    const fresh = await resetKeys(ctx, deps, false);
    expect(fresh.revoked).toBe(false);
    expect(renderPlain(keysBlocks("reset", fresh))).toContain("no old key was revoked");
    const again = await resetKeys(ctx, deps, false);
    expect(again.revoked).toBe(true);
    expect(renderPlain(keysBlocks("reset", again))).toContain("revoked the old one");
    await teamKeysReset([...ARGS, "--json"], {}, deps);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ revoked: true });
  });
});

describe("talia #9629: the resume path", () => {
  test("finishing a stopped reset with --all also takes off the other rt keys", async () => {
    let failAdd = false;
    const { forge, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } }, {
      wrap: (exec) => (argv, opts) => (failAdd && /POST \/user\/ssh_signing_keys/.test(argv.join(" ")) ? { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" } : exec(argv, opts)),
    });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    failAdd = true;
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    failAdd = false;
    const done = await resetKeys(ctx, deps, true);
    expect(done.removed).toContain(await fingerprintOf(LAPTOP_KEY));
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["mattstack studio"]);
  });

  test("a key revoked before the keychain failed still counts as revoked when the retry finishes", async () => {
    const { keychain, deps } = world("owner1");
    const ctx = await keysContext(deps, ARGS);
    const first = await registerKey(ctx, deps);
    keychain.failAdds();
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    const done = await resetKeys(ctx, deps, false);
    expect(done.revoked).toBe(true);
    expect(done.removed).toEqual([first.fingerprint]);
  });
});

describe("talia #9633: #1309's review of the keys code", () => {
  test("a lock folder that cannot be listed stops the run instead of reading as empty", async () => {
    const { forge, deps } = world("owner1");
    const readDir = deps.probes.readDir.bind(deps.probes);
    const probes = Object.assign(Object.create(deps.probes), { readDir: (path: string) => (path === keysLockPath(HOME) ? [] : readDir(path)) });
    await expect(registerKey(await keysContext(deps, ARGS), { ...deps, probes })).rejects.toMatchObject({ code: "keys-lock-unreadable" });
    expect(forge.writes).toEqual([]);
  });

  test("a legacy pending key with no account is kept when a later reset checkpoints its deletions", async () => {
    const { forge, keychain, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } });
    const { publicKey } = await ensureSigningKey(keychain);
    deps.probes.writeFile(keysResetPendingPath(HOME), publicKey);
    keychain.failAdds();
    await expect(resetKeys(await keysContext(deps, ARGS), deps, true)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    expect(forge.keys().owner1 ?? []).toHaveLength(0);
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-reset-unfinished" });
  });
});

describe("talia #9637: resuming a finished --all", () => {
  test("a --all finish that stops partway is completed by a plain retry, with every removal reported", async () => {
    const M_KEY = (await ensureSigningKey(new FakeKeychain())).publicKey;
    let failAdd = false;
    let failM = false;
    const { forge, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }, { title: "mattstack mini", key: M_KEY }] } }, {
      wrap: (exec) => (argv, opts) => {
        const call = argv.join(" ");
        if (failAdd && /POST \/user\/ssh_signing_keys/.test(call)) return { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" };
        if (failM && /DELETE \/user\/ssh_signing_keys\/2$/.test(call)) return { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" };
        return exec(argv, opts);
      },
    });
    const ctx = await keysContext(deps, ARGS);
    const first = await registerKey(ctx, deps);
    failAdd = true;
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    failAdd = false;
    failM = true;
    await expect(resetKeys(ctx, deps, true)).rejects.toMatchObject({ code: "keys-remove-failed" });
    failM = false;
    const done = await resetKeys(ctx, deps, false);
    expect(done.removed).toEqual([first.fingerprint, await fingerprintOf(LAPTOP_KEY), await fingerprintOf(M_KEY)]);
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["mattstack studio"]);
    expect(deps.probes.exists(keysResetPendingPath(HOME))).toBe(false);
  });
});

describe("talia #9639: what revoked means", () => {
  test("removing only another Mac's key with --all does not say this Mac's old key was revoked", async () => {
    const { deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } });
    const done = await resetKeys(await keysContext(deps, ARGS), deps, true);
    expect(done.removed).toEqual([await fingerprintOf(LAPTOP_KEY)]);
    expect(done.revoked).toBe(false);
  });

  test("finishing a stopped reset does not count an expired GitLab copy of the new key as registered", async () => {
    let failAdd = false;
    const { deps } = world("owner1", {}, {
      provider: "gitlab",
      wrap: (exec) => (argv, opts) => (failAdd && /POST user\/keys/.test(argv.join(" ")) ? { code: 1, stdout: '{"message":"Server Error"}', stderr: "glab: Server Error (HTTP 502)" } : exec(argv, opts)),
    });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    failAdd = true;
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    failAdd = false;
    // An expired copy of the new key sits on the account (added by hand, or left over): it must not count.
    const pending = JSON.parse(deps.probes.readFile(keysResetPendingPath(HOME))!) as { newKey: string };
    await expect(resetKeys(ctx, { ...deps, probes: withExpiredOwnKey(deps.probes, pending.newKey) }, false)).rejects.toMatchObject({ code: "keys-expired" });
  });
});

/** Answers the account's own key list with one extra key that has expired. */
function withExpiredOwnKey(p: KeysDeps["probes"], key: string): KeysDeps["probes"] {
  const exec = p.exec.bind(p);
  return Object.assign(Object.create(p), {
    exec: async (argv: string[], opts?: Parameters<typeof p.exec>[1]) => {
      const r = await exec(argv, opts);
      if (!/GET user\/keys( |$)/.test(argv.join(" ")) || r.code !== 0) return r;
      const rows = JSON.parse(r.stdout) as unknown[];
      return { ...r, stdout: JSON.stringify([...rows, { id: 9999, title: "mattstack studio", key, usage_type: "signing", expires_at: "2020-01-01T00:00:00Z" }]) };
    },
  });
}

describe("talia #9648: register finishes a stopped reset's record", () => {
  test("register clears a replaced-phase record once the forge has the new key", async () => {
    let failAdd = false;
    const { forge, deps } = world("owner1", {}, {
      wrap: (exec) => (argv, opts) => (failAdd && /POST \/user\/ssh_signing_keys/.test(argv.join(" ")) ? { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" } : exec(argv, opts)),
    });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    failAdd = true;
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    failAdd = false;
    expect((await registerKey(ctx, deps)).added).toBe(true);
    expect(deps.probes.exists(keysResetPendingPath(HOME))).toBe(false);
    expect(forge.keys().owner1).toHaveLength(1);
  });

  test("register leaves a record that still lists deletions to finish", async () => {
    const failOther = true;
    const { deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }] } }, {
      wrap: (exec) => (argv, opts) => (failOther && /DELETE \/user\/ssh_signing_keys\/1$/.test(argv.join(" ")) ? { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" } : exec(argv, opts)),
    });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    await expect(resetKeys(ctx, deps, true)).rejects.toMatchObject({ code: "keys-remove-failed" });
    await expect(registerKey(ctx, deps)).rejects.toMatchObject({ code: "keys-reset-unfinished" });
    expect(deps.probes.exists(keysResetPendingPath(HOME))).toBe(true);
  });
});

describe("talia #9654: removal history across checkpoints", () => {
  test("every deletion starts from a record that already holds the earlier removals and the ones before it", async () => {
    const seen: string[][] = [];
    let watch = false;
    const { keychain, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }, { title: "mattstack mini", key: OTHER_KEY }] } }, {
      wrap: (exec) => (argv, opts) => {
        if (watch && /DELETE \/user\/ssh_signing_keys/.test(argv.join(" "))) {
          const record = JSON.parse(deps.probes.readFile(keysResetPendingPath(HOME)) ?? "{}") as { removed?: string[] };
          seen.push(record.removed ?? []);
        }
        return exec(argv, opts);
      },
    });
    const ctx = await keysContext(deps, ARGS);
    const first = await registerKey(ctx, deps);
    keychain.failAdds();
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-keychain" });
    keychain.failAdds(false);
    watch = true;
    await resetKeys(ctx, deps, true);
    expect(seen).toEqual([[first.fingerprint], [first.fingerprint, await fingerprintOf(LAPTOP_KEY)]]);
  });
});

describe("talia #9656: register only clears its own account's record", () => {
  test("registering the new key on another account leaves the first account's record, so a reset there still refuses", async () => {
    let failAdd = false;
    const { deps } = world("owner1", {}, {
      orgs: ["acme", "beta"],
      wrap: (exec) => (argv, opts) => (failAdd && /POST \/user\/ssh_signing_keys/.test(argv.join(" ")) ? { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" } : exec(argv, opts)),
    });
    const acme = await keysContext(deps, ["--team", "acme"]);
    await registerKey(acme, deps);
    failAdd = true;
    await expect(resetKeys(acme, deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    failAdd = false;
    const beta = { ...acme, slug: "beta", ref: { ...acme.ref!, host: "github.com" }, username: "owner1-b" };
    const login = deps.probes.exec.bind(deps.probes);
    const asB = Object.assign(Object.create(deps.probes), {
      exec: async (argv: string[], opts?: Parameters<typeof deps.probes.exec>[1]) => {
        const r = await login(argv, opts);
        return argv.join(" ").endsWith("GET user") && r.code === 0 ? { ...r, stdout: JSON.stringify({ login: "owner1-b" }) } : r;
      },
    });
    await registerKey(beta, { ...deps, probes: asB });
    expect(deps.probes.exists(keysResetPendingPath(HOME))).toBe(true);
    await expect(resetKeys(beta, { ...deps, probes: asB }, false)).rejects.toMatchObject({ code: "keys-reset-unfinished", next: "rt team keys reset --team acme" });
  });
});

describe("talia #9660: register and a finish with deletions left", () => {
  test("register leaves a replaced-phase record whose --all deletions are not done, and the next reset finishes them", async () => {
    const M_KEY = (await ensureSigningKey(new FakeKeychain())).publicKey;
    let failAdd = false;
    let failM = false;
    const { forge, deps } = world("owner1", { signingKeys: { owner1: [{ title: "mattstack laptop", key: LAPTOP_KEY }, { title: "mattstack mini", key: M_KEY }] } }, {
      wrap: (exec) => (argv, opts) => {
        const call = argv.join(" ");
        if (failAdd && /POST \/user\/ssh_signing_keys/.test(call)) return { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" };
        if (failM && /DELETE \/user\/ssh_signing_keys\/2$/.test(call)) return { code: 1, stdout: '{"message":"Server Error"}', stderr: "gh: Server Error (HTTP 502)" };
        return exec(argv, opts);
      },
    });
    const ctx = await keysContext(deps, ARGS);
    await registerKey(ctx, deps);
    failAdd = true;
    await expect(resetKeys(ctx, deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    failAdd = false;
    failM = true;
    await expect(resetKeys(ctx, deps, true)).rejects.toMatchObject({ code: "keys-remove-failed" });
    expect((await registerKey(ctx, deps)).added).toBe(true);
    expect(deps.probes.exists(keysResetPendingPath(HOME))).toBe(true);
    failM = false;
    await resetKeys(ctx, deps, false);
    expect(forge.keys().owner1!.map((k) => k.title)).toEqual(["mattstack studio"]);
    expect(deps.probes.exists(keysResetPendingPath(HOME))).toBe(false);
  });
});


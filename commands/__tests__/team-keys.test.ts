import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { fakeProbes } from "../../lib/setup/__tests__/fakes.ts";
import { fakeGitHub, type FakeForgeOpts } from "../../lib/team/__tests__/forge-fakes.ts";
import { teamLocalPath } from "../../lib/team/team-local.ts";
import { FakeKeychain } from "../../lib/team/signing/__tests__/fake-keychain.ts";
import { ensureSigningKey } from "../../lib/team/signing/keychain-key.ts";
import { fingerprintOf } from "../../lib/team/signing/plan1-interim.ts";
import * as out from "../../lib/ui/out.ts";
import { renderPlain } from "../../lib/ui/out-plain.ts";
import { keysContext, keysBlocks, registerKey, resetKeys, keysStatus, teamKeysStatus, type KeysDeps } from "../team-keys.ts";

const HOME = "/home/x";
const freshKey = async () => (await ensureSigningKey(new FakeKeychain())).publicKey;
const OTHER_KEY = await freshKey();
const LAPTOP_KEY = await freshKey();

function world(me: string, forgeOpts: Partial<FakeForgeOpts> = {}) {
  const forge = fakeGitHub({ users: ["owner1", "dev1", "dev2", "dev3"], caller: me, members: { owner1: { level: "admin" }, dev1: { level: "write" } }, ...forgeOpts });
  const probes = fakeProbes({
    home: HOME,
    exec: forge.exec,
    files: {
      [`${HOME}/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc`]: JSON.stringify({ "mattstack.org": { owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } } }),
      [teamLocalPath(HOME, "acme")]: JSON.stringify({ forgeUsername: me }),
      [`${HOME}/.mattstack/orgs/acme/.git/config`]: '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n',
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
    fingerprint: fingerprintOf,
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

  test("a token without the signing-key scope is a refusal that names the reason", async () => {
    const { deps } = world("owner1", { keyScopeMissing: true });
    await expect(registerKey(await keysContext(deps, ARGS), deps)).rejects.toMatchObject({ code: "keys-forge-refused" });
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
    await expect(resetKeys(await keysContext(deps, ARGS), deps, false)).rejects.toMatchObject({ code: "keys-forge-unreachable" });
    expect(keychain.item).toBe(before);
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
    expect(result).toEqual({ fingerprint: null, registered: false, removed: [], role: "member" });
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

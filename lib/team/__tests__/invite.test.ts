import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { childEnv } from "../../subprocess.ts";
import { createRealProbes } from "../../setup/probes.ts";
import { teamLocalPath, updateTeamLocal } from "../team-local.ts";
import { afterEach, describe, test, expect } from "bun:test";
import { cleanupOrgWorlds } from "./org-world.ts";
import { dataBranchWorld, layout3World } from "./data-branch-world.ts";
import { fakeProbes } from "../../setup/__tests__/fakes.ts";
import { UserActionableError } from "../../errors.ts";
import type { Probes } from "../../setup/probes.ts";
import type { SettingsReader } from "../../setup/team-settings.ts";
import { decodeCode, open } from "../invite-crypto.ts";
import { readInviteRecords } from "../invite-records.ts";
import { INVITE_TTL_DAYS, joinLink, joinLinkBase, mintInvite, pasteBlock, realMintInviteSeams, type MintInviteSeams } from "../invite.ts";
import type { RelayClient } from "../relay-client.ts";
import { expectNoToken, rtHelperHost } from "./rt-credential-argv.ts";
import { orgClones, orgToken } from "./org-token-fixtures.ts";
import { SWITCHBOARD_URL } from "../../../packages/rt-client/src/switchboard.ts";
import type { setSetting } from "../../settings/write.ts";

const SLUG = "acme";
const NOW = new Date("2026-08-22T00:00:00.000Z");
const HOME = "/home";
const GIT_CONFIG_PATH = "/home/.mattstack/orgs/acme/.git/config";

function gitConfigWithRemote(remote: string): string {
  return `[remote "origin"]\n\turl = ${remote}\n`;
}

function fakeRead(values: Record<string, unknown>): SettingsReader {
  return <T>(key: string): T | undefined => values[key] as T | undefined;
}

interface WriteSettingCall {
  key: string;
  value: unknown;
  scope: string;
  opts: unknown;
}

function writeSettingSpy(): { spy: typeof setSetting; calls: WriteSettingCall[] } {
  const calls: WriteSettingCall[] = [];
  const spy = ((key: string, value: unknown, scope: string, opts?: unknown) => {
    calls.push({ key, value, scope, opts });
  }) as typeof setSetting;
  return { spy, calls };
}

/** Wraps a fakeProbes instance so `writeFile` throws for a chosen path — simulates a malformed/unwritable settings or records store without a dedicated fakeProbes knob. */
function withThrowingWrite(p: Probes, pathSubstring: string, message: string): Probes {
  return {
    ...p,
    writeFile(path, content, mode) {
      if (path.includes(pathSubstring)) throw new Error(message);
      p.writeFile(path, content, mode);
    },
  };
}

interface FakeRelay {
  client: RelayClient;
  createCalls: Array<{ ciphertext: string; expiresAt: string; id?: string }>;
  createReturns: Array<{ id: string; creatorSecret: string }>;
  deleteCalls: Array<{ id: string; creatorSecret: string }>;
  callOrder: string[];
}

function fakeRelayClient(opts: { createId?: (requestedId: string | undefined) => string; onDelete?: (id: string, creatorSecret: string) => void } = {}): FakeRelay {
  const createCalls: FakeRelay["createCalls"] = [];
  const createReturns: FakeRelay["createReturns"] = [];
  const deleteCalls: FakeRelay["deleteCalls"] = [];
  const callOrder: string[] = [];
  let secretCounter = 0;

  const client: RelayClient = {
    async create(ciphertext, expiresAt, id) {
      callOrder.push("create");
      createCalls.push({ ciphertext, expiresAt, id });
      secretCounter++;
      const assignedId = opts.createId ? opts.createId(id) : (id ?? "0".repeat(32));
      const result = { id: assignedId, creatorSecret: `creator-secret-${secretCounter}` };
      createReturns.push(result);
      return result;
    },
    async fetch() {
      throw new Error("fetch not used by mintInvite");
    },
    async redeem() {
      throw new Error("redeem not used by mintInvite");
    },
    async reply() {
      throw new Error("reply not used by mintInvite");
    },
    async readReply() {
      throw new Error("readReply not used by mintInvite");
    },
    async delete(id, creatorSecret) {
      callOrder.push("delete");
      deleteCalls.push({ id, creatorSecret });
      opts.onDelete?.(id, creatorSecret);
    },
  };

  return { client, createCalls, createReturns, deleteCalls, callOrder };
}

function baseSeams(overrides: Partial<MintInviteSeams> = {}): { seams: MintInviteSeams; writeCalls: WriteSettingCall[]; warnings: string[] } {
  const { spy, calls } = writeSettingSpy();
  const warnings: string[] = [];
  const seams: MintInviteSeams = {
    read: fakeRead({
      "mattstack.integrations": { forge: { host: "github.com", provider: "github" } },
      "board.title": "Acme Team",
    }),
    readTeamStore: () => ({ "mattstack.roster": [] }),
    writeSetting: spy,
    currentOrg: () => SLUG,
    pullOrg: async () => ({ dataBranch: null }),
    publishRoster: async () => {},
    grantRead: async () => ({ access: "granted", manualSteps: [] }),
    // Default ON so the existing suite keeps exercising the grant path it was
    // written for; the tests below cover the default-off behaviour explicitly.
    readTeamLocal: () => ({ createdByRt: true, joinedByRt: false, rtMayManageMembership: true }),
    forgeLogin: async () => "octocat",
    forgeToken: async () => null,
    readLocalSecret: async () => null,
    readAdminSecret: async () => null,
    warn: (m) => warnings.push(m),
    ...overrides,
  };
  return { seams, writeCalls: calls, warnings };
}

function probesWithRemote(remote: string, extraFiles: Record<string, string> = {}): ReturnType<typeof fakeProbes> {
  return fakeProbes({ home: HOME, files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(remote), ...TEAM_FILES, ...extraFiles } });
}

/** The same Mac with its org clone as `discoverOrgs` sees it, so a token kept on this Mac counts. */
function oneOrgProbesWithRemote(remote: string, fetch?: Probes["fetch"]): ReturnType<typeof fakeProbes> {
  return fakeProbes({ home: HOME, dirs: ONE_ORG.dirs, files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(remote), ...TEAM_FILES, ...ONE_ORG.files }, ...(fetch ? { fetch } : {}) });
}

const TEAM_FILES = {
  "/home/.mattstack/orgs/acme/mattstack/teams/widgets/settings.team.jsonc": "{}",
  "/home/.mattstack/orgs/acme/mattstack/teams/gadgets/settings.team.jsonc": "{}",
};

const REMOTE = "git@github.com:acme/widgets.git";

const ONE_ORG = orgClones(HOME, SLUG);
const ADMIN_FILE = orgToken("a");
const ADMIN_LOCAL = orgToken("b");
const MASTER = "the-relay-operators-own-token";

const CODE = "01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567-89ABC-DEFGH-JKMNP-QRSTV-WXYZ0-12345-6789A-BC";
const PLAIN = "0123456789ABCDEFGHJKMNPQRSTVWXYZ0123456789ABCDEFGHJKMNPQRSTVWXYZ0123456789ABC";

test("joinLinkBase defaults to mattstack.dev and honours RT_JOIN_BASE_URL", () => {
  expect(joinLinkBase({})).toBe("https://mattstack.dev/join");
  expect(joinLinkBase({ RT_JOIN_BASE_URL: "http://localhost:8788/join" })).toBe("http://localhost:8788/join");
});

test("the code rides in the fragment and nowhere else", () => {
  const link = joinLink("https://mattstack.dev/join", CODE);
  expect(link).toBe(`https://mattstack.dev/join#${CODE}`);
  expect(new URL(link).search).toBe("");
});

test("the fragment satisfies the landing page's own validator", () => {
  const fragment = new URL(joinLink("https://mattstack.dev/join", CODE)).hash.slice(1);
  const normalized = fragment.replace(/[\s-]/g, "").toUpperCase();
  expect(normalized).toHaveLength(77);
  expect(normalized).toBe(PLAIN);
  expect(/^[0-9A-HJKMNP-TV-Z]+$/.test(normalized)).toBe(true);
});

describe("pasteBlock", () => {
  test("leads with the link and keeps the deep link and the bare code", () => {
    const block = pasteBlock(CODE, { link: `https://mattstack.dev/join#${CODE}`, teamName: "Acme" });
    expect(block).toContain(`https://mattstack.dev/join#${CODE}`);
    expect(block).toContain(`mattstack://join/${CODE}`);
    expect(block).toContain(CODE);
    expect(block).toContain("Acme");
  });

  test("honors a custom download URL", () => {
    const block = pasteBlock("CODE", { link: "https://mattstack.dev/join#CODE", teamName: "Acme", downloadUrl: "https://example.test/download" });
    expect(block).toContain("https://example.test/download");
  });
});

describe("mintInvite", () => {
  test("rejects a handle outside the forge-username charset before touching anything", async () => {
    const p = fakeProbes({ home: HOME });
    const { seams } = baseSeams();
    const relay = fakeRelayClient();

    await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "bad handle!", teams: ["widgets"], now: NOW }, seams)).rejects.toThrow(UserActionableError);
    expect(relay.createCalls).toHaveLength(0);
  });

  test("throws no-team-remote when the team has no git remote configured", async () => {
    const p = fakeProbes({ home: HOME, files: { [`${HOME}/.mattstack/orgs/${SLUG}/mattstack/teams/widgets/settings.team.jsonc`]: "{}" } });
    const { seams } = baseSeams();
    const relay = fakeRelayClient();

    await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams)).rejects.toMatchObject({ code: "no-team-remote" });
  });

  test("posts only ciphertext to the relay — the pointer's plaintext AND the code's key never appear in the request", async () => {
    const remote = "git@github.com:acme-corp/secret-repo-name.git";
    const p = probesWithRemote(remote);
    const { seams } = baseSeams();
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(relay.createCalls).toHaveLength(1);
    const body = relay.createCalls[0]!.ciphertext;
    expect(body).not.toContain("github.com");
    expect(body).not.toContain("acme-corp");
    expect(body).not.toContain("secret-repo-name");
    expect(body).not.toContain(SLUG);

    const { key } = decodeCode(result.code);
    expect(body).not.toContain(Buffer.from(key).toString("base64"));
    expect(body).not.toContain(Buffer.from(key).toString("hex"));

    // base64 alphabet only — never raw JSON leaking through unsealed.
    expect(body).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  test("expiresAt is now + 7 days, ISO", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams();
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    const expected = new Date(NOW.getTime() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
    expect(result.expiresAt).toBe(expected);
    expect(relay.createCalls[0]!.expiresAt).toBe(expected);
  });

  test("an invite for an org this Mac does not read settings from is refused before anything is minted or written", async () => {
    const p = probesWithRemote(REMOTE);
    const relay = fakeRelayClient();
    const { seams, writeCalls } = baseSeams({ currentOrg: () => "zeta" });

    await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams)).rejects.toMatchObject({
      code: "org-not-current",
      next: "rt team invite zaphod --team zeta",
    });
    expect(writeCalls).toEqual([]);
    expect(relay.callOrder).toEqual([]);

    const none = baseSeams({ currentOrg: () => null });
    await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, none.seams)).rejects.toMatchObject({ code: "org-not-on-this-mac", next: "rt team join" });
  });

  test("appends the handle to mattstack.roster at org via the writeSetting seam", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams, writeCalls } = baseSeams();
    const relay = fakeRelayClient();

    await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(writeCalls).toEqual([
      { key: "mattstack.roster", value: [{ username: "zaphod", teams: ["widgets"] }], scope: "org", opts: undefined },
    ]);
  });

  test("does not re-add a handle already on the team's own roster", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams, writeCalls } = baseSeams({
      readTeamStore: () => ({ "mattstack.roster": [{ username: "zaphod", teams: ["widgets"] }] }),
    });
    const relay = fakeRelayClient();

    await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(writeCalls).toHaveLength(0);
  });

  test("addToRoster consults the org store's own roster, not the merged view `read` exposes", async () => {
    const p = probesWithRemote(REMOTE);
    // The merged view (`read`) claims zaphod is already on the roster; the org store's own roster says otherwise.
    const { seams, writeCalls } = baseSeams({
      read: fakeRead({
        "mattstack.integrations": { forge: { host: "github.com", provider: "github" } },
        "board.title": "Acme Team",
        "mattstack.roster": [{ username: "zaphod", teams: ["widgets"] }],
      }),
      readTeamStore: () => ({ "mattstack.roster": [] }),
    });
    const relay = fakeRelayClient();

    await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(writeCalls.map((c) => c.key)).toEqual(["mattstack.roster"]);
  });

  test("replace-on-mint creates the new invite before revoking the old one; a failed old-delete does not wedge the mint", async () => {
    const p = probesWithRemote(REMOTE, {
      "/home/.mattstack/rt/invites/acme.json": JSON.stringify({
        zaphod: { id: "1".repeat(32), creatorSecret: "old-secret", keyB64: "a2V5", expiresAt: "2030-01-01T00:00:00.000Z" },
      }),
    });
    const { seams, warnings } = baseSeams();
    const relay = fakeRelayClient({
      onDelete: () => {
        throw new UserActionableError("relay-error", "403 forbidden");
      },
    });

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(result.code).toBeTruthy();
    expect(relay.callOrder).toEqual(["create", "delete"]);
    expect(relay.deleteCalls).toEqual([{ id: "1".repeat(32), creatorSecret: "old-secret" }]);
    expect(warnings.some((w) => w.includes("could not revoke the previous"))).toBe(true);
  });

  test("a signed org's invite carries the inviting Mac's anchor", async () => {
    const anchor = { v: 1 as const, identity: { host: "github.com", path: "acme/team" }, branch: "main", mark: "a".repeat(40), scopes: { org: { manifestHash: "1".repeat(64), seq: 1 } } };
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams({ anchor: () => anchor });
    const relay = fakeRelayClient();
    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);
    const { idHex, key } = decodeCode(result.code);
    expect((await open(relay.createCalls[0]!.ciphertext, key, idHex)).anchor).toEqual(anchor);
  });

  test("a Mac that cannot vouch for a signed org makes no roster entry and no invite", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams, writeCalls } = baseSeams({
      anchor: () => {
        throw new UserActionableError("invite-not-anchored", "This Mac does not trust the org's signed data yet, so its invite could not vouch for it");
      },
    });
    const relay = fakeRelayClient();
    await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams)).rejects.toMatchObject({ code: "invite-not-anchored" });
    expect(writeCalls).toEqual([]);
    expect(relay.createCalls).toEqual([]);
  });

  test("the returned code decodes back to the relay-assigned id and opens the sealed pointer", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams();
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    const { idHex, key } = decodeCode(result.code);
    expect(idHex).toBe(relay.createCalls[0]!.id!);

    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer).toEqual({
      v: 2,
      username: "zaphod",
      teams: ["widgets"],
      team: SLUG,
      name: "Acme Team",
      remote: REMOTE,
      owner: "octocat",
      forge: "github.com",
      createdAt: NOW.toISOString(),
    });

    expect(result.pasteBlock).toContain("mattstack://join/");
    expect(result.link).toBe(`https://mattstack.dev/join#${result.code}`);
  });

  test("falls back to the slug as the pointer name when board.title is unset", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams({
      read: fakeRead({ "mattstack.integrations": { forge: { host: "github.com", provider: "github" } } }),
    });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    const { idHex, key } = decodeCode(result.code);
    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer.name).toBe(SLUG);
  });

  test("the org's admin-only file is read before this Mac's own secret", async () => {
    const fetchCalls: { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
    const p = fakeProbes({
      home: HOME,
      dirs: ONE_ORG.dirs,
      files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES, ...ONE_ORG.files },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return { status: 201, body: JSON.stringify({ username: "zaphod", token: "tok-9" }), headers: {} };
      },
    });
    const { seams } = baseSeams({
      readAdminSecret: async (org, key) => (org === SLUG && key === "switchboardAdminToken" ? ADMIN_FILE : null),
      readLocalSecret: async () => ADMIN_LOCAL,
    });

    const result = await mintInvite(p, fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(result.peering).toBe("embedded");
    expect(fetchCalls[0]!.init?.headers?.Authorization).toBe(`Bearer ${ADMIN_FILE}`);
  });

  test("a Mac that cannot open the admin-only file still uses its own secret", async () => {
    const fetchCalls: { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
    const p = fakeProbes({
      home: HOME,
      dirs: ONE_ORG.dirs,
      files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES, ...ONE_ORG.files },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return { status: 201, body: JSON.stringify({ username: "zaphod", token: "tok-9" }), headers: {} };
      },
    });
    const { seams } = baseSeams({ readAdminSecret: async () => null, readLocalSecret: async () => ADMIN_LOCAL });

    await mintInvite(p, fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(fetchCalls[0]!.init?.headers?.Authorization).toBe(`Bearer ${ADMIN_LOCAL}`);
  });

  test("an admin token on this Mac: mint registers the member's board on the built-in switchboard and seals only the token", async () => {
    const fetchCalls: { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
    const p = fakeProbes({
      home: HOME,
      dirs: ONE_ORG.dirs,
      files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES, ...ONE_ORG.files },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return { status: 201, body: JSON.stringify({ username: "zaphod", token: "tok-9" }), headers: {} };
      },
    });
    const { seams } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe(`${SWITCHBOARD_URL}/boards`);
    expect(fetchCalls[0]!.init?.headers?.Authorization).toBe(`Bearer ${ADMIN_LOCAL}`);
    expect(JSON.parse(fetchCalls[0]!.init?.body ?? "{}")).toEqual({ username: "zaphod" });
    const { idHex, key } = decodeCode(result.code);
    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer.switchboard).toEqual({ token: "tok-9" });
  });

  test("RT_SWITCHBOARD_URL steers the register to the override", async () => {
    const urls: string[] = [];
    const p = fakeProbes({
      home: HOME,
      env: { RT_SWITCHBOARD_URL: "http://127.0.0.1:7940" },
      dirs: ONE_ORG.dirs,
      files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES, ...ONE_ORG.files },
      fetch: async (url) => {
        urls.push(url);
        return { status: 201, body: JSON.stringify({ token: "tok-9" }), headers: {} };
      },
    });
    const { seams } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL });

    await mintInvite(p, fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(urls).toEqual(["http://127.0.0.1:7940/boards"]);
  });

  test("no admin token on this Mac: no register, no warning, and the pointer carries no switchboard", async () => {
    const p = oneOrgProbesWithRemote(REMOTE);
    const { seams, warnings } = baseSeams({ readLocalSecret: async () => null });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(p.calls.fetch).toHaveLength(0);
    const { idHex, key } = decodeCode(result.code);
    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer.switchboard).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test("a throwing readLocalSecret stays inside optional peering: the mint still succeeds, warned", async () => {
    const p = oneOrgProbesWithRemote(REMOTE);
    const { seams, warnings } = baseSeams({
      readLocalSecret: async () => {
        throw new Error("keychain sulking");
      },
    });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(result.code).toBeTruthy();
    expect(result.peering).toBe("missing");
    const { idHex, key } = decodeCode(result.code);
    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer.switchboard).toBeUndefined();
    expect(warnings).toContain("board peering: keychain sulking");
  });

  test("a failing switchboard register: the mint still succeeds without a sealed token, warned", async () => {
    const p = fakeProbes({
      home: HOME,
      dirs: ONE_ORG.dirs,
      files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES, ...ONE_ORG.files },
      fetch: async () => ({ status: 500, body: "", headers: {} }),
    });
    const { seams, warnings } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(result.code).toBeTruthy();
    const { idHex, key } = decodeCode(result.code);
    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer.switchboard).toBeUndefined();
    expect(warnings).toContain("board peering: the switchboard register answered 500");
  });

  describe("the result says whether board peering rode the invite", () => {
    const registered = () =>
      fakeProbes({
        home: HOME,
        dirs: ONE_ORG.dirs,
      files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES, ...ONE_ORG.files },
        fetch: async () => ({ status: 201, body: JSON.stringify({ username: "zaphod", token: "tok-9" }), headers: {} }),
      });
    const refused = () =>
      fakeProbes({
        home: HOME,
        dirs: ONE_ORG.dirs,
      files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES, ...ONE_ORG.files },
        fetch: async () => ({ status: 401, body: "", headers: {} }),
      });

    test("an embedded board token reports peering embedded, with no warning", async () => {
      const { seams } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL });

      const result = await mintInvite(registered(), fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

      expect(result.peering).toBe("embedded");
      expect(result.peeringWarning).toBeUndefined();
    });

    test("no admin token reports peering none", async () => {
      const { seams } = baseSeams();

      const result = await mintInvite(oneOrgProbesWithRemote(REMOTE), fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

      expect(result.peering).toBe("none");
      expect(result.peeringWarning).toBeUndefined();
    });

    test("a token that could not be minted reports peering missing, and the reason goes to the warning's log text", async () => {
      const { seams, warnings } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL });

      const result = await mintInvite(refused(), fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

      expect(result.peering).toBe("missing");
      expect(result.peeringWarning).toBe("This invite will not connect their board. Once it can, invite them again and have them join with the new invite.");
      expect(warnings).toContain("board peering: the switchboard register answered 401");
    });

    test("requirePeering refuses a token that could not be minted before anything reaches the relay", async () => {
      const { seams } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL });
      const relay = fakeRelayClient();

      const caught = await mintInvite(refused(), relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW, requirePeering: true }, seams).catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(UserActionableError);
      expect((caught as UserActionableError).code).toBe("peering-not-embedded");
      expect((caught as UserActionableError).log).toContain("the switchboard register answered 401");
      expect(relay.createCalls).toEqual([]);
    });

    for (const step of ["pull", "roster push"] as const) {
      test(`a ${step} that fails registers no board, so no board token is left unused`, async () => {
        const fail = async () => { throw new UserActionableError("org-changed-concurrently", "Someone else changed the org at the same time, so rt made no invite"); };
        const { seams } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL, ...(step === "pull" ? { pullOrg: fail } : { publishRoster: fail }) });
        const p = registered();

        await expect(mintInvite(p, fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams)).rejects.toBeInstanceOf(UserActionableError);

        expect(p.calls.fetch).toEqual([]);
      });
    }

    test("a 409 from register becomes the username-taken embed failure", async () => {
      const taken = () => oneOrgProbesWithRemote(REMOTE, async () => ({ status: 409, body: JSON.stringify({ error: "username-taken" }), headers: {} }));
      const { seams, warnings } = baseSeams({ readLocalSecret: async () => ADMIN_LOCAL });

      const result = await mintInvite(taken(), fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

      expect(result.peering).toBe("missing");
      expect(warnings).toContain("board peering: another org on the switchboard already has a board for zaphod");

      const relay = fakeRelayClient();
      const caught = await mintInvite(taken(), relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW, requirePeering: true }, seams).catch((err: unknown) => err);
      expect((caught as UserActionableError).code).toBe("peering-not-embedded");
      expect((caught as UserActionableError).log).toBe("another org on the switchboard already has a board for zaphod");
      expect(relay.createCalls).toEqual([]);
    });

    test("a local master is never sent", async () => {
      const p = oneOrgProbesWithRemote(REMOTE, async () => ({ status: 201, body: JSON.stringify({ token: "tok-9" }), headers: {} }));
      const { seams, warnings } = baseSeams({ readLocalSecret: async () => MASTER });

      const result = await mintInvite(p, fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

      expect(result.peering).toBe("none");
      expect(p.calls.fetch).toEqual([]);
      expect(warnings).toEqual([]);

      const withFile = oneOrgProbesWithRemote(REMOTE, async () => ({ status: 201, body: JSON.stringify({ token: "tok-9" }), headers: {} }));
      const fileSeams = baseSeams({ readLocalSecret: async () => MASTER, readAdminSecret: async () => ADMIN_FILE }).seams;
      expect((await mintInvite(withFile, fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, fileSeams)).peering).toBe("embedded");
      expect(withFile.calls.fetchInits.map((c) => c.init?.headers?.Authorization)).toEqual([`Bearer ${ADMIN_FILE}`]);
    });

    test("requirePeering refuses a Mac with no admin token before anything reaches the relay or the roster", async () => {
      const { seams, writeCalls } = baseSeams();
      const relay = fakeRelayClient();
      const p = oneOrgProbesWithRemote(REMOTE);

      const caught = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW, requirePeering: true }, seams).catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(UserActionableError);
      expect((caught as UserActionableError).code).toBe("peering-not-embedded");
      expect((caught as UserActionableError).why).toBe("This Mac does not hold the org's switchboard token, so it cannot register their board.");
      expect(relay.createCalls).toEqual([]);
      expect(writeCalls).toEqual([]);
      expect(p.calls.fetch).toEqual([]);
    });
  });

  test("derives forge host/provider from the remote when mattstack.integrations is unset", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams({ read: fakeRead({ "board.title": "Acme Team" }) });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    const { idHex, key } = decodeCode(result.code);
    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer.forge).toBe("github.com");
  });

  test("falls back to p.env.USER as owner when no forge login is available", async () => {
    const p = fakeProbes({ home: HOME, env: { USER: "localuser" }, files: { [GIT_CONFIG_PATH]: gitConfigWithRemote(REMOTE), ...TEAM_FILES } });
    const { seams } = baseSeams({ read: fakeRead({ "board.title": "Acme Team" }), forgeLogin: async () => null });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    const { idHex, key } = decodeCode(result.code);
    const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(pointer.owner).toBe("localuser");
  });

  test("surfaces forgeAccess and manualSteps from the grantRead seam", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams({
      grantRead: async () => ({ access: "manual", manualSteps: ["Open https://github.com/acme/widgets/settings/access", "Invite zaphod with Read"] }),
    });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(result.forgeAccess).toBe("manual");
    expect(result.manualSteps).toEqual(["Open https://github.com/acme/widgets/settings/access", "Invite zaphod with Read"]);
  });

  test("the forge token rt holds reaches the owner lookup and the grant, so a never-logged-in gh/glab still works", async () => {
    const p = probesWithRemote(REMOTE);
    const seen: { login: unknown; grant: unknown } = { login: undefined, grant: undefined };
    const { seams } = baseSeams({
      forgeToken: async (_p, remote) => (remote === REMOTE || remote === "https://github.com/mattstack/identity" ? "ghp-secret" : null),
      forgeLogin: async (_p, _provider, _host, token) => {
        seen.login = token;
        return "octocat";
      },
      grantRead: async (_p, _remote, _handle, token) => {
        seen.grant = token;
        return { access: "granted", manualSteps: [] };
      },
    });
    const relay = fakeRelayClient();

    await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(seen).toEqual({ login: "ghp-secret", grant: "ghp-secret" });
  });

  test("persists the mint record for later revoke/replace, 0600, BEFORE grantRead/addToRoster run", async () => {
    const p = probesWithRemote(REMOTE);
    const order: string[] = [];
    const { seams } = baseSeams({
      grantRead: async (probe, remote, handle) => {
        const records = readInviteRecords(probe, SLUG);
        expect(records[handle]).toBeDefined();
        order.push("grantRead-saw-record");
        return { access: "granted", manualSteps: [] };
      },
    });
    const relay = fakeRelayClient();

    const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(order).toEqual(["grantRead-saw-record"]);
    const records = readInviteRecords(p, SLUG);
    expect(records.zaphod?.id).toBe(relay.createCalls[0]!.id!);
    expect(records.zaphod?.expiresAt).toBe(result.expiresAt);
    expect(p.calls.modes["/home/.mattstack/rt/invites/acme.json"]).toBe(0o600);
  });

  test("a throwing roster write makes no invite or mint record", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams({
      writeSetting: (() => {
        throw new Error("malformed team store");
      }) as typeof setSetting,
    });
    const relay = fakeRelayClient();

    await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams)).rejects.toThrow();

    const records = readInviteRecords(p, SLUG);
    expect(records).toEqual({});
    expect(relay.createCalls).toEqual([]);
  });

  test("a failing record write throws, naming the invite id and code so it is recoverable by hand", async () => {
    const p = withThrowingWrite(probesWithRemote(REMOTE), "/rt/invites/", "disk full");
    const { seams } = baseSeams();
    const relay = fakeRelayClient();

    let caught: unknown;
    try {
      await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(UserActionableError);
    const err = caught as UserActionableError;
    expect(err.code).toBe("invite-record-write-failed");
    const code = err.message.split("Write its code down now: ")[1]!;
    expect(decodeCode(code).idHex).toBe(relay.createReturns[0]!.id);
    expect(err.log).toBeUndefined();
  });

  test("throws relay-id-mismatch if the relay does not honor the requested invite id", async () => {
    const p = probesWithRemote(REMOTE);
    const { seams } = baseSeams();
    const relay = fakeRelayClient({ createId: () => "f".repeat(32) });

    await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams)).rejects.toThrow(UserActionableError);
  });
});

// ─── membership permission (MAT-387) ─────────────────────────────────────────

describe("mintInvite: the GitLab token goes only to a confirmed host", () => {
  const UNCONFIRMED = "https://gitlab.evil.example/acme/widgets.git";
  const CONFIRMED = "https://gitlab.acme.internal/acme/widgets.git";

  function gitlabSeams(remote: string, confirmedHost: string | null, declaredHost?: string) {
    const host = declaredHost ?? new URL(remote).host;
    const touched: string[] = [];
    const { seams } = baseSeams({
      read: fakeRead({
        "mattstack.integrations": { forge: { host, provider: "gitlab" } },
        ...(confirmedHost ? { "rt.integrations": { forgeHost: confirmedHost } } : {}),
      }),
      forgeToken: async () => {
        touched.push("forgeToken");
        return "glpat-secret";
      },
      forgeLogin: async (_p, _provider, _host, token) => {
        touched.push(`forgeLogin:${token}`);
        return "octocat";
      },
      pullOrg: async () => {
        touched.push("pullOrg");
        return { dataBranch: null };
      },
      grantRead: async () => {
        touched.push("grantRead");
        return { access: "granted", manualSteps: [] };
      },
    });
    return { seams, touched };
  }

  test("an unconfirmed gitlab-shaped host is refused before rt reads or sends the token", async () => {
    const p = probesWithRemote(UNCONFIRMED);
    const { seams, touched } = gitlabSeams(UNCONFIRMED, null);
    const relay = fakeRelayClient();

    const err = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UserActionableError);
    expect((err as UserActionableError).code).toBe("forge-host-unconfirmed");
    expect((err as UserActionableError).message).toContain("gitlab.evil.example");
    expect(touched).toEqual([]);
    expect(relay.callOrder).toEqual([]);
    expect(p.calls.fetch).toEqual([]);
    expect(p.calls.exec).toEqual([]);
  });

  test("the confirmed host still gets the token", async () => {
    const p = probesWithRemote(CONFIRMED);
    const { seams, touched } = gitlabSeams(CONFIRMED, "gitlab.acme.internal");
    const relay = fakeRelayClient();

    await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);

    expect(touched).toContain("forgeLogin:glpat-secret");
  });

  for (const remote of ["https://gitlab.com/acme/widgets.git", "git@github.com:acme/widgets.git"]) {
    test(`a declared GitLab forge on an unconfirmed host is refused though the remote is ${remote}`, async () => {
      const p = probesWithRemote(remote);
      const { seams, touched } = gitlabSeams(remote, null, "gitlab.evil.example");
      const relay = fakeRelayClient();

      const err = await mintInvite(p, relay.client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams).catch((e: unknown) => e);

      expect((err as UserActionableError).code).toBe("forge-host-unconfirmed");
      expect((err as UserActionableError).message).toContain("gitlab.evil.example");
      expect(touched).toEqual([]);
      expect(p.calls.exec).toEqual([]);
    });
  }
});

describe("mintInvite: forge membership follows the latch", () => {
  test("the latch alone grants, on any org repo", async () => {
    const grantCalls: string[] = [];
    const { seams } = baseSeams({
      readTeamLocal: () => ({ createdByRt: false, joinedByRt: false, rtMayManageMembership: true }),
      grantRead: async (_p, _remote, handle) => {
        grantCalls.push(handle);
        return { access: "granted", manualSteps: [] };
      },
    });
    const result = await mintInvite(probesWithRemote(REMOTE), fakeRelayClient().client, { slug: SLUG, handle: "alice", teams: ["widgets"], now: NOW }, seams);
    expect(grantCalls).toEqual(["alice"]);
    expect(result.forgeAccess).toBe("granted");
  });

  test("without the latch it never calls the forge, and points at the latch and the forge's page", async () => {
    let called = false;
    const { seams } = baseSeams({
      readTeamLocal: () => ({ createdByRt: false, joinedByRt: false, rtMayManageMembership: false }),
      grantRead: async () => { called = true; return { access: "granted" as const, manualSteps: [] }; },
    });
    const result = await mintInvite(probesWithRemote(REMOTE), fakeRelayClient().client, { slug: SLUG, handle: "zaphod", teams: ["widgets"], now: NOW }, seams);
    expect(called).toBe(false);
    expect(result.forgeAccess).toBe("skipped");
    expect(result.manualSteps[0]).toContain("rt team manage-membership on --team acme");
    expect(result.manualSteps).toContain("Open https://github.com/acme/widgets/settings/access");
  });

  // The invite must still be usable: declining to grant is not a failure to mint.
  test("the invite is still minted and returned when rt cannot grant", async () => {
    const { seams } = baseSeams({ readTeamLocal: () => ({ createdByRt: false, joinedByRt: false, rtMayManageMembership: false }) });
    const relay = fakeRelayClient();
    const result = await mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "alice", teams: ["widgets"], now: NOW }, seams);
    expect(relay.createCalls.length).toBe(1);
    expect(result.code.length).toBeGreaterThan(0);
  });
});

describe("joinLinkBase refuses a base the code could be intercepted on", () => {
  test("plain http on a public host is refused, since the page reading the fragment could be replaced in transit", () => {
    expect(() => joinLinkBase({ RT_JOIN_BASE_URL: "http://mattstack.example/join" })).toThrow(/https/);
  });

  test("http on loopback is allowed, which is where the harness serves its fixture", () => {
    expect(joinLinkBase({ RT_JOIN_BASE_URL: "http://localhost:8788/join" })).toBe("http://localhost:8788/join");
    expect(joinLinkBase({ RT_JOIN_BASE_URL: "http://127.0.0.1:8788/join" })).toBe("http://127.0.0.1:8788/join");
  });

  test("a refused base that carries credentials is redacted before it reaches the log", () => {
    const secret = "hunter2-invented";
    let caught: unknown;
    try {
      joinLinkBase({ RT_JOIN_BASE_URL: `http://someone:${secret}@mattstack.example/join` });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserActionableError);
    const actionable = caught as UserActionableError;
    expect(actionable.code).toBe("invalid-join-base");
    expect(actionable.log ?? "").not.toContain(secret);
    expect(actionable.log ?? "").toContain("mattstack.example/join");
  });

  test("a value that is not a url at all is refused rather than pasted into a link", () => {
    expect(() => joinLinkBase({ RT_JOIN_BASE_URL: "mattstack.example/join" })).toThrow(/https/);
  });
});

  describe("teams", () => {
    test("the pointer carries the invited username and the teams, at version 2", async () => {
      const p = probesWithRemote(REMOTE);
      const relay = fakeRelayClient();
      const { seams } = baseSeams();
      const result = await mintInvite(p, relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets", "gadgets"], now: NOW }, seams);
      const { idHex, key } = decodeCode(result.code);
      const pointer = await open(relay.createCalls[0]!.ciphertext, key, idHex);
      expect(pointer).toMatchObject({ v: 2, team: "acme", username: "dev2", teams: ["widgets", "gadgets"] });
    });

    test("a new roster entry carries the teams, first team first, written at org scope", async () => {
      const { seams, writeCalls } = baseSeams();
      await mintInvite(probesWithRemote(REMOTE), fakeRelayClient().client, { slug: SLUG, handle: "dev2", teams: ["widgets", "gadgets"], now: NOW }, seams);
      expect(writeCalls).toEqual([{ key: "mattstack.roster", value: [{ username: "dev2", teams: ["widgets", "gadgets"] }], scope: "org", opts: undefined }]);
    });

    test("re-inviting someone already on the roster adds the new teams after their own and keeps their first team", async () => {
      const { seams, writeCalls } = baseSeams({ readTeamStore: () => ({ "mattstack.roster": [{ username: "Dev2", name: "D", teams: ["gadgets"] }] }) });
      await mintInvite(probesWithRemote(REMOTE), fakeRelayClient().client, { slug: SLUG, handle: "dev2", teams: ["widgets", "gadgets"], now: NOW }, seams);
      expect(writeCalls[0]!.value).toEqual([{ username: "Dev2", name: "D", teams: ["gadgets", "widgets"] }]);
    });

    test("an invite with no team, or a team name that is not a folder name, is refused before anything is minted", async () => {
      const relay = fakeRelayClient();
      const { seams } = baseSeams();
      await expect(mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: [], now: NOW }, seams)).rejects.toMatchObject({ code: "invite-needs-team" });
      await expect(mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["../x"], now: NOW }, seams)).rejects.toMatchObject({ code: "bad-team-name" });
      expect(relay.createCalls).toEqual([]);
    });

    test("the org is pulled, then the roster entry is written and pushed, all before the invite exists", async () => {
      const relay = fakeRelayClient();
      const order: string[] = [];
      const { seams } = baseSeams({
        pullOrg: async () => { order.push("pull"); return { dataBranch: null }; },
        readTeamStore: () => { order.push("read roster"); return { "mattstack.roster": [] }; },
        writeSetting: (() => { order.push("write roster"); }) as unknown as MintInviteSeams["writeSetting"],
        publishRoster: async (_p, slug, handle) => { order.push(`publish ${slug} ${handle}, invites so far: ${relay.createCalls.length}`); },
      });
      await mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams);
      expect(order).toEqual(["pull", "read roster", "write roster", "publish acme dev2, invites so far: 0"]);
      expect(relay.createCalls.length).toBe(1);
    });

    test("a pull that fails makes no invite and writes no roster", async () => {
      const relay = fakeRelayClient();
      const { seams, writeCalls } = baseSeams({ pullOrg: async () => { throw new Error("could not resolve host"); } });
      await expect(mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams)).rejects.toMatchObject({
        code: "org-not-current",
        message: "rt could not bring the org repo up to date, so it made no invite",
        why: "could not resolve host",
      });
      expect(writeCalls).toEqual([]);
      expect(relay.createCalls).toEqual([]);
    });

    test("a pull that clashes with someone else's change keeps its own plain refusal", async () => {
      const relay = fakeRelayClient();
      const clash = new UserActionableError("org-changed-concurrently", "Someone else changed the org at the same time, so rt made no invite", {}, { next: "git pull" });
      const { seams, writeCalls } = baseSeams({ pullOrg: async () => { throw clash; } });
      await expect(mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams)).rejects.toBe(clash);
      expect(writeCalls).toEqual([]);
      expect(relay.createCalls).toEqual([]);
    });

    test("a re-invite whose entry needs no change still pushes: an earlier write may never have left this Mac", async () => {
      let pushed = 0;
      const { seams, writeCalls } = baseSeams({
        readTeamStore: () => ({ "mattstack.roster": [{ username: "dev2", teams: ["widgets"] }] }),
        publishRoster: async () => { pushed++; },
      });
      await mintInvite(probesWithRemote(REMOTE), fakeRelayClient().client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams);
      expect(writeCalls).toEqual([]);
      expect(pushed).toBe(1);
    });

    test("a push that fails makes no invite, and says what to do", async () => {
      const relay = fakeRelayClient();
      const { seams } = baseSeams({ publishRoster: async () => { throw new UserActionableError("push-denied", "The org repo refused the push"); } });
      await expect(mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams)).rejects.toMatchObject({
        code: "roster-not-published",
        message: "rt could not push dev2's roster entry, so it made no invite",
        why: "The org repo refused the push. Pull any change someone else pushed and settle any clash, publish, then invite again.",
        next: "git -C /home/.mattstack/orgs/acme pull --rebase --autostash origin main",
        thenRun: "rt team publish --team acme",
      });
      expect(relay.createCalls).toEqual([]);
    });

    test("a team with no folder in the org is refused", async () => {
      const relay = fakeRelayClient();
      const { seams } = baseSeams();
      const p = probesWithRemote(REMOTE, { "/home/.mattstack/orgs/acme/mattstack/teams/widgets/settings.team.jsonc": "{}" });
      await expect(mintInvite(p, relay.client, { slug: SLUG, handle: "dev2", teams: ["sprockets"], now: NOW }, seams)).rejects.toMatchObject({ code: "no-such-team" });
      expect(relay.createCalls).toEqual([]);
    });
  });

/** The checked pull's fetch of origin, not the main pointer's scratch fetch of the remote URL. */
const orgFetch = (argv: string[]) => argv.includes("fetch") && argv.includes("origin");

describe("real invite git seams", () => {
  for (const [forge, remote, host, token] of [
    ["GitHub", "https://github.com/acme/widgets.git", "github.com", "tok_rt"],
    ["GitLab", "https://gitlab.com/acme/mattstack-team-acme.git", "gitlab.com", "glpat_fake"],
  ] as const) {
    test(`a known org on ${forge} fetches for the checked pull, naming rt git credential`, async () => {
      const seen: { argv: string[]; env?: Record<string, string> }[] = [];
      const p = probesWithRemote(remote);
      p.exec = async (argv, opts) => { seen.push({ argv, env: opts?.env }); return { code: 0, stdout: argv.includes("symbolic-ref") ? "main\n" : "", stderr: "" }; };
      // The fake clone has no git behind it, so the checked pull stops after the fetch.
      await realMintInviteSeams().pullOrg(p, SLUG, remote, token).catch(() => undefined);
      expect(seen.map((call) => call.argv)).toContainEqual(["git", "rev-parse", "--verify", "-q", "refs/remotes/origin/main"]);
      const pull = seen.find((call) => orgFetch(call.argv))!;
      expect(pull.argv.slice(-4)).toEqual(["fetch", "-q", "origin", "main"]);
      expect(rtHelperHost(pull.argv)).toBe(host);
      expect(JSON.stringify(seen.map((call) => call.argv))).not.toContain(token);
      expect(pull.env).toMatchObject({ GIT_TERMINAL_PROMPT: "0" });
      expectNoToken(pull.env, token);
    });
  }

  test("a pull with no token leaves git on its own credentials", async () => {
    const seen: string[][] = [];
    const p = probesWithRemote("https://github.com/acme/widgets.git");
    p.exec = async (argv) => { seen.push(argv); return { code: 0, stdout: argv.includes("symbolic-ref") ? "main\n" : "", stderr: "" }; };
    await realMintInviteSeams().pullOrg(p, SLUG, "https://github.com/acme/widgets.git", null).catch(() => undefined);
    expect(rtHelperHost(seen.find(orgFetch)!)).toBeNull();
  });

  test("a clone on another branch is refused before anything is pulled, since joiners clone main", async () => {
    const p = probesWithRemote(REMOTE);
    p.exec = async (argv) => { p.calls.exec.push(argv); return argv.includes("symbolic-ref") ? { code: 0, stdout: "org-trial\n", stderr: "" } : { code: 0, stdout: "", stderr: "" }; };
    await expect(realMintInviteSeams().pullOrg(p, SLUG, REMOTE, null)).rejects.toMatchObject({
      code: "invite-off-main",
      message: "Your copy of the org is on org-trial, so rt made no invite",
      next: "git -C /home/.mattstack/orgs/acme switch main",
    });
    expect(p.calls.exec.some((argv) => orgFetch(argv) || argv.includes("pull"))).toBe(false);
  });

  test("a clone with no branch checked out is refused before anything is pulled or written", async () => {
    const p = probesWithRemote(REMOTE);
    p.exec = async (argv) => { p.calls.exec.push(argv); return argv.includes("symbolic-ref") ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" }; };
    await expect(realMintInviteSeams().pullOrg(p, SLUG, REMOTE, null)).rejects.toMatchObject({ code: "org-detached" });
    expect(p.calls.exec.some((argv) => orgFetch(argv) || argv.includes("pull"))).toBe(false);
  });

  test("a never-published org has nothing to pull", async () => {
    const p = probesWithRemote(REMOTE);
    p.exec = async (argv) => {
      p.calls.exec.push(argv);
      if (argv.includes("symbolic-ref")) return { code: 0, stdout: "main\n", stderr: "" };
      if (argv.includes("fetch")) return { code: 128, stdout: "", stderr: "fatal: couldn't find remote ref main" };
      return argv.includes("rev-parse") ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" };
    };
    await realMintInviteSeams().pullOrg(p, SLUG, REMOTE, null);
    expect(p.calls.exec).toContainEqual(["git", "rev-parse", "--verify", "-q", "refs/remotes/origin/main"]);
    expect(p.calls.exec.some((argv) => orgFetch(argv) || argv.includes("pull"))).toBe(false);
  });

  test("a never-published org part way through a merge is refused, not pulled onto", async () => {
    const p = probesWithRemote(REMOTE, { "/home/.mattstack/orgs/acme/.git/MERGE_HEAD": "" });
    p.exec = async (argv) => {
      p.calls.exec.push(argv);
      if (argv.includes("--git-path")) return { code: 0, stdout: `.git/${argv.at(-1)}\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    await expect(realMintInviteSeams().pullOrg(p, SLUG, REMOTE, null)).rejects.toMatchObject({ code: "org-mid-merge" });
  });

  test("failed pulls redact urls before mint turns them into a visible reason", async () => {
    const p = probesWithRemote(REMOTE);
    p.exec = async (argv) => argv.includes("fetch") ? { code: 1, stdout: "", stderr: "fatal: https://user:private-token@github.com/acme/widgets.git refused" } : { code: 0, stdout: "", stderr: "" };
    const err = await realMintInviteSeams().pullOrg(p, SLUG, REMOTE, null).catch((err: Error) => err);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("private-token");
  });

  for (const [state, marker] of [["rebase", "rebase-merge"], ["rebase", "rebase-apply"], ["merge", "MERGE_HEAD"]] as const) {
    test(`a ${state} already in progress (${marker}) is refused before any pull and left alone`, async () => {
      const p = probesWithRemote(REMOTE, { [`/home/.mattstack/orgs/acme/.git/${marker}`]: "" });
      const seen: string[][] = [];
      p.exec = async (argv) => {
        seen.push(argv);
        if (argv.includes("--git-path")) return { code: 0, stdout: `.git/${argv.at(-1)}\n`, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      };
      await expect(realMintInviteSeams().pullOrg(p, SLUG, REMOTE, null)).rejects.toMatchObject({
        code: `org-mid-${state}`,
        message: `Your copy of the org is part way through a git ${state}, so rt made no invite`,
        next: "git -C /home/.mattstack/orgs/acme status",
      });
      expect(seen.some((argv) => orgFetch(argv) || argv.includes("pull") || argv.includes("--abort"))).toBe(false);
    });
  }
});

describe("a rebase someone else started in the org clone", () => {
  test("is refused before the pull and kept exactly as it was", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "rt-invite-busy-")));
    const env = { ...childEnv(), HOME: home, GIT_AUTHOR_NAME: "dev1", GIT_AUTHOR_EMAIL: "dev1@example.com", GIT_COMMITTER_NAME: "dev1", GIT_COMMITTER_EMAIL: "dev1@example.com", GIT_CONFIG_NOSYSTEM: "1" };
    const run = (cwd: string, args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    const git = (cwd: string, args: string[]) => {
      const res = run(cwd, args);
      expect(res.exitCode).toBe(0);
      return res.stdout.toString();
    };
    try {
      const remote = join(home, "remote.git");
      const other = join(home, "other");
      const dir = join(home, ".mattstack", "orgs", "acme");
      git(home, ["init", "--bare", "-b", "main", remote]);
      git(home, ["clone", remote, other]);
      writeFileSync(join(other, "notes.txt"), "original\n");
      git(other, ["add", "--", "notes.txt"]);
      git(other, ["commit", "-m", "fixture"]);
      git(other, ["push", "origin", "main"]);
      mkdirSync(join(home, ".mattstack", "orgs"), { recursive: true });
      git(home, ["clone", remote, dir]);

      writeFileSync(join(other, "notes.txt"), "theirs\n");
      git(other, ["commit", "-am", "their edit"]);
      git(other, ["push", "origin", "main"]);

      writeFileSync(join(dir, "notes.txt"), "mine\n");
      git(dir, ["commit", "-am", "my edit"]);
      git(dir, ["fetch", "origin"]);
      expect(run(dir, ["rebase", "origin/main"]).exitCode).not.toBe(0);
      writeFileSync(join(dir, "notes.txt"), "half resolved\n");
      const rebaseDir = join(dir, ".git", "rebase-merge");
      expect(existsSync(rebaseDir)).toBe(true);
      const headName = readFileSync(join(rebaseDir, "head-name"), "utf8");
      const head = git(dir, ["rev-parse", "HEAD"]);

      const p = { ...createRealProbes(), home, env };
      const seen: string[][] = [];
      p.exec = async (argv, opts) => {
        seen.push(argv);
        const res = Bun.spawnSync(argv, { cwd: opts?.cwd, env: { ...env, ...opts?.env }, stdout: "pipe", stderr: "pipe" });
        return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
      };
      const err = await realMintInviteSeams().pullOrg(p, "acme", remote, null).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserActionableError);
      expect(err).toMatchObject({ code: "org-mid-rebase", next: `git -C ${dir} status` });
      expect(seen.some((argv) => orgFetch(argv) || argv.includes("pull") || argv.includes("--abort"))).toBe(false);

      expect(readFileSync(join(rebaseDir, "head-name"), "utf8")).toBe(headName);
      expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
      expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("half resolved\n");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("a pull that conflicts with another admin's roster change", () => {
  test("puts the clone back where it was and refuses in plain words", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "rt-invite-pull-")));
    const env = { ...childEnv(), HOME: home, GIT_AUTHOR_NAME: "dev1", GIT_AUTHOR_EMAIL: "dev1@example.com", GIT_COMMITTER_NAME: "dev1", GIT_COMMITTER_EMAIL: "dev1@example.com", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (cwd: string, args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
      expect(res.exitCode).toBe(0);
      return res.stdout.toString();
    };
    const roster = (names: string[]) => JSON.stringify({ "mattstack.org": { admins: ["dev1", "dev2"], teams: {} }, "mattstack.roster": names.map((username) => ({ username, teams: ["widgets"] })) });
    const store = join("mattstack", "org", "settings.org.jsonc");
    try {
      const remote = join(home, "remote.git");
      const other = join(home, "other");
      const dir = join(home, ".mattstack", "orgs", "acme");
      git(home, ["init", "--bare", "-b", "main", remote]);
      git(home, ["clone", remote, other]);
      mkdirSync(join(other, "mattstack", "org"), { recursive: true });
      writeFileSync(join(other, store), roster(["dev1", "dev2"]));
      writeFileSync(join(other, "notes.txt"), "original\n");
      git(other, ["add", "--", store, "notes.txt"]);
      git(other, ["commit", "-m", "fixture"]);
      git(other, ["push", "origin", "main"]);
      mkdirSync(join(home, ".mattstack", "orgs"), { recursive: true });
      git(home, ["clone", remote, dir]);

      writeFileSync(join(other, store), roster(["dev1", "dev2", "dev3"]));
      git(other, ["commit", "-am", "team: invite dev3"]);
      git(other, ["push", "origin", "main"]);

      const local = roster(["dev1", "dev2", "dev4"]);
      writeFileSync(join(dir, store), local);
      git(dir, ["commit", "-am", "team: invite dev4"]);
      writeFileSync(join(dir, "notes.txt"), "uncommitted\n");
      const head = git(dir, ["rev-parse", "HEAD"]);

      const p = { ...createRealProbes(), home, env };
      p.exec = async (argv, opts) => {
        const res = Bun.spawnSync(argv, { cwd: opts?.cwd, env: { ...env, ...opts?.env }, stdout: "pipe", stderr: "pipe" });
        return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
      };
      const err = await realMintInviteSeams().pullOrg(p, "acme", remote, null).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserActionableError);
      expect(err).toMatchObject({ code: "org-changed-concurrently", message: "Someone else changed the org at the same time, so rt made no invite", next: `git -C ${dir} pull --rebase --autostash origin main`, thenRun: "rt team publish --team acme" });
      expect((err as UserActionableError).why).toBe("rt put your copy of the org back as it was. Pull their change and settle any clash, publish, then invite again.");

      expect(existsSync(join(dir, ".git", "rebase-merge"))).toBe(false);
      expect(existsSync(join(dir, ".git", "rebase-apply"))).toBe(false);
      expect(git(dir, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("main");
      expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
      expect(readFileSync(join(dir, store), "utf8")).toBe(local);
      expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("uncommitted\n");
      expect(git(dir, ["stash", "list"])).toBe("");
      expect(git(dir, ["status", "--porcelain"])).toBe(" M notes.txt\n");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("a fast-forward that would overwrite uncommitted edits is refused in rt's words, and the edits stay", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "rt-invite-pull-")));
    const env = { ...childEnv(), HOME: home, GIT_AUTHOR_NAME: "dev1", GIT_AUTHOR_EMAIL: "dev1@example.com", GIT_COMMITTER_NAME: "dev1", GIT_COMMITTER_EMAIL: "dev1@example.com", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (cwd: string, args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
      expect(res.exitCode).toBe(0);
      return res.stdout.toString();
    };
    const roster = (names: string[]) => JSON.stringify({ "mattstack.org": { admins: ["dev1", "dev2"], teams: {} }, "mattstack.roster": names.map((username) => ({ username, teams: ["widgets"] })) });
    const store = join("mattstack", "org", "settings.org.jsonc");
    try {
      const remote = join(home, "remote.git");
      const other = join(home, "other");
      const dir = join(home, ".mattstack", "orgs", "acme");
      git(home, ["init", "--bare", "-b", "main", remote]);
      git(home, ["clone", remote, other]);
      mkdirSync(join(other, "mattstack", "org"), { recursive: true });
      writeFileSync(join(other, store), roster(["dev1", "dev2"]));
      writeFileSync(join(other, "notes.txt"), "original\n");
      git(other, ["add", "--", store, "notes.txt"]);
      git(other, ["commit", "-m", "fixture"]);
      git(other, ["push", "origin", "main"]);
      mkdirSync(join(home, ".mattstack", "orgs"), { recursive: true });
      git(home, ["clone", remote, dir]);

      writeFileSync(join(other, store), roster(["dev1", "dev2", "dev3"]));
      git(other, ["commit", "-am", "team: invite dev3"]);
      git(other, ["push", "origin", "main"]);

      const local = roster(["dev1", "dev2", "dev4"]);
      writeFileSync(join(dir, store), local);
      const head = git(dir, ["rev-parse", "HEAD"]);

      const p = { ...createRealProbes(), home, env };
      p.exec = async (argv, opts) => {
        const res = Bun.spawnSync(argv, { cwd: opts?.cwd, env: { ...env, ...opts?.env }, stdout: "pipe", stderr: "pipe" });
        return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
      };
      const err = await realMintInviteSeams().pullOrg(p, "acme", remote, null).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserActionableError);
      expect(err).toMatchObject({ code: "org-pull-refused", message: "rt could not bring your copy of the org up to date, so it made no invite" });
      expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
      expect(readFileSync(join(dir, store), "utf8")).toBe(local);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("a stopped rebase that will not abort says how to undo it by hand", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "rt-invite-pull-")));
    const env = { ...childEnv(), HOME: home, GIT_AUTHOR_NAME: "dev1", GIT_AUTHOR_EMAIL: "dev1@example.com", GIT_COMMITTER_NAME: "dev1", GIT_COMMITTER_EMAIL: "dev1@example.com", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (cwd: string, args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
      expect(res.exitCode).toBe(0);
      return res.stdout.toString();
    };
    const roster = (names: string[]) => JSON.stringify({ "mattstack.org": { admins: ["dev1", "dev2"], teams: {} }, "mattstack.roster": names.map((username) => ({ username, teams: ["widgets"] })) });
    const store = join("mattstack", "org", "settings.org.jsonc");
    try {
      const remote = join(home, "remote.git");
      const other = join(home, "other");
      const dir = join(home, ".mattstack", "orgs", "acme");
      git(home, ["init", "--bare", "-b", "main", remote]);
      git(home, ["clone", remote, other]);
      mkdirSync(join(other, "mattstack", "org"), { recursive: true });
      writeFileSync(join(other, store), roster(["dev1", "dev2"]));
      writeFileSync(join(other, "notes.txt"), "original\n");
      git(other, ["add", "--", store, "notes.txt"]);
      git(other, ["commit", "-m", "fixture"]);
      git(other, ["push", "origin", "main"]);
      mkdirSync(join(home, ".mattstack", "orgs"), { recursive: true });
      git(home, ["clone", remote, dir]);

      writeFileSync(join(other, store), roster(["dev1", "dev2", "dev3"]));
      git(other, ["commit", "-am", "team: invite dev3"]);
      git(other, ["push", "origin", "main"]);

      const local = roster(["dev1", "dev2", "dev4"]);
      writeFileSync(join(dir, store), local);
      git(dir, ["commit", "-am", "team: invite dev4"]);
      writeFileSync(join(dir, "notes.txt"), "uncommitted\n");
      const head = git(dir, ["rev-parse", "HEAD"]);

      const p = { ...createRealProbes(), home, env };
      p.exec = async (argv, opts) => {
        if (argv.includes("rebase") && argv.includes("--abort")) return { code: 128, stdout: "", stderr: "fatal: could not abort" };
        const res = Bun.spawnSync(argv, { cwd: opts?.cwd, env: { ...env, ...opts?.env }, stdout: "pipe", stderr: "pipe" });
        return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
      };
      const err = await realMintInviteSeams().pullOrg(p, "acme", remote, null).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserActionableError);
      expect(err).toMatchObject({ code: "org-mid-rebase", next: `git -C ${dir} rebase --abort` });
      expect(existsSync(join(dir, ".git", "rebase-merge")) || existsSync(join(dir, ".git", "rebase-apply"))).toBe(true);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("roster publication in an existing clone", () => {
  for (const mode of ["changed", "unchanged", "add-fails", "commit-fails"] as const) {
    test(`${mode}: only the org store is committed and unrelated staged bytes survive`, async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), "rt-invite-index-")));
      const dir = join(home, ".mattstack", "orgs", "acme");
      mkdirSync(join(dir, "mattstack", "org"), { recursive: true });
      const env = { ...childEnv(), HOME: home, GIT_AUTHOR_NAME: "dev1", GIT_AUTHOR_EMAIL: "dev1@example.com", GIT_COMMITTER_NAME: "dev1", GIT_COMMITTER_EMAIL: "dev1@example.com", GIT_CONFIG_NOSYSTEM: "1" };
      const run = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
        expect(res.exitCode).toBe(0);
        return res.stdout.toString();
      };
      try {
        run(["init", "-b", "main"]);
        const file = join(dir, "mattstack", "org", "settings.org.jsonc");
        writeFileSync(file, JSON.stringify({ "mattstack.org": { admins: ["dev1"], teams: {} }, "mattstack.roster": [] }));
        writeFileSync(join(dir, "unrelated.txt"), "original\n");
        run(["add", "--", "mattstack/org/settings.org.jsonc", "unrelated.txt"]);
        run(["commit", "-m", "fixture"]);
        const head = run(["rev-parse", "HEAD"]);
        writeFileSync(join(dir, "unrelated.txt"), "staged\n");
        run(["add", "--", "unrelated.txt"]);
        writeFileSync(join(dir, "unrelated.txt"), "working\n");
        const staged = run(["diff", "--cached", "--binary", "--", "unrelated.txt"]);
        if (mode !== "unchanged") writeFileSync(file, JSON.stringify({ "mattstack.org": { admins: ["dev1"], teams: {} }, "mattstack.roster": [{ username: "dev2", teams: ["widgets"] }] }));
        const local = teamLocalPath(home, "acme");
        mkdirSync(join(local, ".."), { recursive: true });
        writeFileSync(local, JSON.stringify({ forgeUsername: "dev1" }));
        const p = { ...createRealProbes(), home, env };
        const realExec: Probes["exec"] = async (argv, opts) => {
          const res = Bun.spawnSync(argv, { cwd: opts?.cwd, env: { ...env, ...opts?.env }, stdout: "pipe", stderr: "pipe" });
          return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
        };
        let pushes = 0;
        p.exec = async (argv, opts) => {
          if (argv.includes("get-url")) return { code: 0, stdout: `${REMOTE}\n`, stderr: "" };
          if (argv.includes("ls-remote")) return { code: 0, stdout: `${head.trim()}\trefs/heads/main\n`, stderr: "" };
          if (argv.includes("push")) { pushes++; return { code: 0, stdout: "", stderr: "" }; }
          if (argv[1] === (mode === "add-fails" ? "add" : mode === "commit-fails" ? "commit" : "")) return { code: 1, stdout: "", stderr: "fixture denied" };
          return realExec(argv, opts);
        };
        const result = realMintInviteSeams().publishRoster(p, "acme", "dev2", REMOTE, null);
        if (mode === "add-fails" || mode === "commit-fails") {
          await expect(result).rejects.toMatchObject({ code: mode === "add-fails" ? "git-add-failed" : "git-commit-failed" });
          expect(pushes).toBe(0);
          expect(run(["rev-parse", "HEAD"])).toBe(head);
        } else {
          await result;
          expect(pushes).toBe(1);
          if (mode === "changed") expect(run(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).trim()).toBe("mattstack/org/settings.org.jsonc");
          else expect(run(["rev-parse", "HEAD"])).toBe(head);
        }
        expect(run(["diff", "--cached", "--binary", "--", "unrelated.txt"])).toBe(staged);
        expect(run(["show", ":unrelated.txt"])).toBe("staged\n");
        expect(p.readFile(join(dir, "unrelated.txt"))).toBe("working\n");
        expect(run(["show", "HEAD:unrelated.txt"])).toBe("original\n");
      } finally { rmSync(home, { recursive: true, force: true }); }
    });
  }
});

describe("invite and main's pointer", () => {
  test("seals the data branch pullOrg found into the invite", async () => {
    const relay = fakeRelayClient();
    const { seams } = baseSeams({ pullOrg: async () => ({ dataBranch: "mattstack" }) });
    const result = await mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams);
    const { idHex, key } = decodeCode(result.code);
    const opened = await open(relay.createCalls[0]!.ciphertext, key, idHex);
    expect(opened.dataBranch).toBe("mattstack");
  });

  test("an org whose data lives on main seals no data branch", async () => {
    const relay = fakeRelayClient();
    const { seams } = baseSeams();
    const result = await mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams);
    const { idHex, key } = decodeCode(result.code);
    expect(await open(relay.createCalls[0]!.ciphertext, key, idHex)).not.toHaveProperty("dataBranch");
  });

  test("a failed publish names the data branch to pull", async () => {
    const relay = fakeRelayClient();
    const { seams } = baseSeams({
      pullOrg: async () => ({ dataBranch: "mattstack" }),
      publishRoster: async () => { throw new UserActionableError("push-denied", "The org repo refused the push"); },
    });
    await expect(mintInvite(probesWithRemote(REMOTE), relay.client, { slug: SLUG, handle: "dev2", teams: ["widgets"], now: NOW }, seams)).rejects.toMatchObject({
      code: "roster-not-published",
      next: "git -C /home/.mattstack/orgs/acme pull --rebase --autostash origin mattstack",
    });
  });
});

describe("real invite seams against main's pointer", () => {
  afterEach(() => cleanupOrgWorlds());

  test("a clone on the data branch pulls it and reports the branch", async () => {
    const w = dataBranchWorld();
    w.pointMainAtData();
    expect(await realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null)).toEqual({ dataBranch: "mattstack" });
  });

  test("a clone on main is refused once main points at a data branch", async () => {
    const w = dataBranchWorld();
    w.pointMainAtData();
    w.git("checkout", "-q", "main");
    await expect(realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null)).rejects.toMatchObject({
      code: "invite-off-main",
      message: "Your copy of the org is on main, so rt made no invite",
      why: "The people you invite clone mattstack. Switch to it to invite.",
      next: "rt team branch use mattstack",
    });
  });

  for (const at of ["root", "both", "folder"] as const) {
    const where = at === "root" ? "only the root pointer" : at === "both" ? "both pointer files" : "only the old folder pointer";
    test(`with ${where} on main and no team record, a clone on the data branch invites from its own marker`, async () => {
      const w = dataBranchWorld();
      w.pointMainAtData(at);
      expect(await realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null)).toEqual({ dataBranch: "mattstack" });
    });

    test(`with ${where} on main, a clone on main whose own marker names no data branch is refused toward the pointer's`, async () => {
      const w = dataBranchWorld();
      w.pointMainAtData(at);
      w.git("checkout", "-q", "main");
      await expect(realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null)).rejects.toMatchObject({ code: "invite-off-main", next: "rt team branch use mattstack" });
    });
  }

  test("the team record's data branch decides, without reading main", async () => {
    const w = dataBranchWorld();
    updateTeamLocal(w.p, SLUG, { dataBranch: "mattstack" });
    w.atOrigin("update-ref", "-d", "refs/heads/main");
    expect(await realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null)).toEqual({ dataBranch: "mattstack" });
  });

  test("a trial branch this Mac recorded, whose own marker names the trial, is refused, since main's pointer decides", async () => {
    const w = dataBranchWorld();
    w.pointMainAtData();
    w.git("checkout", "-q", "-b", "mattstack-trial");
    writeFileSync(join(w.root, "mattstack", "mattstack.jsonc"), `${JSON.stringify({ role: "org", org: "acme", layout: 4, dataBranch: "mattstack-trial" })}\n`);
    w.git("commit", "-q", "-am", "trial marker");
    updateTeamLocal(w.p, SLUG, { trialBranch: "mattstack-trial" });
    const err = await realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "invite-off-main",
      message: "Your copy of the org is on mattstack-trial, so rt made no invite",
      why: "The people you invite clone mattstack. Switch to it to invite.",
      next: "rt team branch use mattstack",
    });
  });

  test("an org with no pointer on main keeps the rule: invite only from main", async () => {
    const w = layout3World();
    w.git("checkout", "-q", "-b", "mattstack");
    expect(await realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null).catch((e: unknown) => e)).toMatchObject({
      code: "invite-off-main",
      message: "Your copy of the org is on mattstack, so rt made no invite",
      next: `git -C ${w.root} switch main`,
    });
    w.git("checkout", "-q", "main");
    expect(await realMintInviteSeams().pullOrg(w.p, SLUG, w.remote, null)).toEqual({ dataBranch: null });
  });

  test("a main it cannot read is a failure, never a fall back to main", async () => {
    const p = probesWithRemote(REMOTE);
    p.exec = async (argv) => {
      if (argv.includes("symbolic-ref")) return { code: 0, stdout: "main\n", stderr: "" };
      if (argv.includes("fetch")) return { code: 128, stdout: "", stderr: "fatal: unable to access https://github.com/acme/widgets.git: could not resolve host" };
      return { code: 0, stdout: "", stderr: "" };
    };
    await expect(realMintInviteSeams().pullOrg(p, SLUG, REMOTE, null)).rejects.toMatchObject({ code: "main-pointer-unreadable" });
  });
});

import { describe, test, expect, spyOn } from "bun:test";
import { join as pathJoin } from "path";
import * as ui from "../../lib/ui/out.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { teamJoin, type TeamDeps } from "../team.ts";
import { fakeProbes as baseFakeProbes } from "../../lib/setup/__tests__/fakes.ts";
import type { AgeExecResult, AgeKeySeam } from "../../lib/home/age-key.ts";
import { encodeCode, seal } from "../../lib/team/invite-crypto.ts";
import { SWITCHBOARD_URL } from "../../packages/rt-client/src/switchboard.ts";
import type { JoinRedeemSeams } from "../../lib/team/join.ts";
import type { InvitePointer } from "../../lib/setup/intent.ts";
import type { Probes } from "../../lib/setup/probes.ts";
import type { SettingsReader } from "../../lib/setup/team-settings.ts";
import { orgToken } from "../../lib/team/__tests__/org-token-fixtures.ts";
import { brand } from "../../packages/brand/src/index.ts";

const HOME = "/home/x";
const ORG_TOKEN = orgToken("a");
const ID_HEX = "0102030405060708090a0b0c0d0e0f10";
const KEY = new Uint8Array(32).fill(7);
const CODE = encodeCode(ID_HEX, KEY);
const REMOTE = "git@github.com:acme/widgets.git";

const POINTER: InvitePointer = {
  v: 2, username: "dev2", teams: ["widgets"],
  team: "acme",
  name: "Acme",
  remote: REMOTE,
  owner: "matt",
  forge: "github.com",
  createdAt: "2026-08-01T00:00:00.000Z",
};

function fakeProbes(opts: Parameters<typeof baseFakeProbes>[0] = {}): ReturnType<typeof baseFakeProbes> {
  const home = opts?.home ?? HOME;
  return baseFakeProbes({ ...opts, files: { [`${home}/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc`]: JSON.stringify({ "mattstack.roster": [{ username: "dev2", teams: ["widgets"] }] }), ...opts?.files } });
}

const FAKE_PUBLIC_KEY = "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";

class FakeAgeKeySeam implements AgeKeySeam {
  async run(cmd: string[]): Promise<AgeExecResult> {
    if (cmd[1] === "find-generic-password") return { code: 0, stdout: "AGE-SECRET-KEY-1QQQ\n", stderr: "" };
    if (cmd[0] === "age-keygen" && cmd[1] === "-y") return { code: 0, stdout: `${FAKE_PUBLIC_KEY}\n`, stderr: "" };
    throw new Error(`FakeAgeKeySeam: unexpected call ${cmd.join(" ")}`);
  }
}

/** A locked/unreadable keychain — distinct from "absent" (which mints instead). */
class FakeAgeKeySeamLocked implements AgeKeySeam {
  async run(): Promise<AgeExecResult> {
    return { code: 1, stdout: "", stderr: "keychain locked" };
  }
}

function fakeRead(values: Record<string, unknown> = {}): SettingsReader {
  return <T>(key: string): T | undefined => values[key] as T | undefined;
}

/**
 * Explicit fakes for every redeem-side seam `teamJoin` doesn't own directly
 * (`read`/`readAdminSecret`/`forgeLogin`) — routed through `TeamDeps.joinRedeemSeams`
 * so this suite's outcomes depend on what a test configures, never on
 * whatever the isolated test HOME happens to have (or not have) configured
 * for `mattstack.integrations`.
 */
function fakeJoinRedeemSeams(overrides: Partial<JoinRedeemSeams> = {}): JoinRedeemSeams {
  return {
    ageKeySeam: new FakeAgeKeySeam(),
    read: fakeRead(),
    readAdminSecret: async () => null,
    readLocalSecret: async () => null,
    forgeLogin: async () => "dev2",
    forgeToken: async () => null,
    localStoreReady: async () => true,
    writeLocalSecret: async () => {},
    writeUserSetting: () => {},
    warn: () => {},
    ...overrides,
  };
}

/** Every git call succeeds, and main holds a layout 3 marker, so a join naming no branch clones main. */
function layout3Main(argv: string[]): { code: number; stdout: string; stderr: string } {
  return argv.includes("show") && argv.some((a) => a.startsWith("FETCH_HEAD:")) ? { code: 0, stdout: `{"role":"org","org":"acme","layout":3}`, stderr: "" } : { code: 0, stdout: "", stderr: "" };
}

function baseDeps(overrides: Partial<TeamDeps> = {}): TeamDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    probes: fakeProbes({ home: HOME, exec: layout3Main }),
    print: (s: string) => lines.push(s),
    ageKeySeam: new FakeAgeKeySeam(),
    readCode: async () => CODE,
    joinRedeemSeams: fakeJoinRedeemSeams(),
    lines,
    ...overrides,
  };
}

/** Every exit path calls the real `process.exit` (via `exitUserError`, or directly for `JoinKeyExchangeError`), never `deps.exit` — spying is mandatory here or an un-mocked `process.exit` kills the whole test run silently. */
async function runExpectingProcessExit(fn: () => Promise<void>): Promise<number | undefined> {
  const exitSpy = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("process.exit sentinel");
  });
  try {
    await fn();
    return undefined;
  } catch {
    return exitSpy.mock.calls.at(-1)?.[0] as number | undefined;
  } finally {
    exitSpy.mockRestore();
  }
}

function relayFetch(): Probes["fetch"] {
  return async (url) => {
    if (url.endsWith(`/v1/invites/${ID_HEX}`)) {
      const ciphertext = await seal(POINTER, KEY, ID_HEX);
      return { status: 200, body: JSON.stringify({ ciphertext }), headers: {} };
    }
    if (url.endsWith(`/v1/invites/${ID_HEX}/redeem`)) return { status: 200, body: "", headers: {} };
    if (url.endsWith(`/v1/invites/${ID_HEX}/reply`)) return { status: 200, body: "", headers: {} };
    return { status: 404, body: "", headers: {} };
  };
}

describe("teamJoin", () => {
  test("an older invite exits 2 with invite-outdated and writes no intent", async () => {
    const probes = fakeProbes({
      home: HOME,
      fetch: async () => ({ status: 200, body: JSON.stringify({ ciphertext: await seal({ ...POINTER, v: 1 } as unknown as InvitePointer, KEY, ID_HEX) }), headers: {} }),
    });
    const deps = baseDeps({ probes });

    const code = await runExpectingProcessExit(() => teamJoin(["--dry-run", "--json"], {}, deps));

    expect(code).toBe(2);
    expect(JSON.parse(deps.lines[0]!).error).toMatchObject({ code: "invite-outdated", message: `That invite was made by an older ${brand.displayName}. Ask for a new invite.` });
    expect(probes.calls.writes[pathJoin(HOME, ".mattstack", "rt", "setup-intent.json")]).toBeUndefined();
    expect(probes.calls.exec).toEqual([]);
  });

  test("an invite code passed as an argument exits 2 with code-on-argv, before touching the relay", async () => {
    const fetchCalls: string[] = [];
    const deps = baseDeps({
      probes: fakeProbes({ home: HOME, fetch: async (url) => (fetchCalls.push(url), { status: 404, body: "", headers: {} }) }),
    });

    const code = await runExpectingProcessExit(() => teamJoin(["ABC", "--json"], {}, deps));

    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("code-on-argv");
    expect(body.error.message).toBe("rt never takes an invite code as an argument");
    expect(fetchCalls).toHaveLength(0);
    // The code the CLI would have refused is never in the code-on-argv envelope.
    expect(deps.lines[0]).not.toContain(CODE);
  });

  test("a second team exits 2 with team-already-set-up in the envelope", async () => {
    const teams = pathJoin(HOME, ".mattstack", "orgs");
    const deps = baseDeps({
      probes: fakeProbes({
        home: HOME,
        fetch: relayFetch(),
        exec: () => ({ code: 0, stdout: "", stderr: "" }),
        dirs: { [teams]: ["globex"] },
        files: { [pathJoin(teams, "globex", "mattstack", "org", "settings.org.jsonc")]: "{}" },
      }),
    });

    const code = await runExpectingProcessExit(() => teamJoin(["--json"], {}, deps));

    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("team-already-set-up");
    expect(body.error.message).toBe(`This Mac is already set up for the globex team, and ${brand.displayName} supports one team per machine today`);
  });

  test("a code on argv is refused, not failed", async () => {
    const deps = baseDeps();
    const io = captureOut();
    ui.__test__.setHuman(() => false);
    try {
      const code = await runExpectingProcessExit(() => teamJoin(["ABC"], {}, deps));
      expect(code).toBe(2);
      expect(deps.lines).toEqual([]);
      expect(io.stderr()).toBe(
        "[refused] rt never takes an invite code as an argument\n  why: It would land in your shell history. Run the join on its own and paste the code when it asks.\n  next: rt team join\n",
      );
    } finally {
      io.restore();
    }
  });

  const staleMarker = { [`${HOME}/.mattstack/orgs/acme/mattstack/mattstack.jsonc`]: `{ "role": "org", "org": "globex" }` };

  test("an invite naming the org by an old name is refused, not failed", async () => {
    const deps = baseDeps({ probes: fakeProbes({ home: HOME, fetch: relayFetch(), exec: layout3Main, files: staleMarker }) });
    const io = captureOut();
    ui.__test__.setHuman(() => false);
    try {
      const code = await runExpectingProcessExit(() => teamJoin([], {}, deps));
      expect(code).toBe(2);
      expect(io.stderr()).toStartWith("[refused] This invite names the org by an old name; ask for a fresh one\n  why: The org was renamed after this invite was made; a fresh invite from your admin joins it.\n");
    } finally {
      io.restore();
    }
  });

  test("--json carries invite-stale in the usual error envelope", async () => {
    const deps = baseDeps({ probes: fakeProbes({ home: HOME, fetch: relayFetch(), exec: layout3Main, files: staleMarker }) });
    const code = await runExpectingProcessExit(() => teamJoin(["--json"], {}, deps));
    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("invite-stale");
    expect(body.error.message).toBe("This invite names the org by an old name; ask for a fresh one");
  });

  test("--dry-run --json prints the exact contract envelope for an accessible invite", async () => {
    const deps = baseDeps({ probes: fakeProbes({ home: HOME, fetch: relayFetch(), exec: layout3Main }) });

    await teamJoin(["--dry-run", "--json"], {}, deps);

    expect(deps.lines).toHaveLength(1);
    const { at, ...body } = JSON.parse(deps.lines[0]!);
    expect(typeof at).toBe("string");
    expect(body).toEqual({
      contract: 1,
      team: { slug: "acme", name: "Acme", owner: "matt" },
      teams: ["widgets"],
      access: "ok",
      peering: "idle",
      message: "Joining Acme, owned by matt.",
      intent: "written",
    });
    // The stdout envelope never carries the raw code back, either.
    expect(deps.lines[0]).not.toContain(CODE);
  });

  test("--dry-run, denied access: human output carries the message, no URL or git output", async () => {
    const deps = baseDeps({
      probes: fakeProbes({
        home: HOME,
        fetch: relayFetch(),
        exec: () => ({ code: 128, stdout: "", stderr: "fatal: Authentication failed for 'https://github.com/acme/widgets.git/'" }),
      }),
    });

    const io = captureOut();
    ui.__test__.setHuman(() => false);
    try {
      await teamJoin(["--dry-run"], {}, deps);
      expect(io.lines()).toHaveLength(2);
      expect(io.lines()[1]).toBe("teams: widgets");
      expect(io.lines()[0]).toStartWith("[needs you] ");
      expect(io.lines()[0]).toContain("Ask matt or your org admin");
      expect(io.lines()[0]).not.toContain("http");
      expect(deps.lines).toEqual([]);
    } finally {
      io.restore();
    }
  });

  test("--dry-run rejects a hostile ext:: remote before any exec call, exit 2 invite-malformed", async () => {
    const probes = fakeProbes({
      home: HOME,
      fetch: async () => ({ status: 200, body: JSON.stringify({ ciphertext: await seal({ ...POINTER, remote: "ext::sh -c id" }, KEY, ID_HEX) }), headers: {} }),
    });
    const deps = baseDeps({ probes });

    const code = await runExpectingProcessExit(() => teamJoin(["--dry-run", "--json"], {}, deps));

    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("invite-malformed");
    expect(probes.calls.exec).toHaveLength(0);
  });

  /** Drives defaultReadCode itself (no deps.readCode override) via a stdin JSON body, the way the CLI actually receives a pasted invite. */
  function withStdinCode(code: string) {
    return () => new Response(JSON.stringify({ code })).body!;
  }

  test("--dry-run --json: a pasted deep link reaches joinDryRun as the normalized bare code", async () => {
    const probes = fakeProbes({ home: HOME, fetch: relayFetch(), exec: layout3Main });
    const deps = baseDeps({ probes, readCode: undefined });
    const stdinSpy = spyOn(Bun.stdin, "stream").mockImplementation(withStdinCode(`mattstack://join/${CODE}`));

    try {
      await teamJoin(["--dry-run", "--json"], {}, deps);
    } finally {
      stdinSpy.mockRestore();
    }

    expect(probes.calls.fetch.some((url) => url.endsWith(`/v1/invites/${ID_HEX}`))).toBe(true);
  });

  test("--dry-run --json: an unrecognized string reaches joinDryRun untouched", async () => {
    const deps = baseDeps({ readCode: undefined });
    const stdinSpy = spyOn(Bun.stdin, "stream").mockImplementation(withStdinCode("nope"));

    let code: number | undefined;
    try {
      code = await runExpectingProcessExit(() => teamJoin(["--dry-run", "--json"], {}, deps));
    } finally {
      stdinSpy.mockRestore();
    }

    // decodeCode's wrong-length error is unchanged whether or not
    // extractInviteCode recognized the input.
    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("invite-malformed");
    expect(body.error.message).toBe("That invite code is the wrong length");
  });

  test("redeem: clones, redeems, and prints the exact contract envelope on success", async () => {
    const probes = fakeProbes({
      home: HOME,
      fetch: relayFetch(),
      exec: (argv) => {
        if (argv[0] === "git" && argv[1] === "clone") return { code: 0, stdout: "", stderr: "" };
        return layout3Main(argv);
      },
    });
    const deps = baseDeps({ probes });

    await teamJoin(["--json"], {}, deps);

    const { at, ...body } = JSON.parse(deps.lines[0]!);
    expect(typeof at).toBe("string");
    expect(body).toEqual({ contract: 1, team: { slug: "acme", name: "Acme", owner: "matt" }, teams: ["widgets"], access: "ok", peering: "idle", message: "Joined Acme, owned by matt.", intent: "written" });

    const dir = pathJoin(HOME, ".mattstack", "orgs", "acme");
    expect(probes.calls.exec).toContainEqual(["git", "clone", "--sparse", "--no-tags", REMOTE, dir]);
  });

  test("redeem: an org token in the org's admin-only file, explicitly faked via TeamDeps, peering applied", async () => {
    const fetchCalls: string[] = [];
    const probes = fakeProbes({
      home: HOME,
      fetch: async (url, init) => {
        fetchCalls.push(url);
        if (url.endsWith("/boards")) return { status: 201, body: JSON.stringify({ username: "zaphod", token: "tok-1" }), headers: {} };
        return relayFetch()(url, init);
      },
      exec: layout3Main,
    });
    const secretWrites: { key: string; value: string }[] = [];
    const deps = baseDeps({
      probes,
      joinRedeemSeams: fakeJoinRedeemSeams({
        readAdminSecret: async () => ORG_TOKEN,
        writeLocalSecret: async (key, value) => {
          secretWrites.push({ key, value });
        },
      }),
    });

    await teamJoin(["--json"], {}, deps);

    const body = JSON.parse(deps.lines[0]!);
    expect(body.peering).toBe("applied");
    expect(fetchCalls).toContain(`${SWITCHBOARD_URL}/boards`);
    expect(secretWrites).toEqual([{ key: "switchboardToken", value: "tok-1" }]);
  });

  test("redeem success clears the saved setup intent", async () => {
    const intentPath = pathJoin(HOME, ".mattstack", "rt", "setup-intent.json");
    const probes = fakeProbes({ home: HOME, exec: layout3Main, fetch: relayFetch(), files: { [intentPath]: "{}" } });
    const deps = baseDeps({ probes });

    await teamJoin(["--json"], {}, deps);

    expect(probes.calls.removed).toContain(intentPath);
  });

  test("a relay failure during redeem exits 0 with access:unreachable, never 2", async () => {
    const probes = fakeProbes({
      home: HOME,
      exec: layout3Main,
      fetch: async (url, init) => {
        if (url.endsWith(`/v1/invites/${ID_HEX}/redeem`)) return { status: 503, body: "", headers: {} };
        return relayFetch()(url, init);
      },
    });
    const deps = baseDeps({ probes });
    const exitSpy = spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit sentinel — should not fire");
    });

    try {
      await teamJoin(["--json"], {}, deps);
    } finally {
      exitSpy.mockRestore();
    }

    expect(exitSpy).not.toHaveBeenCalled();
    const body = JSON.parse(deps.lines[0]!);
    expect(body.access).toBe("unreachable");
  });

  test("a keychain failure after clone+redeem is user-actionable — exit 2 with a decodable envelope, a distinct code keeping it from reading as a dead invite", async () => {
    const probes = fakeProbes({ home: HOME, fetch: relayFetch(), exec: layout3Main });
    const deps = baseDeps({ probes, ageKeySeam: new FakeAgeKeySeamLocked() });

    const code = await runExpectingProcessExit(() => teamJoin(["--json"], {}, deps));

    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("age-key-unavailable");
    expect(body.error.message).toContain("You joined Acme");
  });

  test("a board token that cannot be stored after the redeem exits 2 with its own code, telling the user a plain rerun finishes", async () => {
    const probes = fakeProbes({
      home: HOME,
      fetch: async (url, init) => {
        if (url.endsWith("/boards")) return { status: 201, body: JSON.stringify({ username: "zaphod", token: "tok-1" }), headers: {} };
        return relayFetch()(url, init);
      },
      exec: layout3Main,
    });
    const deps = baseDeps({
      probes,
      joinRedeemSeams: fakeJoinRedeemSeams({
        readAdminSecret: async () => ORG_TOKEN,
        writeLocalSecret: async () => {
          throw new Error("sops: no matching creation rules");
        },
      }),
    });

    const code = await runExpectingProcessExit(() => teamJoin(["--json"], {}, deps));

    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("peering-store-failed");
    expect(body.error.message).toContain("you do not need a new code");
  });

  test("a keychain failure in human mode prints a clean one-liner, not a raw stack", async () => {
    const probes = fakeProbes({ home: HOME, fetch: relayFetch(), exec: layout3Main });
    const deps = baseDeps({ probes, ageKeySeam: new FakeAgeKeySeamLocked() });
    const io = captureOut();
    ui.__test__.setHuman(() => false);
    try {
      const code = await runExpectingProcessExit(() => teamJoin([], {}, deps));
      expect(code).toBe(2);
      expect(deps.lines).toEqual([]);
      expect(io.stderr()).not.toContain("[failed]");
      expect(io.stderr().split("\n")[0]!.length).toBeGreaterThan(0);
      expect(io.stderr()).toContain("keychain");
      expect(io.stderr()).not.toContain("\n    at ");
    } finally {
      io.restore();
    }
  });

  test("an undeterminable forge login exits 2, does not seal a guessed identity, and never redeems the invite (N1/R-T18-e)", async () => {
    const urls: string[] = [];
    const probes = fakeProbes({
      home: HOME,
      fetch: async (url, init) => {
        urls.push(url);
        return relayFetch()(url, init);
      },
      exec: layout3Main,
    });
    const deps = baseDeps({ probes, joinRedeemSeams: fakeJoinRedeemSeams({ forgeLogin: async () => null }) });

    const code = await runExpectingProcessExit(() => teamJoin(["--json"], {}, deps));

    expect(code).toBe(2);
    const body = JSON.parse(deps.lines[0]!);
    expect(body.error.code).toBe("forge-login-unknown");
    expect(body.error.message).toContain("has not been used yet");
    expect(urls.some((u) => u.endsWith("/redeem"))).toBe(false);
    const dir = pathJoin(HOME, ".mattstack", "orgs", "acme");
    expect(probes.calls.exec).toContainEqual(["git", "clone", "--sparse", "--no-tags", REMOTE, dir]);
  });
});

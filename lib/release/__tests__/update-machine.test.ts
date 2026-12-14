import { describe, expect, test } from "bun:test";
import { UserActionableError } from "../../errors.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertDevAppRef, deckVersionAtTag, parseManagedDeckApps, runDevAppRebuild, runUpdateMachine, type UpdateMachineSeams } from "../update-machine.ts";
import { brand, checkoutBrand, type Brand } from "../../../packages/brand/src/index.ts";
import { fixtureBrand } from "../../../packages/brand/test/fixture.ts";

const ok = (stdout = "", exitCode = 0) => Promise.resolve({ stdout, stderr: "", exitCode });
const fail = (stderr = "boom", exitCode = 1) => Promise.resolve({ stdout: "", stderr, exitCode });

const PROD_BUNDLE = brand.bundleName("prod");
const DEV_BUNDLE = brand.bundleName("dev");
// A checkout with no brand file predates every rename, so the dev bundle it builds carries the first name.
const legacyBrand = checkoutBrand(null);

const RELEASED_SHA = "abc123def456abc123def456abc123def456abc";
const RELEASED_SHORT = RELEASED_SHA.slice(0, 9);
const TAG = "v2.11.0";
const START = new Date("2026-09-18T12:00:00.000Z");
const DEV_DECK = `/Applications/${DEV_BUNDLE}/Contents/Helpers/deck`;
const PROD_DECK = `/Applications/${PROD_BUNDLE}/Contents/Helpers/deck`;
// open hands its own environment to the app, so the relaunch clears it first.
const OPEN_DEV_APP = `/usr/bin/env -i /usr/bin/open /Applications/${DEV_BUNDLE}`;
const isOpen = (c: string) => c.startsWith("open") || c.startsWith("/usr/bin/env -i /usr/bin/open");

/** deck's own row format (apps/deck/src/cli/commands.ts): name, port, health, owner. */
function deckListTable(rtApps: string[]): string {
  const row = (name: string, port: number, owner: string) => `${name.padEnd(24)} ${String(port).padEnd(6)} ${"up".padEnd(5)} ${owner}`;
  const rows = [row("training", 11000, "user"), row("deck", 7940, "deck"), ...rtApps.map((name, i) => row(name, 11001 + i, "rt"))];
  return `${rows.join("\n")}\n`;
}

interface Options {
  /** The brand the seams look up names in; the live one when absent. */
  brand?: Brand;
  branch?: string;
  /** What `ls -1` lists at the DMG's mount point. */
  dmgApps?: string[];
  /** The app bundles `test -d` finds on disk. */
  installedApps?: string[];
  /** What `ls -1` lists in the dev clone's rt-tray folder after build.sh. */
  builtDevApps?: string[];
  /** The served app whose manifest build exits nonzero. */
  buildFails?: string;
  /** Each root-URL probe of an app takes the next status; the last one repeats. Omitted apps answer 200. */
  rootStatus?: Record<string, string[]>;
  announceOk?: boolean;
  /** The announce fails this many times before it succeeds (the daemon still coming back from the dev app's relaunch). */
  announceFailures?: number;
  cloneExit?: number;
  checkoutExit?: number;
  fetchDepsExit?: number;
  buildExit?: number;
  killExit?: number;
  /** kill exits nonzero AND the pid is already gone (a genuine race with the process's own exit), not a real failure. */
  killRaceExit?: number;
  openExit?: number;
  shaMismatch?: boolean;
  attachExit?: number;
  attachNoMountPoint?: boolean;
  prodMvExit?: number;
  prodDittoExit?: number;
  devDittoExit?: number;
  daemonRestartExit?: number;
  pullExit?: number;
  deckRestartManagedExit?: number;
  deckListExit?: number;
  deckListGarbage?: boolean;
  downloadThrows?: boolean;
  /** The disk image the release's SHA256SUMS lists. */
  sumsDmg?: string;
  /** deck's registry.json `apps.<name>.dev.workingDirectory`, keyed by app name; an app left out reads as unregistered. Omitted entirely means the registry file is unreadable. */
  registry?: Record<string, string>;
  /** The version `git show <tag>:apps/deck/package.json` reports; defaults to the same 3.4.0 `deckVersion` defaults to, so an unrelated test stays green without opting in. */
  deckPackageAtTag?: string;
  /** `fresh`: pid actually cycles on the broad `deck restart --managed`. `recovers` (default true): a targeted `deck restart <name>` retry cycles the pid when the broad restart didn't. */
  managed?: { name: string; fresh: boolean; recovers?: boolean; psUnparseable?: boolean; psTime?: "before" | "after"; settleAfterChecks?: number }[];
  /** The apps `deck live --json` names; omitted means the deck has no `live` verb (an older deck) and the call fails. */
  live?: string[];
  daemonSourceRev?: string | null;
  /** What GitHub's compare API reports for <released sha>...<daemon rev>; omitted means the call is unhandled and fails. */
  compareStatus?: string;
  /** What compare reports for <daemon rev>...main; defaults to "ahead" (main contains the rev). */
  mainStatus?: string;
  deckVersion?: string;
  prodVersion?: string;
  devPidsBefore?: number[];
  devPidsAfter?: number[];
  /** Fails one exact command string. `failExactOccurrence` (1-indexed) targets a repeat of the same command; omit to fail every occurrence. */
  failExactCmd?: string;
  failExactCode?: number;
  failExactOccurrence?: number;
  notaryMissing?: boolean;
  /** Each notarytool history call takes the next reply; the last one repeats. */
  notaryReplies?: { stderr: string; exitCode: number }[];
  publishUploadExit?: number;
}

/** Real `launchctl print` has no start-time field: top-level state/pid, tab-indented, nested sub-sections repeat their own "state = active" lines. */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The real `ps -o lstart=` shape ("Thu Sep 18 09:00:00 2026") carries no zone, so
// parsePsStartTime's new Date(str) parses it in whatever timezone the runner is
// in. Building this string from START's UTC components (rather than a
// hand-written date, and rather than Date#toString's zone-bearing format) keeps
// the numbers deterministic; the full day of separation from START absorbs any
// zone the runner's parser applies, so "before"/"after" the marker stays true
// everywhere real timezones exist.
function lstartStyle(d: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}
const OLD_PS_TIME = lstartStyle(new Date(START.getTime() - 24 * 60 * 60 * 1000));
const NEW_PS_TIME = lstartStyle(new Date(START.getTime() + 24 * 60 * 60 * 1000));

/** The real hdiutil attach -plist shape, captured against a throwaway dmg
 *  (never a mattstack artifact): one entity per partition, each with its own
 *  dev-entry, and a mount-point only on the one actually mounted. Real entity
 *  order is filesystem-dependent (this fixture's HFS+ order happens to list
 *  the whole-disk GUID_partition_scheme entity last; APFS lists it first) --
 *  parseAttachPlist doesn't depend on the order, since any dev-entry in the
 *  attachment is a valid detach target for the whole thing. */
function attachPlistXml(mountPoint: string | null): string {
  const mountKey = mountPoint ? `\t\t\t<key>mount-point</key>\n\t\t\t<string>${mountPoint}</string>\n` : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>system-entities</key>\n\t<array>\n` +
    `\t\t<dict>\n\t\t\t<key>content-hint</key>\n\t\t\t<string>Apple_HFS</string>\n\t\t\t<key>dev-entry</key>\n\t\t\t<string>/dev/disk14s1</string>\n` +
    mountKey +
    `\t\t</dict>\n` +
    `\t\t<dict>\n\t\t\t<key>content-hint</key>\n\t\t\t<string>GUID_partition_scheme</string>\n\t\t\t<key>dev-entry</key>\n\t\t\t<string>/dev/disk14</string>\n\t\t\t<key>potentially-mountable</key>\n\t\t\t<false/>\n\t\t</dict>\n\t</array>\n</dict>\n</plist>\n`
  );
}

/** The real `rt daemon status --json` shape: `data.identity.sourceRev`, not a top-level `.commit`. */
function daemonStatusJson(sourceRev: string | null | undefined): string {
  return JSON.stringify({ ok: true, state: "running", data: { identity: { flavor: "dev", version: "2.11.0", sourceRev: sourceRev ?? null }, pid: 4242 } });
}

/** deck's registry.json shape: `{ version, apps: { <name>: { dev: { workingDirectory } } } }`. */
function registryJson(registry: Record<string, string> | undefined): string | null {
  if (!registry) return null;
  const apps = Object.fromEntries(Object.entries(registry).map(([name, dir]) => [name, { dev: { workingDirectory: dir } }]));
  return JSON.stringify({ version: 1, apps });
}

/** The ports and dev commands the served apps' mattstack.deck.json files declare; deck's own manifest has no build and no port. */
const SERVED_PORTS: Record<string, number> = { board: 11006, console: 11001, chat: 11002, boxscore: 11005 };
function manifestJson(app: string): string {
  const port = SERVED_PORTS[app];
  return JSON.stringify(port ? { dev: { start: "bun src/server.ts", build: "bun run build", deploy: "bun run deploy" }, port } : { dev: { deploy: "bun run deploy" } });
}

/** A seam set representing a fully healthy machine: every leg succeeds cleanly. */
function fakeSeams(opts: Options = {}): {
  seams: UpdateMachineSeams & { calls: string[][]; deckBin: string };
  calls: string[];
  execOpts: { cmd: string; opts?: { env?: Record<string, string> } }[];
} {
  const calls: string[] = [];
  let notaryCalls = 0;
  const execOpts: { cmd: string; opts?: { env?: Record<string, string> } }[] = [];
  const rawCalls: string[][] = [];
  const managed = opts.managed ?? [{ name: "board", fresh: true }, { name: "chat", fresh: true }];
  const pids = new Map(managed.map((m, i) => [m.name, 1000 + i]));
  let devPids = opts.devPidsBefore ?? [111];
  const devPidsAfter = opts.devPidsAfter ?? [222];
  let announceFailuresLeft = opts.announceFailures ?? 0;
  const deckBin = (opts.devPidsBefore ?? [111]).length > 0 ? DEV_DECK : PROD_DECK;
  let failExactSeen = 0;
  const psChecks = new Map<string, number>();
  const rootProbes = new Map<string, number>();

  const seams: UpdateMachineSeams & { calls: string[][]; deckBin: string } = {
    repoRoot: "/repo",
    sharedCheckoutPath: "/Users/x/Documents/GitHub/repo-tools",
    workDir: "/work",
    uid: 501,
    brand: opts.brand,
    isTTY: true,
    calls: rawCalls,
    deckBin,
    exec: (argv, execOptions) => {
      const cmd = argv.join(" ");
      calls.push(cmd);
      rawCalls.push([...argv]);
      execOpts.push({ cmd, opts: execOptions });
      if (opts.failExactCmd && cmd === opts.failExactCmd) {
        failExactSeen++;
        if (!opts.failExactOccurrence || failExactSeen === opts.failExactOccurrence) return fail("injected failure", opts.failExactCode ?? 1);
      }
      if (cmd.startsWith(`gh api repos/${brand.repoSlug}/releases/latest`)) return ok(`${TAG}\n`);
      if (cmd.startsWith(`gh api repos/${brand.repoSlug}/commits/`)) return ok(`${RELEASED_SHA}\n`);
      if (cmd.startsWith(`gh api repos/${brand.repoSlug}/compare/`) && cmd.includes("...main ")) return ok(`${opts.mainStatus ?? "ahead"}\n`);
      if (cmd.startsWith(`gh api repos/${brand.repoSlug}/compare/`) && opts.compareStatus) return ok(`${opts.compareStatus}\n`);
      if (cmd.startsWith("shasum")) return ok(`${opts.shaMismatch ? "deadbeef" : "cafefeed"}  /work/mattstack-2.11.0.dmg\n`);
      if (cmd.startsWith("hdiutil attach")) {
        if (opts.attachExit) return fail("attach failed", opts.attachExit);
        return ok(attachPlistXml(opts.attachNoMountPoint ? null : `/Volumes/${brand.name}`));
      }
      if (cmd.startsWith("hdiutil detach")) return ok("");
      if (cmd === `ls -1 /Volumes/${brand.name}`) return ok(`${(opts.dmgApps ?? [PROD_BUNDLE]).join("\n")}\n`);
      if (cmd === "ls -1 /work/rt-dev-bundle/rt-tray") return ok(`${(opts.builtDevApps ?? ["build.sh", DEV_BUNDLE]).join("\n")}\n`);
      if (argv[0] === "test" && argv[1] === "-d") {
        return (opts.installedApps ?? [`/Applications/${PROD_BUNDLE}`, `/Applications/${DEV_BUNDLE}`]).includes(argv[2]!) ? ok("") : fail("", 1);
      }
      if (cmd === `mv /Applications/${PROD_BUNDLE} /Applications/${PROD_BUNDLE}.update-machine-old`) {
        return opts.prodMvExit ? fail("mv failed", opts.prodMvExit) : ok("");
      }
      if (cmd.startsWith("ditto") && /\/Applications\/[a-z0-9]+\.app$/.test(cmd)) {
        return opts.prodDittoExit ? fail("ditto failed", opts.prodDittoExit) : ok("");
      }
      if (cmd.startsWith("ditto") && /\/Applications\/[a-z0-9]+-dev\.app$/.test(cmd)) {
        return opts.devDittoExit ? fail("ditto failed", opts.devDittoExit) : ok("");
      }
      if (cmd.startsWith("mv") || cmd.startsWith("rm -rf")) return ok("");
      if (cmd.startsWith("git clone")) return opts.cloneExit ? fail("clone failed", opts.cloneExit) : ok("");
      if (cmd.startsWith("git checkout")) return opts.checkoutExit ? fail("checkout failed", opts.checkoutExit) : ok("");
      if (cmd.startsWith("scripts/fetch-deps.sh")) return ok("", opts.fetchDepsExit ?? 0);
      if (cmd === "bun install --frozen-lockfile") return ok("");
      if (cmd === "/bin/sh -c bun run build") {
        if (!opts.buildFails || !execOptions?.cwd?.endsWith(`/apps/${opts.buildFails}`)) return ok("");
        return Promise.resolve({ stdout: "src/app.tsx(3,1): error TS2304: Cannot find name 'x'.\n", stderr: "vite: build failed\n", exitCode: 2 });
      }
      if (argv[0] === "curl") {
        const port = Number(new URL(argv.at(-1)!).port);
        const app = Object.entries(SERVED_PORTS).find(([, p]) => p === port)?.[0];
        const replies = (app && opts.rootStatus?.[app]) || ["200"];
        const seen = rootProbes.get(String(port)) ?? 0;
        rootProbes.set(String(port), seen + 1);
        return ok(replies[Math.min(seen, replies.length - 1)]!);
      }
      if (cmd === "bun scripts/build-apps.ts --arch arm64") return ok("");
      if (cmd === "bun run build" || cmd.startsWith("bunx vsce package --no-dependencies --out ")) return ok("");
      if (cmd.startsWith("rt-tray/build.sh")) return ok("", opts.buildExit ?? 0);
      if (cmd.startsWith("pgrep")) return ok(devPids.length ? `${devPids.join("\n")}\n` : "");
      if (cmd.startsWith("kill")) {
        const pid = Number(argv[1]);
        if (opts.killExit) return fail("kill failed", opts.killExit);
        if (opts.killRaceExit) {
          devPids = devPids.filter((p) => p !== pid);
          return fail("No such process", opts.killRaceExit);
        }
        devPids = devPids.filter((p) => p !== pid);
        return ok("");
      }
      if (isOpen(cmd)) {
        if (opts.openExit) return fail("open failed", opts.openExit);
        devPids = devPidsAfter;
        return ok("");
      }
      if (cmd === "rt daemon restart") return opts.daemonRestartExit ? fail("restart failed", opts.daemonRestartExit) : ok("");
      if (cmd === "rt daemon status --json") return ok(daemonStatusJson(opts.daemonSourceRev === undefined ? RELEASED_SHORT : opts.daemonSourceRev));
      if (cmd === "git branch --show-current") return ok(`${opts.branch ?? "main"}\n`);
      if (cmd === "git pull --ff-only") return opts.pullExit ? fail("pull failed", opts.pullExit) : ok("");
      if (cmd.startsWith("git show") && cmd.includes(":apps/deck/package.json")) {
        return ok(JSON.stringify({ version: opts.deckPackageAtTag ?? "3.4.0" }));
      }
      if (argv[0] === "deck") return fail("deck: resolved on PATH to a hand-installed copy");
      if (argv[0] === DEV_DECK || argv[0] === PROD_DECK) {
        const sub = argv.slice(1).join(" ");
        // runDevAppRebuild's readiness and restart calls come before any served-suite reads its registry.
        const served = calls.some((c) => c.startsWith("readFile") && c.includes("registry.json"));
        if (sub.startsWith("register ")) return ok("");
        if (sub === "restart --managed") {
          if (served && opts.deckRestartManagedExit) return fail("deck restart --managed failed", opts.deckRestartManagedExit);
          if (served) for (const m of managed) if (m.fresh) pids.set(m.name, pids.get(m.name)! + 1);
          return ok("");
        }
        if (sub.startsWith("restart ")) {
          const name = argv[2]!;
          const row = managed.find((m) => m.name === name);
          if (row?.recovers !== false) pids.set(name, pids.get(name)! + 1);
          return ok("");
        }
        if (sub === "list") {
          if (served && opts.deckListExit) return fail("deck list failed", opts.deckListExit);
          if (served && opts.deckListGarbage) return ok("deck: could not reach the deck API\n");
          return ok(deckListTable(managed.map((m) => m.name)));
        }
        if (sub === "--version") return ok(`${opts.deckVersion ?? "3.4.0"}\n`);
        if (sub === "live --json") {
          if (!opts.live) return fail("deck: unknown command live");
          return ok(`${JSON.stringify({ apps: opts.live.map((name) => ({ name, source: "/wt", branch: "wt", startedAt: "t" })) })}\n`);
        }
      }
      if (cmd.startsWith("launchctl kickstart")) return ok("");
      if (cmd.startsWith("launchctl print")) {
        const name = cmd.split(".").pop()!;
        const pid = pids.get(name);
        return ok(pid !== undefined ? `\tstate = running\n\tpid = ${pid}\n\tsomething = { state = active\n\tpid = 99999\n\t}\n` : "\tstate = not running\n");
      }
      if (cmd.startsWith("ps -p")) {
        const name = managed.find((m) => pids.get(m.name) === Number(argv[2]))?.name;
        const row = managed.find((m) => m.name === name);
        if (row?.psUnparseable) return ok("garbage\n");
        if (row?.settleAfterChecks) {
          const seen = (psChecks.get(name!) ?? 0) + 1;
          psChecks.set(name!, seen);
          return ok(`${seen >= row.settleAfterChecks ? NEW_PS_TIME : OLD_PS_TIME}\n`);
        }
        return ok(`${row?.psTime === "after" ? NEW_PS_TIME : OLD_PS_TIME}\n`);
      }
      if (cmd.includes("Info.plist")) return ok(`${opts.prodVersion ?? "2.11.0"}\n`);
      if (cmd.startsWith("xcrun notarytool history")) {
        if (opts.notaryReplies) {
          const reply = opts.notaryReplies[Math.min(notaryCalls++, opts.notaryReplies.length - 1)]!;
          return reply.exitCode === 0 ? ok("") : fail(reply.stderr, reply.exitCode);
        }
        return opts.notaryMissing ? fail('Error: No Keychain password item found for profile: mattstack-notary') : ok("");
      }
      if (cmd.startsWith("scripts/release/notarize.sh")) return ok("");
      if (cmd.startsWith("ditto -c -k --keepParent")) return ok("");
      if (cmd.startsWith("gh release download")) return ok("");
      if (cmd.startsWith("gh release upload")) return opts.publishUploadExit ? fail("upload failed", opts.publishUploadExit) : ok("");
      return Promise.resolve({ stdout: "", stderr: `unhandled: ${cmd}`, exitCode: 1 });
    },
    download: async (url, dest) => {
      if (opts.downloadThrows) throw new Error("fetch failed: getaddrinfo ENOTFOUND");
      calls.push(`download ${url} -> ${dest}`);
    },
    readFile: (path) => {
      calls.push(`readFile ${path}`);
      if (path.endsWith("SHA256SUMS")) return `cafefeed  ${opts.sumsDmg ?? `${brand.name}-2.11.0.dmg`}\n`;
      if (path.endsWith("registry.json")) return registryJson(opts.registry);
      const manifest = /\/apps\/([^/]+)\/mattstack\.deck\.json$/.exec(path);
      if (manifest) return manifestJson(manifest[1]!);
      return null;
    },
    writeFile: async (path, content) => {
      calls.push(`writeFile ${path} ${content.trim().split("\n").at(-1)}`);
    },
    notaryProfile: "mattstack-notary",
    confirm: async () => true,
    announce: async (message) => {
      calls.push(`announce ${message}`);
      if (announceFailuresLeft > 0) {
        announceFailuresLeft--;
        return false;
      }
      return opts.announceOk ?? true;
    },
    clock: () => START,
    sleep: async () => {},
  };

  return { seams, calls, execOpts };
}

describe("rt release update-machine", () => {
  test("the dev bundle installs the clone's packages before fetch-deps runs its scripts", async () => {
    const { seams, calls } = fakeSeams();
    await runUpdateMachine(seams, { yes: true });
    const install = calls.indexOf("bun install --frozen-lockfile");
    const fetchDeps = calls.findIndex((c) => c.startsWith("scripts/fetch-deps.sh"));
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(fetchDeps);
  });

  test("runs all seven legs in order and reports ok when the machine is healthy", async () => {
    const { seams } = fakeSeams();
    const report = await runUpdateMachine(seams, { yes: true });
    expect(report.legs.map((l) => l.id)).toEqual(["prod-app", "dev-bundle", "dev-publish", "checkout-sync", "daemon", "served-suite", "verify"]);
    expect(report.legs.every((l) => l.status === "ok")).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.haltedAfter).toBeNull();
    expect(report.tag).toBe(TAG);
  });

  test("--plan resolves and prints the legs without running any of them", async () => {
    const { seams, calls } = fakeSeams();
    const report = await runUpdateMachine(seams, { plan: true });
    expect(report.legs.map((l) => l.id)).toEqual(["prod-app", "dev-bundle", "dev-publish", "checkout-sync", "daemon", "served-suite", "verify"]);
    expect(report.legs.every((l) => l.status === "planned")).toBe(true);
    expect(report.legs.find((l) => l.id === "dev-publish")!.detail).toBe(
      `Notarize that dev app, zip it, and attach it and its checksum to the ${TAG} release`,
    );
    expect(report.legs.find((l) => l.id === "dev-bundle")!.detail).toBe(
      `Build the dev app at ${TAG} in a scratch folder, quit the running copy, swap the new one in, and reopen it if it was running`,
    );
    expect(report.ok).toBe(true);
    // Only the read-only tag resolution may have run; nothing state-changing did.
    for (const prefix of ["ditto", "download", "git clone", "kill", "open", "mv", "hdiutil", "xcrun", "scripts/release/notarize.sh", "gh release"]) {
      expect(calls.some((c) => c.startsWith(prefix))).toBe(false);
    }
    expect(calls.some(isOpen)).toBe(false);
    expect(calls.some((c) => c === "rt daemon restart")).toBe(false);
    expect(calls.some((c) => c === `${DEV_DECK} restart --managed`)).toBe(false);
  });

  test("--verify-only runs only the verify leg", async () => {
    const { seams, calls } = fakeSeams();
    const report = await runUpdateMachine(seams, { verifyOnly: true });
    expect(report.legs.map((l) => l.id)).toEqual(["verify"]);
    expect(report.legs[0]!.status).toBe("ok");
    expect(calls.some((c) => c.startsWith("ditto"))).toBe(false);
    expect(calls.some((c) => c === "rt daemon restart")).toBe(false);
  });

  test("--plan and --verify-only together are refused, never silently picking one", async () => {
    const { seams } = fakeSeams();
    await expect(runUpdateMachine(seams, { plan: true, verifyOnly: true })).rejects.toThrow(UserActionableError);
  });

  test("--yes skips every confirmation prompt", async () => {
    const { seams } = fakeSeams();
    let confirmCalls = 0;
    seams.confirm = async () => {
      confirmCalls++;
      return true;
    };
    await runUpdateMachine(seams, { yes: true });
    expect(confirmCalls).toBe(0);
  });

  test("on a TTY without --yes, each state-changing leg is gated by a confirm prompt", async () => {
    const { seams } = fakeSeams();
    const asked: string[] = [];
    seams.confirm = async (message) => {
      asked.push(message);
      return true;
    };
    await runUpdateMachine(seams, {});
    expect(asked).toHaveLength(6);
  });

  test("declining a leg's confirm prompt skips just that leg; later legs still run (decline keeps skip-and-continue)", async () => {
    const { seams } = fakeSeams();
    seams.confirm = async (message) => !message.toLowerCase().includes("dev bundle");
    const report = await runUpdateMachine(seams, {});
    const devLeg = report.legs.find((l) => l.id === "dev-bundle")!;
    expect(devLeg.status).toBe("skipped");
    expect(devLeg.detail).toContain("You said no at the prompt");
    expect(report.legs.filter((l) => l.status === "ok")).toHaveLength(5);
    expect(report.haltedAfter).toBeNull();
  });

  test("refuses to run on a non-interactive terminal without --yes, exit-coded via the contract error envelope", async () => {
    const { seams } = fakeSeams();
    seams.isTTY = false;
    await expect(runUpdateMachine(seams, {})).rejects.toThrow(UserActionableError);
  });

  test("non-interactive with --verify-only still runs (read-only, no confirmation needed)", async () => {
    const { seams } = fakeSeams();
    seams.isTTY = false;
    const report = await runUpdateMachine(seams, { verifyOnly: true });
    expect(report.legs[0]!.status).toBe("ok");
  });

  describe("halt-on-failure", () => {
    test("a sha256 mismatch (aborted) halts every later state-changing leg, but the verify sweep still runs and the report names the halt", async () => {
      const { seams, calls } = fakeSeams({ shaMismatch: true });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.map((l) => l.status)).toEqual(["aborted", "skipped", "skipped", "skipped", "skipped", "skipped", "ok"]);
      expect(report.legs[6]!.id).toBe("verify");
      expect(report.haltedAfter).toBe("prod app update");
      for (const l of report.legs.slice(1, 6)) expect(l.detail).toContain("the run stopped at");
      expect(calls.some((c) => c === "rt daemon restart")).toBe(false);
      expect(calls.some((c) => c === `${DEV_DECK} restart --managed`)).toBe(false);
      expect(calls.some((c) => c.startsWith("git clone"))).toBe(false);
      expect(calls.some((c) => c === "git pull --ff-only")).toBe(false);
    });

    test("an error leg (not just aborted) also halts every later state-changing leg", async () => {
      const { seams } = fakeSeams({ buildExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const [prodLeg, devLeg, publishLeg, checkoutLeg, daemonLeg, suiteLeg] = report.legs;
      expect(prodLeg!.status).toBe("ok");
      expect(devLeg!.status).toBe("error");
      expect(publishLeg!.status).toBe("skipped");
      expect(checkoutLeg!.status).toBe("skipped");
      expect(daemonLeg!.status).toBe("skipped");
      expect(suiteLeg!.status).toBe("skipped");
      expect(report.haltedAfter).toBe("dev bundle rebuild");
    });
  });

  describe("hdiutil attach", () => {
    test("prod app: parses the real -plist output (no -quiet) and detaches the mount point after a successful replace", async () => {
      const { seams, calls } = fakeSeams();
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("ok");
      const attachCall = calls.find((c) => c.startsWith("hdiutil attach"))!;
      expect(attachCall).toContain("-plist");
      expect(attachCall).not.toContain("-quiet");
      expect(calls.some((c) => c === `ditto /Volumes/${brand.name}/${PROD_BUNDLE} /Applications/${PROD_BUNDLE}`)).toBe(true);
      expect(calls.some((c) => c.startsWith(`hdiutil detach /Volumes/${brand.name}`))).toBe(true);
    });

    test("prod app: a nonzero attach exit code fails the leg and never tries to detach", async () => {
      const { seams, calls } = fakeSeams({ attachExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(calls.some((c) => c.startsWith("hdiutil detach"))).toBe(false);
    });

    test("prod app: attach succeeds but the plist names no mount point still detaches, by device", async () => {
      const { seams, calls } = fakeSeams({ attachNoMountPoint: true });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("no mount point");
      expect(calls.some((c) => c === "hdiutil detach /dev/disk14 -quiet")).toBe(true);
      expect(calls.some((c) => c.startsWith("ditto"))).toBe(false);
    });
  });

  describe("a brand with a next name", () => {
    const two = fixtureBrand({ nextNames: ["other"] });
    const APP = `${brand.name}.app`;
    const DEV_APP = `${brand.name}-dev.app`;

    test("a DMG holding other.app installs over the current app on disk, never beside it", async () => {
      const { seams, calls } = fakeSeams({ brand: two, dmgApps: ["other.app"], installedApps: [`/Applications/${APP}`, `/Applications/${DEV_APP}`] });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "prod-app")!.status).toBe("ok");
      expect(calls).toContain(`ditto /Volumes/${brand.name}/other.app /Applications/${APP}`);
      expect(calls.some((c) => !c.startsWith("test -d") && c.includes("/Applications/other.app"))).toBe(false);
    });

    test("a DMG holding the current app installs over the other.app on disk", async () => {
      const { seams, calls } = fakeSeams({ brand: two, dmgApps: [APP], installedApps: ["/Applications/other.app", `/Applications/${DEV_APP}`] });
      await runUpdateMachine(seams, { yes: true });
      expect(calls).toContain(`ditto /Volumes/${brand.name}/${APP} /Applications/other.app`);
      expect(calls.some((c) => c.startsWith("ditto") && c.endsWith(` /Applications/${APP}`))).toBe(false);
    });

    test("both names on disk: installs over other.app and never removes the current app", async () => {
      const { seams, calls } = fakeSeams({ brand: two, dmgApps: ["other.app"], installedApps: ["/Applications/other.app", `/Applications/${APP}`, `/Applications/${DEV_APP}`] });
      await runUpdateMachine(seams, { yes: true });
      expect(calls).toContain(`ditto /Volumes/${brand.name}/other.app /Applications/other.app`);
      const current = new RegExp(` /Applications/${brand.name}\\.app( |$)`);
      expect(calls.some((c) => (c.startsWith("rm -rf") || c.startsWith("mv")) && current.test(c))).toBe(false);
    });

    test("a release published under another of the product's names downloads the disk image its SHA256SUMS lists", async () => {
      const { seams, calls } = fakeSeams({ brand: two, sumsDmg: "other-2.11.0.dmg", dmgApps: ["other.app"], installedApps: [`/Applications/${APP}`, `/Applications/${DEV_APP}`] });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "prod-app")!.status).toBe("ok");
      expect(calls.some((c) => c.startsWith("download ") && c.endsWith("/v2.11.0/other-2.11.0.dmg -> /work/other-2.11.0.dmg"))).toBe(true);
      expect(calls.some((c) => c.includes(`${brand.name}-2.11.0.dmg`))).toBe(false);
    });

    test("the dev leg swaps in a build that emits other-dev.app, over the dev app on disk", async () => {
      const { seams, calls } = fakeSeams({ brand: two, builtDevApps: ["other-dev.app"], installedApps: [`/Applications/${APP}`, "/Applications/other-dev.app"] });
      await runUpdateMachine(seams, { yes: true });
      expect(calls).toContain("ditto /work/rt-dev-bundle/rt-tray/other-dev.app /Applications/other-dev.app");
      expect(calls).toContain("/usr/bin/env -i /usr/bin/open /Applications/other-dev.app");
    });

    test("pgrep gets the anchor that matches either dev name", async () => {
      const { seams } = fakeSeams({ brand: two });
      await runUpdateMachine(seams, { yes: true });
      expect(seams.calls).toContainEqual(["pgrep", "-f", `/(${["other-dev", ...brand.allDevNames].join("|")})\\.app/Contents/MacOS/`]);
    });
  });

  describe("the brand's app names", () => {
    test("a release whose SHA256SUMS lists no disk image under any of the product's names fails before downloading one", async () => {
      const { seams, calls } = fakeSeams({ sumsDmg: "other-2.11.0.dmg" });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain(`${brand.name}-2.11.0.dmg not listed in SHA256SUMS`);
      expect(calls.some((c) => c.startsWith("download ") && c.includes(".dmg"))).toBe(false);
    });

    test("a DMG holding neither name fails the leg", async () => {
      const { seams, calls } = fakeSeams({ dmgApps: ["Applications", ".background"] });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("no app in the disk image");
      expect(calls.some((c) => c.startsWith("ditto"))).toBe(false);
      expect(calls.some((c) => c.startsWith("hdiutil detach"))).toBe(true);
    });

    test("the dev leg fails naming the folder when the build emits neither name", async () => {
      const { seams } = fakeSeams({ builtDevApps: ["build.sh"] });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("/work/rt-dev-bundle/rt-tray");
    });

    test("the verify leg reads the version of the prod app on disk", async () => {
      const { seams, calls } = fakeSeams({ installedApps: [`${process.env.HOME}/Applications/mattstack.app`, `/Applications/${DEV_BUNDLE}`] });
      await runUpdateMachine(seams, { yes: true });
      expect(calls).toContain(`defaults read ${process.env.HOME}/Applications/mattstack.app/Contents/Info.plist CFBundleShortVersionString`);
    });

    test("pgrep gets the anchor that matches the dev app", async () => {
      const { seams } = fakeSeams();
      await runUpdateMachine(seams, { yes: true });
      expect(seams.calls).toContainEqual(["pgrep", "-f", `/(${brand.allDevNames.join("|")})\\.app/Contents/MacOS/`]);
    });
  });

  describe("replace semantics (move-aside + ditto + rollback)", () => {
    test("prod app: a stale aside from a prior failed run is cleared before the initial move, not merged into", async () => {
      const { seams, calls } = fakeSeams();
      await runUpdateMachine(seams, { yes: true });
      const clearIdx = calls.indexOf(`rm -rf /Applications/${PROD_BUNDLE}.update-machine-old`);
      const mvIdx = calls.indexOf(`mv /Applications/${PROD_BUNDLE} /Applications/${PROD_BUNDLE}.update-machine-old`);
      expect(clearIdx).toBeGreaterThanOrEqual(0);
      expect(mvIdx).toBeGreaterThan(clearIdx);
    });

    test("prod app: a failed clear of a stale aside fails the leg before ever moving the current app", async () => {
      const { seams, calls } = fakeSeams({ failExactCmd: `rm -rf /Applications/${PROD_BUNDLE}.update-machine-old` });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("stale aside");
      expect(calls.some((c) => c.startsWith("mv"))).toBe(false);
    });

    test("prod app: a ditto failure clears the broken destination before rolling back, instead of nesting into it", async () => {
      const { seams, calls } = fakeSeams({ prodDittoExit: 1 });
      await runUpdateMachine(seams, { yes: true });
      const dittoIdx = calls.findIndex((c) => c.startsWith("ditto") && c.includes(PROD_BUNDLE));
      const clearDestIdx = calls.indexOf(`rm -rf /Applications/${PROD_BUNDLE}`);
      const rollbackIdx = calls.indexOf(`mv /Applications/${PROD_BUNDLE}.update-machine-old /Applications/${PROD_BUNDLE}`);
      expect(dittoIdx).toBeGreaterThanOrEqual(0);
      expect(clearDestIdx).toBeGreaterThan(dittoIdx);
      expect(rollbackIdx).toBeGreaterThan(clearDestIdx);
    });

    test("prod app: a failed cleanup of the aside copy after a successful replace still fails the leg", async () => {
      const { seams } = fakeSeams({
        failExactCmd: `rm -rf /Applications/${PROD_BUNDLE}.update-machine-old`,
        failExactOccurrence: 2,
      });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("aside copy");
    });

    test("prod app: a failed mv-aside fails the leg without ever ditto-ing, and still detaches", async () => {
      const { seams, calls } = fakeSeams({ prodMvExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(calls.some((c) => c.startsWith("ditto"))).toBe(false);
      expect(calls.some((c) => c.startsWith("hdiutil detach"))).toBe(true);
    });

    test("prod app: a failed ditto restores the previous app from the aside copy and still detaches", async () => {
      const { seams, calls } = fakeSeams({ prodDittoExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "prod-app")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("restored");
      expect(calls).toContain(`mv /Applications/${PROD_BUNDLE}.update-machine-old /Applications/${PROD_BUNDLE}`);
      expect(calls.some((c) => c.startsWith("hdiutil detach"))).toBe(true);
    });

    test("dev bundle: a failed ditto restores the previous bundle and reopens it, since the leg already quit it", async () => {
      const { seams, calls } = fakeSeams({ devDittoExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("error");
      const restore = calls.indexOf(`mv /Applications/${DEV_BUNDLE}.update-machine-old /Applications/${DEV_BUNDLE}`);
      expect(restore).toBeGreaterThan(-1);
      expect(calls.indexOf(OPEN_DEV_APP)).toBeGreaterThan(restore);
      expect(leg.detail).toContain("reopened the previous app (pid 222)");
    });

    test("dev bundle: a failed ditto that leaves a broken bundle in place is never opened", async () => {
      const { seams, calls } = fakeSeams({ devDittoExit: 1, failExactCmd: `rm -rf /Applications/${DEV_BUNDLE}` });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("error");
      expect(calls.some(isOpen)).toBe(false);
      expect(leg.detail).toContain("not reopened");
    });

    test("dev bundle: a swap that only failed to remove the aside copy opens the new app", async () => {
      const { seams, calls } = fakeSeams({
        failExactCmd: `rm -rf /Applications/${DEV_BUNDLE}.update-machine-old`,
        failExactOccurrence: 2,
      });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("error");
      expect(calls).toContain(OPEN_DEV_APP);
      expect(leg.detail).toContain("opened the new app");
    });

    test("dev bundle: a reopen that brings up no process says so", async () => {
      const { seams } = fakeSeams({ devDittoExit: 1, devPidsAfter: [] });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.detail).toContain("did not bring up a process");
      expect(leg.detail).not.toContain("reopened the previous app");
    });
  });

  test("a thrown download (transient 404, no timeout) is caught into an error leg, not an uncaught crash", async () => {
    const { seams } = fakeSeams({ downloadThrows: true });
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "prod-app")!;
    expect(leg.status).toBe("error");
    expect(leg.detail).toContain("download failed");
  });

  test(`prod app: never launches either copy of ${PROD_BUNDLE}`, async () => {
    const { seams, calls } = fakeSeams();
    await runUpdateMachine(seams, { yes: true });
    expect(calls.some((c) => isOpen(c) && c.includes(PROD_BUNDLE) && !c.includes(DEV_BUNDLE))).toBe(false);
  });

  describe("dev app process handling", () => {
    test("kills every matching pid, waits for exit, and relaunches with a fresh pid", async () => {
      const { seams, calls } = fakeSeams({ devPidsBefore: [111, 222], devPidsAfter: [333] });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("ok");
      expect(calls).toContain("kill 111");
      expect(calls).toContain("kill 222");
      expect(leg.detail).toContain("pid 333");
    });

    test("relaunches through open with an empty environment, so this shell's vars never reach the app", async () => {
      const { seams, calls } = fakeSeams();
      await runUpdateMachine(seams, { yes: true });
      expect(calls.filter((c) => isOpen(c) && c.includes(DEV_BUNDLE))).toEqual([OPEN_DEV_APP]);
    });

    test("a kill that fails to land fails the leg rather than proceeding to ditto over a live process", async () => {
      const { seams, calls } = fakeSeams({ killExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("kill");
      expect(calls.some((c) => c.startsWith("ditto") && c.includes(DEV_BUNDLE))).toBe(false);
    });

    test("a dev app that was not running is replaced but never opened, since opening it would take the Mac over", async () => {
      const { seams, calls } = fakeSeams({ devPidsBefore: [] });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("ok");
      expect(leg.detail).toContain("not running");
      expect(calls).toContain(`ditto /work/rt-dev-bundle/rt-tray/${DEV_BUNDLE} /Applications/${DEV_BUNDLE}`);
      expect(calls.some((c) => isOpen(c) && c.includes(DEV_BUNDLE))).toBe(false);
    });

    test("a dev app that was not running: the dev daemon leg and the dev pid and source rev checks are skipped with the reason", async () => {
      const { seams, calls } = fakeSeams({ devPidsBefore: [], daemonSourceRev: null });
      const report = await runUpdateMachine(seams, { yes: true });
      const daemonLeg = report.legs.find((l) => l.id === "daemon")!;
      expect(daemonLeg.status).toBe("skipped");
      expect(daemonLeg.detail).toContain("dev app was not running");
      expect(daemonLeg.detail).toContain(`${PROD_BUNDLE} keeps running the previous build until it is relaunched`);
      expect(calls).not.toContain("rt daemon restart");
      const verify = report.legs.find((l) => l.id === "verify")!;
      expect(verify.status).toBe("ok");
      expect(verify.detail).toContain("dev app was not running");
      expect(verify.detail).not.toContain("dev pid");
      expect(report.ok).toBe(true);
    });

    test("a failed swap does not reopen a dev app that was not running", async () => {
      const { seams, calls } = fakeSeams({ devPidsBefore: [], devDittoExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("error");
      expect(calls.some((c) => isOpen(c) && c.includes(DEV_BUNDLE))).toBe(false);
    });

    test("a kill that races the process's own exit (ESRCH) is tolerated, not an error", async () => {
      const { seams } = fakeSeams({ killRaceExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("ok");
    });
  });

  test("dev bundle: build failure surfaces as an error leg without opening the app", async () => {
    const { seams, calls } = fakeSeams({ buildExit: 1 });
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "dev-bundle")!;
    expect(leg.status).toBe("error");
    expect(calls.some((c) => isOpen(c) && c.includes(DEV_BUNDLE))).toBe(false);
  });

  describe("dev-bundle: workspace build", () => {
    test("dev-bundle builds the tree rows before build.sh", async () => {
      const { seams } = fakeSeams({});
      await runUpdateMachine(seams, { yes: true });
      const i = seams.calls.findIndex((c) => c[0] === "bun" && c[1] === "scripts/build-apps.ts");
      const j = seams.calls.findIndex((c) => c[0] === "rt-tray/build.sh");
      expect(i).toBeGreaterThan(-1);
      expect(i).toBeLessThan(j);
    });

    test("build-apps.ts failing fails the leg before build.sh runs", async () => {
      const { seams, calls } = fakeSeams({ failExactCmd: "bun scripts/build-apps.ts --arch arm64" });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "dev-bundle")!;
      expect(leg.status).toBe("error");
      expect(calls.some((c) => c.startsWith("rt-tray/build.sh"))).toBe(false);
    });
  });

  describe("mutating exec exit codes", () => {
    const cases: { label: string; opt: keyof Options; legId: string }[] = [
      { label: "dev git clone", opt: "cloneExit", legId: "dev-bundle" },
      { label: "dev git checkout", opt: "checkoutExit", legId: "dev-bundle" },
      { label: "daemon restart", opt: "daemonRestartExit", legId: "daemon" },
      { label: "checkout-sync git pull", opt: "pullExit", legId: "checkout-sync" },
      { label: "served deck restart --managed", opt: "deckRestartManagedExit", legId: "served-suite" },
    ];
    for (const { label, opt, legId } of cases) {
      test(`a failed ${label} fails its leg instead of reporting ok`, async () => {
        const { seams } = fakeSeams({ [opt]: 1 } as Options);
        const report = await runUpdateMachine(seams, { yes: true });
        const leg = report.legs.find((l) => l.id === legId)!;
        expect(leg.status).toBe("error");
      });
    }

    test("a failed targeted `deck restart <app>` straggler retry fails the leg", async () => {
      const { seams } = fakeSeams({ managed: [{ name: "chat", fresh: false }] });
      seams.exec = wrapExecFailingTargetedRestart(seams.exec);
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("deck restart chat failed");
    });
  });

  describe("daemon announce", () => {
    test("an announce that fails while the relaunched daemon is still down is retried until it lands", async () => {
      const { seams, calls } = fakeSeams({ announceFailures: 3 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "daemon")!;
      expect(leg.status).toBe("ok");
      expect(calls.filter((c) => c.startsWith("announce ")).length).toBe(4);
      expect(calls).toContain("rt daemon restart");
    });

    test("an announce that never lands refuses the restart after the retry window, naming it", async () => {
      const { seams, calls } = fakeSeams({ announceOk: false });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "daemon")!;
      expect(leg.status).toBe("aborted");
      expect(leg.detail).toContain("failed 30 times");
      expect(calls.filter((c) => c.startsWith("announce ")).length).toBe(30);
      expect(calls).not.toContain("rt daemon restart");
    });
  });

  describe("daemon source rev", () => {
    test("reads data.identity.sourceRev, not a fictional top-level .commit field", async () => {
      const { seams } = fakeSeams({ daemonSourceRev: RELEASED_SHORT });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "daemon")!;
      expect(leg.status).toBe("ok");
      expect(leg.detail).toContain(RELEASED_SHORT);
    });

    test("a null sourceRev (prod daemon) fails the leg with that detail, never a silent pass", async () => {
      const { seams } = fakeSeams({ daemonSourceRev: null });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "daemon")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("no source rev");
    });

    test("mutual-prefix compare matches either abbreviation direction", async () => {
      // Direction A: sourceRev (git rev-parse --short) is a prefix of the full target sha.
      const short = fakeSeams({ daemonSourceRev: RELEASED_SHA.slice(0, 8) }).seams;
      expect((await runUpdateMachine(short, { yes: true })).legs.find((l) => l.id === "daemon")!.status).toBe("ok");

      // Direction B: the full target sha is a prefix of a (contrived) longer sourceRev.
      const longer = fakeSeams({ daemonSourceRev: `${RELEASED_SHA}00` }).seams;
      expect((await runUpdateMachine(longer, { yes: true })).legs.find((l) => l.id === "daemon")!.status).toBe("ok");

      // Neither prefixes the other: a genuine mismatch still fails.
      const mismatch = fakeSeams({ daemonSourceRev: "deadbeef" }).seams;
      expect((await runUpdateMachine(mismatch, { yes: true })).legs.find((l) => l.id === "daemon")!.status).toBe("error");
    });

    test("a daemon on a later main that contains the release passes both legs", async () => {
      const { seams, calls } = fakeSeams({ daemonSourceRev: "acf3442fa", compareStatus: "ahead" });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "daemon")!.status).toBe("ok");
      expect(report.legs.find((l) => l.id === "daemon")!.detail).toContain("contains");
      expect(report.legs.find((l) => l.id === "verify")!.status).toBe("ok");
      expect(calls).toContain(`gh api repos/${brand.repoSlug}/compare/${RELEASED_SHA}...acf3442fa --jq .status`);
    });

    test("a daemon on a commit that does not contain the release fails, naming why", async () => {
      for (const compareStatus of ["behind", "diverged"]) {
        const { seams } = fakeSeams({ daemonSourceRev: "acf3442fa", compareStatus });
        const report = await runUpdateMachine(seams, { yes: true });
        const leg = report.legs.find((l) => l.id === "daemon")!;
        expect(leg.status).toBe("error");
        expect(leg.detail).toContain("does not contain");
        expect(leg.detail).toContain(compareStatus);
        expect(report.legs.find((l) => l.id === "verify")!.status).toBe("error");
      }
    });

    test("a daemon on a lane branch that contains the release but is not on main fails", async () => {
      const { seams } = fakeSeams({ daemonSourceRev: "acf3442fa", compareStatus: "ahead", mainStatus: "diverged" });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "daemon")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("not on main");
      expect(report.legs.find((l) => l.id === "verify")!.status).toBe("error");
    });

    test("a source rev that is not a sha is refused before any compare call", async () => {
      for (const rev of ["v2.12.0-dirty", "../x"]) {
        const { seams, calls } = fakeSeams({ daemonSourceRev: rev, compareStatus: "ahead" });
        const leg = (await runUpdateMachine(seams, { yes: true })).legs.find((l) => l.id === "daemon")!;
        expect(leg.status).toBe("error");
        expect(leg.detail).toContain("not a commit sha");
        expect(calls.some((c) => c.startsWith(`gh api repos/${brand.repoSlug}/compare/`))).toBe(false);
      }
    });

    test("a failed compare call fails closed instead of passing an unknown rev", async () => {
      const { seams } = fakeSeams({ daemonSourceRev: "acf3442fa" });
      seams.exec = wrapExecFailing(seams.exec, "/compare/");
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "daemon")!.status).toBe("error");
      expect(report.legs.find((l) => l.id === "daemon")!.detail).toContain("could not compare");
      expect(report.legs.find((l) => l.id === "verify")!.status).toBe("error");
    });

    test("a daemon on a commit GitHub has never seen names the likely cause", async () => {
      const { seams } = fakeSeams({ daemonSourceRev: "acf3442fa" });
      const inner = seams.exec;
      seams.exec = (argv, opts) =>
        argv.join(" ").includes("/compare/") ? Promise.resolve({ stdout: "", stderr: "gh: Not Found (HTTP 404)", exitCode: 1 }) : inner(argv, opts);
      const leg = (await runUpdateMachine(seams, { yes: true })).legs.find((l) => l.id === "daemon")!;
      expect(leg.detail).toContain("not on GitHub");
    });

    test("verify leg also reads sourceRev via the mutual-prefix rule", async () => {
      const { seams } = fakeSeams({ daemonSourceRev: RELEASED_SHORT });
      const report = await runUpdateMachine(seams, { verifyOnly: true });
      expect(report.legs[0]!.status).toBe("ok");
    });
  });

  describe("checkout-sync", () => {
    test("checkout-sync refuses a shared checkout off main and halts the daemon leg", async () => {
      const { seams } = fakeSeams({ branch: "feature-x" });
      const report = await runUpdateMachine(seams, { yes: true });
      const sync = report.legs.find((l) => l.id === "checkout-sync")!;
      const daemonLeg = report.legs.find((l) => l.id === "daemon")!;
      expect(sync.status).toBe("aborted");
      expect(sync.detail).toContain("not main");
      expect(daemonLeg.status).toBe("skipped");
      expect(daemonLeg.detail).toContain("the run stopped at");
      expect(report.haltedAfter).toBe("shared checkout sync");
    });

    test("checkout-sync: bun install failing fails the leg", async () => {
      const { seams } = fakeSeams({ failExactCmd: "bun install --frozen-lockfile", failExactOccurrence: 2 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "checkout-sync")!;
      expect(leg.status).toBe("error");
    });
  });

  describe("served suite: deck registry re-registration", () => {
    test("re-registers a deck app whose registry row points at the old apps checkout", async () => {
      const { seams } = fakeSeams({
        registry: { board: "/Users/x/Documents/GitHub/mattstack-apps/apps/board", chat: "/Users/x/Documents/GitHub/repo-tools/apps/chat" },
      });
      await runUpdateMachine(seams, { yes: true });
      expect(seams.calls).toContainEqual([seams.deckBin, "register", "--dir", "/Users/x/Documents/GitHub/repo-tools/apps/board"]);
      expect(seams.calls).not.toContainEqual([seams.deckBin, "register", "--dir", "/Users/x/Documents/GitHub/repo-tools/apps/chat"]);
    });

    test("a failed deck register fails the served-suite leg, naming the app", async () => {
      const { seams } = fakeSeams({ failExactCmd: `${DEV_DECK} register --dir /Users/x/Documents/GitHub/repo-tools/apps/board` });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("board");
    });
  });

  describe("served suite: builds each app before the restart", () => {
    test("runs every served app's manifest build in its folder, before deck restart --managed", async () => {
      const { seams, execOpts } = fakeSeams();
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "served-suite")!.status).toBe("ok");
      const builds = execOpts.filter((e) => e.cmd === "/bin/sh -c bun run build").map((e) => (e.opts as { cwd?: string } | undefined)?.cwd);
      expect(builds).toEqual(["board", "console", "chat", "boxscore"].map((app) => `/Users/x/Documents/GitHub/repo-tools/apps/${app}`));
      const lastBuild = execOpts.findLastIndex((e) => e.cmd === "/bin/sh -c bun run build");
      const restart = execOpts.findLastIndex((e) => e.cmd === `${DEV_DECK} restart --managed`);
      expect(lastBuild).toBeLessThan(restart);
    });

    test("a failed build still builds the rest and restarts, then fails the leg naming the app and both output streams", async () => {
      const { seams, calls, execOpts } = fakeSeams({ buildFails: "console" });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("console did not build");
      expect(leg.detail).toContain("error TS2304");
      expect(leg.detail).toContain("vite: build failed");
      expect(leg.detail).toContain("rt restarted the managed apps anyway");
      expect(execOpts.filter((e) => e.cmd === "/bin/sh -c bun run build")).toHaveLength(4);
      const served = calls.findIndex((c) => c.startsWith("readFile") && c.includes("registry.json"));
      expect(calls.slice(served)).toContain(`${DEV_DECK} restart --managed`);
      expect(report.haltedAfter).toBe("served suite restart");
    });

    test("builds nothing when the shared checkout sync did not run clean, and says so", async () => {
      const { seams, calls } = fakeSeams();
      seams.confirm = async (message) => !message.toLowerCase().includes("shared checkout sync");
      const report = await runUpdateMachine(seams, {});
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("ok");
      expect(leg.detail).toContain("rt built nothing");
      expect(calls).not.toContain("/bin/sh -c bun run build");
    });
  });

  describe("verify: each managed app's root URL", () => {
    test("a managed app whose root URL does not answer 200 fails verify, naming it", async () => {
      const { seams } = fakeSeams({ rootStatus: { chat: ["404"] } });
      const report = await runUpdateMachine(seams, { yes: true });
      const verify = report.legs.find((l) => l.id === "verify")!;
      expect(verify.status).toBe("error");
      expect(verify.detail).toContain("chat");
      expect(verify.detail).toContain("404");
    });

    test("an app still coming up gets a few tries before it counts", async () => {
      const { seams } = fakeSeams({ rootStatus: { board: ["000", "000", "200"] } });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "verify")!.status).toBe("ok");
    });

    test("probes each managed app on its manifest port", async () => {
      const { seams, calls } = fakeSeams();
      await runUpdateMachine(seams, { yes: true });
      const probed = calls.filter((c) => c.startsWith("curl ")).map((c) => c.split(" ").at(-1));
      expect(new Set(probed)).toEqual(new Set(["http://127.0.0.1:11006/", "http://127.0.0.1:11002/"]));
    });
  });

  test("served suite: restarts only the straggler by name and re-verifies", async () => {
    const { seams, calls } = fakeSeams({
      managed: [{ name: "board", fresh: true }, { name: "chat", fresh: false }],
    });
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "served-suite")!;
    expect(leg.status).toBe("ok");
    expect(calls).toContain(`${DEV_DECK} restart chat`);
    expect(calls).not.toContain(`${DEV_DECK} restart board`);
  });

  test("served suite: polls for freshness instead of failing an app that is still mid-relaunch", async () => {
    const { seams, calls } = fakeSeams({
      managed: [{ name: "chat", fresh: false, recovers: false, settleAfterChecks: 3 }],
    });
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "served-suite")!;
    expect(leg.status).toBe("ok");
    // It only needed time to come up, never a targeted restart.
    expect(calls.some((c) => c.startsWith(`${DEV_DECK} restart `) && c !== `${DEV_DECK} restart --managed`)).toBe(false);
  });

  test("served suite: still-stale stragglers after a retry fail the leg", async () => {
    const { seams } = fakeSeams({
      managed: [{ name: "console", fresh: false, recovers: false }],
    });
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "served-suite")!;
    expect(leg.status).toBe("error");
    expect(leg.detail).toContain("console");
  });

  describe("ps-lstart freshness, both directions", () => {
    test("an unparseable ps start time counts as stale, never a silent pass", async () => {
      const { seams } = fakeSeams({
        managed: [{ name: "console", fresh: false, recovers: false, psUnparseable: true }],
      });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("console");
    });

    test("a same pid whose start time postdates the marker reads fresh", async () => {
      const { seams } = fakeSeams({
        managed: [{ name: "chat", fresh: false, recovers: false, psTime: "after" }],
      });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("ok");
    });
  });

  test("served suite: a live app counts as fresh and the leg says it is live", async () => {
    const { seams, calls } = fakeSeams({
      managed: [{ name: "board", fresh: true }, { name: "chat", fresh: false, recovers: false }],
      live: ["chat"],
    });
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "served-suite")!;
    expect(leg.status).toBe("ok");
    expect(leg.detail).toContain("chat is live, so rt did not check its pid");
    expect(calls).not.toContain(`${DEV_DECK} restart chat`);
    const verify = report.legs.find((l) => l.id === "verify")!;
    expect(verify.status).toBe("ok");
    expect(verify.detail).toContain("chat is live, so rt did not check its pid");
  });

  test("served suite: a deck with no live verb checks every app's pid", async () => {
    const { seams } = fakeSeams({
      managed: [{ name: "chat", fresh: false, recovers: false }],
    });
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "served-suite")!;
    expect(leg.status).toBe("error");
    expect(leg.detail).toContain("chat");
  });

  test("served suite: freshness reads the top-level pid, not a nested sub-section's", async () => {
    // The fake's launchctl print output always includes a nested "pid = 99999"
    // line inside a sub-section; a naive last-match parse would read that
    // instead of the real top-level pid and never see it change.
    const { seams } = fakeSeams();
    const report = await runUpdateMachine(seams, { yes: true });
    const leg = report.legs.find((l) => l.id === "served-suite")!;
    expect(leg.status).toBe("ok");
  });

  describe("deck list fails closed", () => {
    test("served suite: a nonzero deck list exit fails the leg instead of reporting every pid cycled", async () => {
      const { seams } = fakeSeams({ deckListExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("deck list");
    });

    test("served suite: a deck list with no managed apps fails the leg instead of cycling nothing", async () => {
      const { seams } = fakeSeams({ managed: [] });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("no managed apps");
    });

    test("served suite: unparseable deck list output fails the leg", async () => {
      const { seams } = fakeSeams({ deckListGarbage: true });
      const report = await runUpdateMachine(seams, { yes: true });
      const leg = report.legs.find((l) => l.id === "served-suite")!;
      expect(leg.status).toBe("error");
    });

    test("verify leg: a failing deck list is reported as a problem, not skipped silently", async () => {
      const { seams } = fakeSeams({ managed: [{ name: "board", fresh: true }] });
      // Let the served-suite leg's own deck list call succeed so it captures a
      // witness; only the verify leg's re-check call fails.
      seams.exec = wrapExecAllowFirstDeckList(seams.exec);
      const report = await runUpdateMachine(seams, { yes: true });
      const verifyLeg = report.legs.find((l) => l.id === "verify")!;
      expect(verifyLeg.status).toBe("error");
      expect(verifyLeg.detail).toContain("deck list");
    });
  });

  describe("one deck CLI: the serving bundle's Helpers/deck", () => {
    test("no leg or verify step invokes deck from PATH", async () => {
      const { seams, calls } = fakeSeams();
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.ok).toBe(true);
      expect(calls.some((c) => c.startsWith("deck "))).toBe(false);
      expect(calls).toContain(`${DEV_DECK} restart --managed`);
      expect(calls).toContain(`${DEV_DECK} --version`);
    });

    test(`--verify-only on a Mac the dev app is not serving reads ${PROD_BUNDLE}'s deck and skips the dev checks`, async () => {
      const { seams, calls } = fakeSeams({ devPidsBefore: [], daemonSourceRev: null });
      const report = await runUpdateMachine(seams, { verifyOnly: true });
      expect(report.legs[0]!.status).toBe("ok");
      expect(report.legs[0]!.detail).toContain("dev app was not running");
      expect(calls).toContain(`${PROD_DECK} --version`);
      expect(calls.some((c) => c.startsWith(DEV_DECK))).toBe(false);
    });

    test(`a declined dev-bundle leg on a Mac the dev app is not serving still uses ${PROD_BUNDLE}'s deck`, async () => {
      const { seams, calls } = fakeSeams({ devPidsBefore: [], daemonSourceRev: null });
      seams.confirm = async (message) => !message.toLowerCase().includes("dev bundle");
      await runUpdateMachine(seams, {});
      expect(calls).toContain(`${PROD_DECK} restart --managed`);
      expect(calls.some((c) => c.startsWith(DEV_DECK))).toBe(false);
    });

    test(`with the dev app not running, the served suite and verify use ${PROD_BUNDLE}'s deck`, async () => {
      const { seams, calls } = fakeSeams({ devPidsBefore: [], daemonSourceRev: null });
      await runUpdateMachine(seams, { yes: true });
      expect(calls).toContain(`${PROD_DECK} restart --managed`);
      expect(calls).toContain(`${PROD_DECK} --version`);
      expect(calls.some((c) => c.startsWith(DEV_DECK))).toBe(false);
    });
  });

  describe("verify: deck --version against the tree at the tag", () => {
    test("verify compares deck --version to apps/deck/package.json at the tag", async () => {
      const { seams } = fakeSeams({ deckVersion: "1.1.2", deckPackageAtTag: "1.1.2" });
      const report = await runUpdateMachine(seams, { verifyOnly: true });
      expect(report.ok).toBe(true);
    });

    test("a mismatch names both the running deck version and the tree's", async () => {
      const { seams } = fakeSeams({ deckVersion: "1.1.2", deckPackageAtTag: "1.2.0" });
      const report = await runUpdateMachine(seams, { verifyOnly: true });
      const leg = report.legs[0]!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("deck --version is 1.1.2, the tree at v2.11.0 has 1.2.0");
    });

    test("a failed git show for the deck package at the tag is a problem, not a crash", async () => {
      const { seams } = fakeSeams();
      seams.exec = wrapExecFailing(seams.exec, "git show");
      const report = await runUpdateMachine(seams, { verifyOnly: true });
      const leg = report.legs[0]!;
      expect(leg.status).toBe("error");
      expect(leg.detail).toContain("git show");
    });

    test("deckVersionAtTag reads the version out of the tree's package.json at the tag", async () => {
      const { seams } = fakeSeams({ deckPackageAtTag: "9.8.7" });
      expect(await deckVersionAtTag(seams, TAG)).toBe("9.8.7");
    });
  });

  test("verify leg reports every mismatch it finds", async () => {
    const { seams } = fakeSeams({ prodVersion: "2.10.0", deckVersion: "3.0.0", daemonSourceRev: "deadbeef", compareStatus: "behind" });
    const report = await runUpdateMachine(seams, { verifyOnly: true });
    const leg = report.legs[0]!;
    expect(leg.status).toBe("error");
    expect(leg.detail).toContain("prod app is 2.10.0");
    expect(leg.detail).toContain("deck --version is 3.0.0");
    expect(leg.detail).toContain("deadbeef, which does not contain");
  });

  test("a --tag override skips the latest-release resolution", async () => {
    const { seams, calls } = fakeSeams();
    const report = await runUpdateMachine(seams, { yes: true, tag: "v9.9.9" });
    expect(report.tag).toBe("v9.9.9");
    expect(calls.some((c) => c.includes("releases/latest"))).toBe(false);
  });

  test("a malformed --tag is refused before it ever reaches a URL or path", async () => {
    const { seams, calls } = fakeSeams();
    await expect(runUpdateMachine(seams, { yes: true, tag: "latest" })).rejects.toThrow(UserActionableError);
    expect(calls.some((c) => c.includes("latest"))).toBe(false);
  });

  test("a --tag shape that could break out of a URL or path segment is refused", async () => {
    const { seams, calls } = fakeSeams();
    await expect(runUpdateMachine(seams, { yes: true, tag: "v1.0.0/../../etc" })).rejects.toThrow(UserActionableError);
    expect(calls.some((c) => c.includes("etc"))).toBe(false);
  });

  describe("resolveTag and resolveCommit exit codes", () => {
    test("a failed gh api releases/latest call raises a UserActionableError, not a bare crash", async () => {
      const { seams } = fakeSeams();
      seams.exec = wrapExecFailing(seams.exec, "releases/latest");
      await expect(runUpdateMachine(seams, { yes: true })).rejects.toThrow(UserActionableError);
    });

    test("a failed gh api commits/<tag> call raises a UserActionableError, not a bare crash", async () => {
      const { seams } = fakeSeams();
      seams.exec = wrapExecFailing(seams.exec, "commits/");
      await expect(runUpdateMachine(seams, { yes: true })).rejects.toThrow(UserActionableError);
    });
  });

  describe("dev publish", () => {
    test("notarizes the scratch build, attaches the zip, then the merged checksum", async () => {
      const { seams, calls } = fakeSeams();
      const report = await runUpdateMachine(seams, { yes: true });
      const publish = report.legs.find((l) => l.id === "dev-publish")!;
      expect(publish).toEqual({
        id: "dev-publish",
        label: "dev app publish",
        status: "ok",
        detail: `${legacyBrand.devName}-2.11.0.zip notarized and attached to v2.11.0`,
      });
      expect(calls).toContain("xcrun notarytool history --keychain-profile mattstack-notary");
      expect(calls).toContain(`gh release upload v2.11.0 /work/${legacyBrand.devName}-2.11.0.zip --repo ${brand.repoSlug} --clobber`);
      expect(calls).toContain(`writeFile /work/sums/SHA256SUMS cafefeed  ${legacyBrand.devName}-2.11.0.zip`);
    });

    test("no notary profile skips only the publish leg, naming the one-time command", async () => {
      const { seams, calls } = fakeSeams({ notaryMissing: true });
      const report = await runUpdateMachine(seams, { yes: true });
      const publish = report.legs.find((l) => l.id === "dev-publish")!;
      expect(publish.status).toBe("skipped");
      expect(publish.detail).toContain("xcrun notarytool store-credentials mattstack-notary");
      expect(calls.some((c) => c.startsWith("scripts/release/notarize.sh"))).toBe(false);
      expect(report.legs.find((l) => l.id === "daemon")!.status).toBe("ok");
      expect(report.haltedAfter).toBeNull();
    });

    test("a lost connection to Apple is retried before the publish leg runs", async () => {
      const lost = { stderr: 'Error: NSURLErrorDomain Code=-1005 "The network connection was lost."', exitCode: 1 };
      const { seams, calls } = fakeSeams({ notaryReplies: [lost, lost, { stderr: "", exitCode: 0 }] });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "dev-publish")!.status).toBe("ok");
      expect(calls.filter((c) => c.startsWith("xcrun notarytool history")).length).toBe(3);
    });

    test("Apple out of reach on every try says so, not the keychain", async () => {
      const lost = { stderr: 'Error: NSURLErrorDomain Code=-1001 "The request timed out."', exitCode: 1 };
      const { seams, calls } = fakeSeams({ notaryReplies: [lost] });
      const report = await runUpdateMachine(seams, { yes: true });
      const publish = report.legs.find((l) => l.id === "dev-publish")!;
      expect(publish.status).toBe("skipped");
      expect(publish.detail).toContain("Apple's notary service");
      expect(publish.detail).toContain("The request timed out.");
      expect(publish.detail).not.toContain("store-credentials");
      expect(calls.filter((c) => c.startsWith("xcrun notarytool history")).length).toBe(3);
    });

    test("any other notarytool refusal shows notarytool's own words", async () => {
      const { seams, calls } = fakeSeams({ notaryReplies: [{ stderr: "Error: HTTP status code: 401. Invalid credentials.", exitCode: 1 }] });
      const report = await runUpdateMachine(seams, { yes: true });
      const publish = report.legs.find((l) => l.id === "dev-publish")!;
      expect(publish.status).toBe("skipped");
      expect(publish.detail).toContain("Invalid credentials");
      expect(calls.filter((c) => c.startsWith("xcrun notarytool history")).length).toBe(1);
    });

    test("an Apple service error is retried, and the blocker names the error over the advice after it", async () => {
      const outage = { stderr: "Error: internalError(statusCode: Optional(500), message: nil)\nPlease try again at a later time.", exitCode: 1 };
      const { seams, calls } = fakeSeams({ notaryReplies: [outage] });
      const report = await runUpdateMachine(seams, { yes: true });
      const publish = report.legs.find((l) => l.id === "dev-publish")!;
      expect(publish.status).toBe("skipped");
      expect(publish.detail).toContain("Apple's notary service");
      expect(publish.detail).toContain("statusCode: Optional(500)");
      expect(publish.detail).not.toContain("Please try again");
      expect(calls.filter((c) => c.startsWith("xcrun notarytool history")).length).toBe(3);
    });

    test("an Apple service error that clears on a retry lets the publish leg run", async () => {
      const outage = { stderr: "Error: internalError(statusCode: 503, message: nil)", exitCode: 1 };
      const { seams } = fakeSeams({ notaryReplies: [outage, { stderr: "", exitCode: 0 }] });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "dev-publish")!.status).toBe("ok");
    });

    test("a missing profile is asked about once, without retries", async () => {
      const { seams, calls } = fakeSeams({ notaryMissing: true });
      await runUpdateMachine(seams, { yes: true });
      expect(calls.filter((c) => c.startsWith("xcrun notarytool history")).length).toBe(1);
    });

    test("no notary profile is not a prompt: there is nothing to approve", async () => {
      const { seams } = fakeSeams({ notaryMissing: true });
      const asked: string[] = [];
      seams.confirm = async (message) => {
        asked.push(message);
        return true;
      };
      await runUpdateMachine(seams, {});
      expect(asked.some((m) => m.includes("dev app publish"))).toBe(false);
    });

    test("a failed upload is an error that does not halt the later legs", async () => {
      const { seams } = fakeSeams({ publishUploadExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "dev-publish")!.status).toBe("error");
      expect(report.legs.find((l) => l.id === "checkout-sync")!.status).toBe("ok");
      expect(report.legs.find((l) => l.id === "served-suite")!.status).toBe("ok");
      expect(report.haltedAfter).toBeNull();
      expect(report.ok).toBe(false);
    });

    test("a SHA256SUMS write that throws is an error that does not halt the later legs", async () => {
      const { seams } = fakeSeams();
      seams.writeFile = async () => {
        throw new Error("ENOSPC: no space left on device");
      };
      const report = await runUpdateMachine(seams, { yes: true });
      const publish = report.legs.find((l) => l.id === "dev-publish")!;
      expect(publish.status).toBe("error");
      expect(publish.detail).toContain("writing the merged SHA256SUMS failed: ENOSPC");
      expect(report.legs.find((l) => l.id === "checkout-sync")!.status).toBe("ok");
      expect(report.legs.find((l) => l.id === "served-suite")!.status).toBe("ok");
      expect(report.haltedAfter).toBeNull();
    });

    test("skipped when the dev bundle build failed", async () => {
      const { seams, calls } = fakeSeams({ buildExit: 1 });
      const report = await runUpdateMachine(seams, { yes: true });
      expect(report.legs.find((l) => l.id === "dev-bundle")!.status).toBe("error");
      expect(report.legs.find((l) => l.id === "dev-publish")!.status).toBe("skipped");
      expect(calls.some((c) => c.startsWith("scripts/release/notarize.sh"))).toBe(false);
    });

    test("skipped, without a prompt, when the dev bundle leg was declined", async () => {
      const { seams, calls } = fakeSeams();
      const asked: string[] = [];
      seams.confirm = async (message) => {
        asked.push(message);
        return !message.includes("dev bundle");
      };
      const report = await runUpdateMachine(seams, {});
      const publish = report.legs.find((l) => l.id === "dev-publish")!;
      expect(publish.status).toBe("skipped");
      expect(publish.detail).toContain("the dev app was not built in this run");
      expect(asked.some((m) => m.includes("dev app publish"))).toBe(false);
      expect(calls.some((c) => c.startsWith("scripts/release/notarize.sh"))).toBe(false);
    });

    test("the release build passes MS_DEV_RELEASE_BUILD=1", async () => {
      const { seams, execOpts } = fakeSeams();
      await runUpdateMachine(seams, { yes: true });
      const build = execOpts.find((e) => e.cmd === "rt-tray/build.sh dev")!;
      expect(build.opts?.env?.MS_DEV_RELEASE_BUILD).toBe("1");
    });
  });
});

describe("runDevAppRebuild", () => {
  test("a ref rebuild does not mark the build as a release build", async () => {
    const { seams, execOpts } = fakeSeams();
    await runDevAppRebuild(seams, "main");
    const build = execOpts.find((e) => e.cmd === "rt-tray/build.sh dev")!;
    expect(build.opts?.env?.MS_DEV_RELEASE_BUILD).toBeUndefined();
  });

  test("a ref rebuild packages both editor extensions and hands them to build.sh", async () => {
    const { seams, execOpts } = fakeSeams();
    await runDevAppRebuild(seams, "main");
    expect(execOpts.filter((e) => e.cmd.startsWith("bunx vsce package"))).toHaveLength(2);
    const env = execOpts.find((e) => e.cmd === "rt-tray/build.sh dev")!.opts?.env;
    expect(env?.RT_VSIX).toMatch(/\/rt-dev-bundle\/extensions\/vscode\/rt-context\/rt-context\.vsix$/);
    expect(env?.RT_SKILL_BLOCKS_VSIX).toMatch(/\/rt-dev-bundle\/extensions\/vscode\/skill-blocks\/skill-blocks\.vsix$/);
  });

  test("resolves the ref and runs only the dev-bundle leg at that sha", async () => {
    const { seams, calls } = fakeSeams();
    const { sha, result } = await runDevAppRebuild(seams, "main");
    expect(sha).toBe(RELEASED_SHA);
    expect(result.id).toBe("dev-bundle");
    expect(result.status).toBe("ok");
    expect(calls).toContain(`gh api repos/${brand.repoSlug}/commits/main --jq .sha`);
    expect(calls).toContain(`git checkout ${RELEASED_SHA}`);
    expect(calls.some((c) => c.startsWith("rt-tray/build.sh dev"))).toBe(true);
    expect(calls.some((c) => c.includes(`/Applications/${PROD_BUNDLE}`))).toBe(false);
    expect(calls.some((c) => c.startsWith("rt daemon") || c.startsWith("git pull"))).toBe(false);
  });

  test(`swaps in the bundle build.sh actually writes, rt-tray/${DEV_BUNDLE}`, async () => {
    const { seams, calls } = fakeSeams();
    await runDevAppRebuild(seams, "main");
    expect(calls).toContain(`ditto /work/rt-dev-bundle/rt-tray/${DEV_BUNDLE} /Applications/${DEV_BUNDLE}`);
  });

  test("kickstarts the dev deck helper after the relaunch, since a same-version rebuild never restarts helpers", async () => {
    const { seams, calls } = fakeSeams();
    const { result } = await runDevAppRebuild(seams, "main");
    const kick = calls.indexOf("launchctl kickstart -k gui/501/com.mattstack.deck.dev");
    expect(kick).toBeGreaterThan(calls.indexOf(OPEN_DEV_APP));
    expect(result.detail).toContain("deck helper and managed apps restarted");
  });

  test("restarts deck's managed apps after the deck helper, since they run the replaced bundle's bun", async () => {
    const { seams, calls } = fakeSeams();
    const { result } = await runDevAppRebuild(seams, "main");
    const kick = calls.indexOf("launchctl kickstart -k gui/501/com.mattstack.deck.dev");
    const managed = calls.indexOf(`${DEV_DECK} restart --managed`);
    expect(managed).toBeGreaterThan(kick);
    expect(result.status).toBe("ok");
    expect(result.detail).toContain("managed apps restarted");
  });

  test("waits for deck to answer, then restarts managed apps once", async () => {
    const { seams, calls } = fakeSeams({
      failExactCmd: `${DEV_DECK} list`,
      failExactOccurrence: 1,
    });
    await runDevAppRebuild(seams, "main");
    const list = calls.filter((c) => c === `${DEV_DECK} list`).length;
    const restarts = calls.filter((c) => c === `${DEV_DECK} restart --managed`).length;
    expect(list).toBe(2);
    expect(restarts).toBe(1);
  });

  test("a managed-app restart that reports a failure is an error leg, run once, never retried", async () => {
    const { seams, calls } = fakeSeams({ failExactCmd: `${DEV_DECK} restart --managed` });
    const { result } = await runDevAppRebuild(seams, "main");
    expect(result.status).toBe("error");
    expect(result.detail).toContain("restart --managed");
    expect(calls.filter((c) => c.endsWith("deck restart --managed")).length).toBe(1);
  });

  test("a deck kickstart that keeps failing is an error leg naming the command", async () => {
    const { seams, calls } = fakeSeams({ failExactCmd: "launchctl kickstart -k gui/501/com.mattstack.deck.dev" });
    const { result } = await runDevAppRebuild(seams, "main");
    expect(result.status).toBe("error");
    expect(result.detail).toContain("launchctl kickstart");
    expect(calls.filter((c) => c.startsWith("launchctl kickstart")).length).toBe(3);
  });

  test("a deck kickstart that fails once while the relaunched app settles is retried", async () => {
    const { seams } = fakeSeams({ failExactCmd: "launchctl kickstart -k gui/501/com.mattstack.deck.dev", failExactOccurrence: 1 });
    const { result } = await runDevAppRebuild(seams, "main");
    expect(result.status).toBe("ok");
  });

  test("a failed leg never kickstarts the deck helper", async () => {
    const { seams, calls } = fakeSeams({ buildExit: 1 });
    await runDevAppRebuild(seams, "main");
    expect(calls.some((c) => c.startsWith("launchctl kickstart"))).toBe(false);
  });

  test("assertDevAppRef accepts branches, tags, and shas and refuses path or flag shapes", () => {
    for (const good of ["main", "renovate/deps", "v2.11.0", "abc123"]) expect(() => assertDevAppRef(good)).not.toThrow();
    for (const bad of ["../x", "-rf", "a b", "", "a..b", "pull/403/head"]) expect(() => assertDevAppRef(bad)).toThrow(UserActionableError);
  });

  test("a failed build is an error leg, and the running app is never touched", async () => {
    const { seams, calls } = fakeSeams({ buildExit: 1 });
    const { result } = await runDevAppRebuild(seams, "main");
    expect(result.status).toBe("error");
    expect(calls.some((c) => c.startsWith("kill") || c.startsWith("mv") || c.startsWith("ditto"))).toBe(false);
  });

  test("a ref that could break out of the URL path or read as a flag is refused before any call", async () => {
    for (const bad of ["../../etc", "-rf", "main branch", ""]) {
      const { seams, calls } = fakeSeams();
      await expect(runDevAppRebuild(seams, bad)).rejects.toThrow(UserActionableError);
      expect(calls).toEqual([]);
    }
  });
});

// --- Small exec-wrapping helpers for tests that need to fail exactly one call. ---

function wrapExecFailing(
  inner: UpdateMachineSeams["exec"],
  matchSubstring: string,
): UpdateMachineSeams["exec"] {
  return (argv, opts) => {
    if (argv.join(" ").includes(matchSubstring)) return Promise.resolve({ stdout: "", stderr: "gh: not found", exitCode: 1 });
    return inner(argv, opts);
  };
}

function wrapExecFailingTargetedRestart(inner: UpdateMachineSeams["exec"]): UpdateMachineSeams["exec"] {
  return (argv, opts) => {
    const cmd = argv.join(" ");
    if (cmd.startsWith(`${DEV_DECK} restart `) && cmd !== `${DEV_DECK} restart --managed`) {
      return Promise.resolve({ stdout: "", stderr: "socket blip", exitCode: 1 });
    }
    return inner(argv, opts);
  };
}

/** Lets the served-suite leg's deck list calls succeed, but fails it once the verify leg re-checks (its second overall invocation onward). */
function wrapExecAllowFirstDeckList(inner: UpdateMachineSeams["exec"]): UpdateMachineSeams["exec"] {
  let seen = 0;
  return (argv, opts) => {
    const cmd = argv.join(" ");
    if (cmd === `${DEV_DECK} list`) {
      seen++;
      if (seen > 1) return Promise.resolve({ stdout: "", stderr: "daemon gone", exitCode: 1 });
    }
    return inner(argv, opts);
  };
}

describe("parseManagedDeckApps", () => {
  test("reads the rt-owned rows from a real deck 1.0.7 `deck list`", () => {
    const raw = readFileSync(join(import.meta.dir, "fixtures", "deck-list-1.0.7.txt"), "utf8");
    expect(parseManagedDeckApps(raw)).toEqual({ apps: ["boxscore", "gitq", "board", "console", "chat"] });
  });

  test("an issue or public-origin suffix after the owner keeps the row", () => {
    const raw = `${"board".padEnd(24)} ${"11006".padEnd(6)} ${"DOWN".padEnd(5)} rt !edge [public:railway/live]\n`;
    expect(parseManagedDeckApps(raw)).toEqual({ apps: ["board"] });
  });

  test("user, platform, and unregistered rows are not managed", () => {
    const owners = ["user", "deck", "local", "unregistered"];
    const raw = owners.map((owner, i) => `${`app${i}`.padEnd(24)} ${"-".padEnd(6)} ${"-".padEnd(5)} ${owner}`).join("\n");
    expect(parseManagedDeckApps(raw)).toEqual({ apps: [] });
  });

  test("a line that is not a deck row fails closed instead of reading as no apps", () => {
    const result = parseManagedDeckApps("deck: could not reach the deck API\n");
    expect("error" in result ? result.error : "").toContain("could not reach the deck API");
  });
});

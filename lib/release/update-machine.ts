/**
 * rt release update-machine... the rt:release skill's update-machine step as
 * one verb: bring this developer's own machine (prod app, dev bundle,
 * checkout sync, daemon, and the served suite) up to a released tag, in that
 * order, with a verification sweep at the end. On the maintainer's Mac it also
 * publishes the notarized dev app it built to the release.
 *
 * Every external effect goes through UpdateMachineSeams so this module stays
 * pure and testable; the real seams (network, exec, prompts, chat) live in
 * the command shell.
 */
import { homedir } from "os";
import { join } from "path";
import { UserActionableError } from "../errors.ts";
import type { RunResult } from "../subprocess.ts";
import {
  devAppAnchor,
  bundleInDir,
  execTail,
  installedAppPath,
  pgrepPids,
  replaceApp,
  swapDevApp,
  type AppSwapSeams,
} from "./app-swap.ts";
import { publishDevApp } from "./dev-publish.ts";
import { packageEditorExtensions } from "./editor-extensions.ts";
import { brand } from "../../packages/brand/src/index.ts";

export type LegId = "prod-app" | "dev-bundle" | "dev-publish" | "checkout-sync" | "daemon" | "served-suite" | "verify";
export type LegStatus = "ok" | "skipped" | "aborted" | "error" | "planned";

export interface LegResult {
  id: LegId;
  label: string;
  status: LegStatus;
  detail: string;
}

export interface UpdateMachineReport {
  tag: string;
  legs: LegResult[];
  /** The label of the first leg that ended aborted/error, halting every later state-changing leg; null when nothing halted. */
  haltedAfter: string | null;
  ok: boolean;
}

export interface UpdateMachineOptions {
  tag?: string;
  plan?: boolean;
  verifyOnly?: boolean;
  yes?: boolean;
}

export interface UpdateMachineSeams extends AppSwapSeams {
  /** This rt checkout's root, for reading its own rt-tray/deps.lock (the deck version pin). */
  repoRoot: string;
  /** The shared checkout (`~/Documents/GitHub/mattstack`, or the older `repo-tools` folder) the dev daemon and deck's from-source apps run from. */
  sharedCheckoutPath: string;
  /** A scratch directory for the downloaded dmg and the dev-bundle clone; empty when no mutating leg will run. */
  workDir: string;
  /** Numeric uid for the launchd gui/<uid>/... domain (process.getuid() in the real seam). */
  uid: number;
  /** True only when a human can answer a confirm prompt right now (a real TTY, RT_BATCH unset). */
  isTTY: boolean;
  download(url: string, destPath: string): Promise<void>;
  readFile(path: string): string | null;
  writeFile(path: string, content: string): Promise<void>;
  /** The notarytool keychain profile the dev-publish leg signs in with (NOTARY_PROFILE, else mattstack-notary). */
  notaryProfile: string;
  confirm(message: string): Promise<boolean>;
  /** Posts to the #rt chat room; returns whether the post succeeded. */
  announce(message: string): Promise<boolean>;
  clock(): Date;
}

export const RELEASE_REPO = brand.repoSlug;
export const CHAT_ROOM = "rt";
const DEV_DECK_LABEL = "com.mattstack.deck.dev";

/** The deck serving this Mac is the bundle's own; a `deck` on PATH can be a stale hand install. */
async function bundleDeck(seams: UpdateMachineSeams, devNotRunning: boolean): Promise<string> {
  return `${await installedAppPath(seams, devNotRunning ? "prod" : "dev")}/Contents/Helpers/deck`;
}

const PROD_APP_LABEL = "prod app update";
const DEV_BUNDLE_LABEL = "dev bundle rebuild";
const DEV_PUBLISH_LABEL = "dev app publish";
const CHECKOUT_SYNC_LABEL = "shared checkout sync";
const DAEMON_LABEL = "daemon restart";
const SERVED_SUITE_LABEL = "served suite restart";
const VERIFY_LABEL = "verification sweep";

/** deck's from-source apps this machine serves; each one's registry entry is re-pointed at the shared checkout when it still names the old one. */
export const REGISTERED_APPS = ["board", "console", "chat", "boxscore", "deck"] as const;

interface ReleaseContext {
  tag: string;
  ver: string;
  sha: string;
}

function errorLeg(id: LegId, label: string, detail: string): LegResult {
  return { id, label, status: "error", detail };
}
function okLeg(id: LegId, label: string, detail: string): LegResult {
  return { id, label, status: "ok", detail };
}
function abortedLeg(id: LegId, label: string, detail: string): LegResult {
  return { id, label, status: "aborted", detail };
}
function skippedLeg(id: LegId, label: string, detail: string): LegResult {
  return { id, label, status: "skipped", detail };
}

function versionFromTag(tag: string): string {
  return tag.replace(/^v/, "");
}

async function resolveTag(seams: UpdateMachineSeams, explicit?: string): Promise<string> {
  if (explicit) {
    if (!/^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(explicit)) {
      throw new UserActionableError("update-machine-bad-tag", `"${explicit}" is not a release tag`, {}, { why: "A release tag looks like v2.19.0." });
    }
    return explicit;
  }
  const r = await seams.exec(["gh", "api", `repos/${RELEASE_REPO}/releases/latest`, "--jq", ".tag_name"]);
  if (r.exitCode !== 0) {
    throw new UserActionableError("update-machine-resolve-tag-failed", `rt could not find the latest release: ${execTail(r)}`);
  }
  const tag = r.stdout.trim();
  if (!tag) throw new UserActionableError("update-machine-resolve-tag-failed", "GitHub did not name the latest release");
  return tag;
}

async function resolveCommit(seams: UpdateMachineSeams, tag: string): Promise<string> {
  const r = await seams.exec(["gh", "api", `repos/${RELEASE_REPO}/commits/${tag}`, "--jq", ".sha"]);
  if (r.exitCode !== 0) {
    throw new UserActionableError("update-machine-resolve-commit-failed", `rt could not find the commit for ${tag}: ${execTail(r)}`);
  }
  const sha = r.stdout.trim();
  if (!sha) throw new UserActionableError("update-machine-resolve-commit-failed", `GitHub did not give the commit for ${tag}`);
  return sha;
}

function parseShaSums(content: string, filename: string): string | null {
  for (const line of content.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === filename) return parts[0]!;
  }
  return null;
}

/** hdiutil attach -plist emits an XML plist, not JSON; -quiet (dropped here) closes
 *  stdout entirely, so this is the only way to learn the real mount point.
 *  system-entities' order is filesystem-dependent (HFS+ lists the whole-disk
 *  GUID_partition_scheme entity last; APFS, what the real release dmg uses,
 *  lists it first), so the detach fallback just takes the last dev-entry in
 *  the plist: hdiutil detach accepts any dev-entry belonging to the
 *  attachment as a target for detaching the whole thing, so which one this
 *  picks doesn't matter. */
function parseAttachPlist(xml: string): { mountPoint: string | null; device: string | null } {
  const mountPoint = xml.match(/<key>mount-point<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? null;
  const devEntries = [...xml.matchAll(/<key>dev-entry<\/key>\s*<string>([^<]+)<\/string>/g)].map((m) => m[1]!);
  const device = devEntries.at(-1) ?? null;
  return { mountPoint, device };
}

function parseDaemonSourceRev(stdout: string): string | null {
  try {
    const data = (JSON.parse(stdout) as { data?: { identity?: { sourceRev?: string | null } } }).data;
    return data?.identity?.sourceRev ?? null;
  } catch {
    return null;
  }
}

/** The daemon's sourceRev and the target sha can be abbreviated to different
 *  lengths (git rev-parse --short vs a full sha), so neither side is assumed
 *  longer: a match is either prefixing the other. */
function revMatches(sourceRev: string, target: string): boolean {
  return sourceRev.startsWith(target) || target.startsWith(sourceRev);
}

/** GitHub's compare status for base...head: "ahead" or "identical" means head contains base. */
async function compareContains(seams: UpdateMachineSeams, base: string, head: string): Promise<{ status: string } | { error: string }> {
  const r = await seams.exec(["gh", "api", `repos/${RELEASE_REPO}/compare/${base}...${head}`, "--jq", ".status"]);
  if (r.exitCode === 0) return { status: r.stdout.trim() };
  const hint = /HTTP 404/.test(r.stderr) ? " (commit not on GitHub; is the shared checkout on an unpushed commit?)" : "";
  return { error: `${execTail(r)}${hint}` };
}

/** The dev daemon runs whatever the shared checkout holds, and main keeps
 *  moving during a release, so a later main that contains the released
 *  commit is as current as the tag itself. The checkout can also sit on
 *  another lane's pushed branch, which may contain the release without
 *  being merged, so the rev must also be on main. */
async function daemonRevCheck(
  seams: UpdateMachineSeams,
  sourceRev: string,
  sha: string,
): Promise<{ ok: true; exact: boolean } | { ok: false; reason: string }> {
  if (revMatches(sourceRev, sha)) return { ok: true, exact: true };
  if (!/^[0-9a-f]{4,40}$/.test(sourceRev)) return { ok: false, reason: `daemon reports source rev "${sourceRev}", which is not a commit sha` };
  const release = await compareContains(seams, sha, sourceRev);
  if ("error" in release) return { ok: false, reason: `could not compare daemon source rev ${sourceRev} with ${sha.slice(0, 12)}: ${release.error}` };
  if (release.status !== "ahead" && release.status !== "identical") {
    return { ok: false, reason: `daemon reports source rev ${sourceRev}, which does not contain ${sha.slice(0, 12)} (${release.status || "no status"})` };
  }
  const main = await compareContains(seams, sourceRev, "main");
  if ("error" in main) return { ok: false, reason: `could not compare daemon source rev ${sourceRev} with main: ${main.error}` };
  if (main.status !== "ahead" && main.status !== "identical") {
    return { ok: false, reason: `daemon source rev ${sourceRev} contains ${sha.slice(0, 12)} but is not on main (${main.status || "no status"})` };
  }
  return { ok: true, exact: false };
}

/** The tag exists in the shared checkout only after checkout-sync's pull; a caller
 *  whose checkout-sync leg was skipped or halted still gets a readable error here,
 *  never a crash. */
export async function deckVersionAtTag(seams: UpdateMachineSeams, tag: string): Promise<string> {
  const show = await seams.exec(["git", "show", `${tag}:apps/deck/package.json`], { cwd: seams.sharedCheckoutPath });
  if (show.exitCode !== 0) throw new Error(`git show ${tag}:apps/deck/package.json failed: ${execTail(show)}`);
  return (JSON.parse(show.stdout) as { version: string }).version;
}

async function runCheckoutSyncLeg(seams: UpdateMachineSeams): Promise<LegResult> {
  const branch = (await seams.exec(["git", "branch", "--show-current"], { cwd: seams.sharedCheckoutPath })).stdout.trim();
  if (branch !== "main") {
    return abortedLeg("checkout-sync", CHECKOUT_SYNC_LABEL, `The shared checkout is on ${branch}, not main, so rt left it alone`);
  }
  const pull = await seams.exec(["git", "pull", "--ff-only"], { cwd: seams.sharedCheckoutPath });
  if (pull.exitCode !== 0) return errorLeg("checkout-sync", CHECKOUT_SYNC_LABEL, `git pull failed: ${execTail(pull)}`);
  const install = await seams.exec(["bun", "install", "--frozen-lockfile"], { cwd: seams.sharedCheckoutPath });
  if (install.exitCode !== 0) return errorLeg("checkout-sync", CHECKOUT_SYNC_LABEL, `bun install failed: ${execTail(install)}`);
  return okLeg("checkout-sync", CHECKOUT_SYNC_LABEL, "main pulled and installed");
}

/**
 * launchctl print has no start-time field. Nested sub-sections repeat their own
 * "state = active" lines, so only the FIRST (top-level) state/pid pair counts.
 */
function parseLaunchctlPid(stdout: string): number | null {
  const state = stdout.match(/^\s*state = (\S+)/m)?.[1];
  if (state !== "running") return null;
  const pid = stdout.match(/^\s*pid = (\d+)/m)?.[1];
  return pid ? Number(pid) : null;
}

function parsePsStartTime(stdout: string): Date | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** deck has no JSON list; its table row is `name port health owner`, with
 *  optional ` !source` issue and ` [public:...]` suffixes after the owner. */
const DECK_LIST_ROW = /^(\S+)\s+(?:\d+|-)\s+(?:up|DOWN|-)\s+(\S+)(?:\s.*)?$/;

/** The owner filter `deck restart --managed` applies; deck list does not print kind, so a non-service rt row would still count. */
const UNMANAGED_DECK_OWNERS = new Set(["user", "deck", "local", "unregistered"]);

export function parseManagedDeckApps(raw: string): { apps: string[] } | { error: string } {
  const apps: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const m = DECK_LIST_ROW.exec(line.trimEnd());
    if (!m) return { error: `deck list printed a line that is not an app row: ${line.trim().slice(0, 200)}` };
    if (!UNMANAGED_DECK_OWNERS.has(m[2]!)) apps.push(m[1]!);
  }
  return { apps };
}

async function managedAppNames(seams: UpdateMachineSeams, deck: string): Promise<{ apps: string[] } | { error: string }> {
  const r = await seams.exec([deck, "list"]);
  if (r.exitCode !== 0) return { error: `deck list failed: ${execTail(r)}` };
  // deck prints nothing and exits 0 when its API answers an error, and every
  // machine this runs on serves rt's apps, so an empty set is a failure.
  const parsed = parseManagedDeckApps(r.stdout);
  if ("apps" in parsed && parsed.apps.length === 0) return { error: "deck list reported no managed apps" };
  return parsed;
}

/** A live app runs as its live processes, never under `com.mattstack.deck.<app>`, so its pid there never cycles. */
export function parseLiveDeckApps(raw: string): string[] {
  try {
    const apps = (JSON.parse(raw) as { apps?: unknown }).apps;
    if (!Array.isArray(apps)) return [];
    return apps.map((a) => (a as { name?: unknown })?.name).filter((n): n is string => typeof n === "string");
  } catch {
    return [];
  }
}

/** A deck older than live mode has no `live` verb, and nothing on it is live. */
async function liveAppNames(seams: UpdateMachineSeams, deck: string): Promise<Set<string>> {
  const r = await seams.exec([deck, "live", "--json"]);
  return new Set(r.exitCode === 0 ? parseLiveDeckApps(r.stdout) : []);
}

function liveNote(live: string[]): string {
  if (live.length === 0) return "";
  if (live.length === 1) return `; ${live[0]} is live, so rt did not check its pid`;
  return `; ${live.join(", ")} are live, so rt did not check their pids`;
}

async function managedAppPid(seams: UpdateMachineSeams, app: string): Promise<number | null> {
  const r = await seams.exec(["launchctl", "print", `gui/${seams.uid}/com.mattstack.deck.${app}`]);
  return parseLaunchctlPid(r.stdout);
}

/** launchd carries no start-time field, so freshness after a restart is: pid changed, or (same pid) its process start time (from `ps`) postdates the marker. */
interface RestartWitness {
  marker: Date;
  baselinePids: Map<string, number | null>;
}

async function snapshotPids(seams: UpdateMachineSeams, apps: string[]): Promise<Map<string, number | null>> {
  const map = new Map<string, number | null>();
  for (const app of apps) map.set(app, await managedAppPid(seams, app));
  return map;
}

/** A NaN or unparseable ps timestamp fails the check rather than passing it, same as every other silent-fault path here. */
async function appIsFresh(seams: UpdateMachineSeams, app: string, witness: RestartWitness): Promise<boolean> {
  const pid = await managedAppPid(seams, app);
  if (pid === null) return false;
  if (pid !== witness.baselinePids.get(app)) return true;

  const ps = await seams.exec(["ps", "-p", String(pid), "-o", "lstart="]);
  const started = parsePsStartTime(ps.stdout);
  return started !== null && started.getTime() > witness.marker.getTime();
}

async function staleManagedApps(seams: UpdateMachineSeams, apps: string[], witness: RestartWitness): Promise<string[]> {
  const stale: string[] = [];
  for (const app of apps) {
    if (!(await appIsFresh(seams, app, witness))) stale.push(app);
  }
  return stale;
}

type NotaryProbe =
  | { kind: "ready" }
  | { kind: "no-profile" }
  | { kind: "unreachable"; error: string }
  | { kind: "refused"; error: string };

const NOTARY_PROBE_TRIES = 3;
const NOTARY_PROBE_WAIT_MS = 10_000;

const NOTARY_UNREACHABLE = /NSURLErrorDomain|timed out|network connection|could not connect|offline|HTTP status code: 5\d\d|statusCode: (Optional\()?5\d\d/i;

/** notarytool can end on advice ("Please try again later") after the error itself, so the line that names the error is the one worth showing. */
function diagnosticLine(stderr: string, stdout: string): string {
  for (const text of [stderr, stdout]) {
    const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
    const named = [...lines].reverse().find((l) => /error|HTTP|status/i.test(l));
    if (named) return named;
  }
  for (const text of [stderr, stdout]) {
    const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
    if (lines.length > 0) return lines[lines.length - 1]!;
  }
  return "";
}

/** `notarytool history` signs in to Apple over the network, so a dropped or timed-out call is not a missing profile. */
async function probeNotary(seams: UpdateMachineSeams): Promise<NotaryProbe> {
  let last: NotaryProbe = { kind: "no-profile" };
  for (let attempt = 0; attempt < NOTARY_PROBE_TRIES; attempt++) {
    if (attempt > 0) await seams.sleep(NOTARY_PROBE_WAIT_MS * attempt);
    const r = await seams.exec(["xcrun", "notarytool", "history", "--keychain-profile", seams.notaryProfile], { timeoutMs: 60_000 });
    if (r.exitCode === 0) return { kind: "ready" };
    const text = `${r.stderr}\n${r.stdout}`;
    if (/No Keychain password item found|User interaction is not allowed|keychain/i.test(text)) return { kind: "no-profile" };
    if (!NOTARY_UNREACHABLE.test(text) && text.trim() !== "") {
      return { kind: "refused", error: diagnosticLine(r.stderr, r.stdout) };
    }
    last = { kind: "unreachable", error: diagnosticLine(r.stderr, r.stdout) || "notarytool gave no answer" };
  }
  return last;
}

function notaryBlocker(probe: Exclude<NotaryProbe, { kind: "ready" }>, profile: string): string {
  switch (probe.kind) {
    case "no-profile":
      return `Not run: could not read the notary profile ${profile}. If the login keychain is locked, unlock it and run this again; if the profile was never saved, save it once with: xcrun notarytool store-credentials ${profile}`;
    case "unreachable":
      return `Not run: Apple's notary service did not answer after ${NOTARY_PROBE_TRIES} tries (${probe.error}). Run this again later: rt release update-machine --yes`;
    case "refused":
      return `Not run: notarytool could not sign in with the profile ${profile}: ${probe.error}`;
  }
}

/** `deck restart` kicks a relaunch off; it is not a readiness guarantee. A single
 *  immediate check catches an app still mid-relaunch as stale, so this polls
 *  briefly before giving up on it. */
async function waitForFreshApps(seams: UpdateMachineSeams, apps: string[], witness: RestartWitness, attempts: number, delayMs: number): Promise<string[]> {
  let stale = await staleManagedApps(seams, apps, witness);
  for (let i = 1; i < attempts && stale.length > 0; i++) {
    await seams.sleep(delayMs);
    stale = await staleManagedApps(seams, apps, witness);
  }
  return stale;
}

async function runProdAppLeg(seams: UpdateMachineSeams, ctx: ReleaseContext): Promise<LegResult> {
  const sumsPath = `${seams.workDir}/SHA256SUMS`;
  const download = async (name: string, dest: string): Promise<LegResult | null> => {
    try {
      await seams.download(`https://github.com/${RELEASE_REPO}/releases/download/${ctx.tag}/${name}`, dest);
      return null;
    } catch (err) {
      return errorLeg("prod-app", PROD_APP_LABEL, `download failed: ${String((err as Error).message ?? err)}`);
    }
  };

  const sumsFailed = await download("SHA256SUMS", sumsPath);
  if (sumsFailed) return sumsFailed;
  // The release names its disk image under the product name it shipped with,
  // which can be an earlier or a later name than this CLI's.
  const sums = seams.readFile(sumsPath) ?? "";
  const names = seams.brand ?? brand;
  const listed = names.allNames
    .map((n) => `${n}-${ctx.ver}.dmg`)
    .map((name) => ({ name, sha: parseShaSums(sums, name) }))
    .find((d) => d.sha !== null);
  if (!listed) return errorLeg("prod-app", PROD_APP_LABEL, `${names.name}-${ctx.ver}.dmg not listed in SHA256SUMS`);
  const dmgName = listed.name;
  const expected = listed.sha!;
  const dmgPath = `${seams.workDir}/${dmgName}`;
  const dmgFailed = await download(dmgName, dmgPath);
  if (dmgFailed) return dmgFailed;

  const shaResult = await seams.exec(["shasum", "-a", "256", dmgPath]);
  const actual = shaResult.stdout.trim().split(/\s+/)[0] ?? "";
  if (actual !== expected) {
    return abortedLeg("prod-app", PROD_APP_LABEL, `sha256 mismatch for ${dmgName}: expected ${expected}, got ${actual || "nothing"}`);
  }

  // Never launches either copy: pre-2.8 updaters gate on ~/.local/bin/rt, and a
  // launched prod app's daemon seizes rt.sock from the dev daemon.
  const attach = await seams.exec(["hdiutil", "attach", dmgPath, "-nobrowse", "-plist"]);
  if (attach.exitCode !== 0) return errorLeg("prod-app", PROD_APP_LABEL, `hdiutil attach failed: ${execTail(attach)}`);

  const { mountPoint, device } = parseAttachPlist(attach.stdout);
  const detachTarget = mountPoint ?? device;

  try {
    if (!mountPoint) return errorLeg("prod-app", PROD_APP_LABEL, "hdiutil attach succeeded but its plist named no mount point");

    const newApp = await bundleInDir(seams, mountPoint, "prod");
    if (!newApp) return errorLeg("prod-app", PROD_APP_LABEL, `no app in the disk image at ${mountPoint}`);

    // Over whichever name is on disk, never beside it: two bundles with one
    // bundle id confuse LaunchServices and the login items.
    const dest = await installedAppPath(seams, "prod");
    const replaceFailure = await replaceApp(seams, newApp, dest);
    if (replaceFailure) return errorLeg("prod-app", PROD_APP_LABEL, replaceFailure.error);

    return okLeg("prod-app", PROD_APP_LABEL, `${dest} replaced with ${ctx.tag} (sha256 verified)`);
  } finally {
    if (detachTarget) await seams.exec(["hdiutil", "detach", detachTarget, "-quiet"]);
  }
}

async function runDevBundleLeg(
  seams: UpdateMachineSeams,
  ctx: ReleaseContext,
  onNotRunning: () => void = () => {},
  release = false,
): Promise<LegResult> {
  const bundleDir = `${seams.workDir}/rt-dev-bundle`;

  const clone = await seams.exec(["git", "clone", `https://github.com/${RELEASE_REPO}.git`, bundleDir]);
  if (clone.exitCode !== 0) return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `git clone failed: ${execTail(clone)}`);

  const checkout = await seams.exec(["git", "checkout", ctx.sha], { cwd: bundleDir });
  if (checkout.exitCode !== 0) {
    return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `git checkout ${ctx.sha.slice(0, 12)} failed: ${execTail(checkout)}`);
  }

  // The clone is fresh, so the workspace has never been installed, and
  // fetch-deps.sh runs repo scripts whose imports reach workspace packages.
  const install = await seams.exec(["bun", "install", "--frozen-lockfile"], { cwd: bundleDir });
  if (install.exitCode !== 0) return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `bun install failed: ${execTail(install)}`);

  const fetchDeps = await seams.exec(["scripts/fetch-deps.sh", "arm64"], { cwd: bundleDir });
  if (fetchDeps.exitCode !== 0) {
    return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `fetch-deps.sh failed: ${execTail(fetchDeps)}`);
  }

  const buildApps = await seams.exec(["bun", "scripts/build-apps.ts", "--arch", "arm64"], { cwd: bundleDir });
  if (buildApps.exitCode !== 0) return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `scripts/build-apps.ts failed: ${execTail(buildApps)}`);

  let vsixEnv: Record<string, string>;
  try {
    vsixEnv = await packageEditorExtensions(seams.exec, bundleDir);
  } catch (err) {
    if (!(err instanceof UserActionableError)) throw err;
    return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, err.message);
  }

  const build = await seams.exec(["rt-tray/build.sh", "dev"], { cwd: bundleDir, env: { ...vsixEnv, ...(release ? { MS_DEV_RELEASE_BUILD: "1" } : {}) } });
  if (build.exitCode !== 0) return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `build.sh dev failed: ${execTail(build)}`);

  // Opening the dev app by hand takes the Mac over from mattstack.app, so it
  // is relaunched only when it was the app running before.
  const wasRunningBefore = (await pgrepPids(seams, devAppAnchor(seams.brand))).length > 0;
  if (!wasRunningBefore) onNotRunning();

  const built = await bundleInDir(seams, `${bundleDir}/rt-tray`, "dev");
  if (!built) return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `build.sh dev left no dev app in ${bundleDir}/rt-tray`);
  const dest = await installedAppPath(seams, "dev");
  const swap = await swapDevApp(seams, built, dest);
  if (!swap.ok) return errorLeg("dev-bundle", DEV_BUNDLE_LABEL, swap.error);
  if (!swap.wasRunning) {
    return okLeg("dev-bundle", DEV_BUNDLE_LABEL, `${dest} rebuilt at ${ctx.sha.slice(0, 12)}; not relaunched, it was not running`);
  }
  return okLeg("dev-bundle", DEV_BUNDLE_LABEL, `${dest} rebuilt at ${ctx.sha.slice(0, 12)} and relaunched (pid ${swap.pid})`);
}

/** The ref lands in a gh api URL path, so anything shaped like a path
 *  escape or a flag is refused before any call. A pull/ ref resolves through
 *  the API but its commit is absent from a plain clone, so it is refused too. */
export function assertDevAppRef(ref: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes("..") || ref.startsWith("pull/")) {
    throw new UserActionableError("dev-app-bad-ref", `"${ref}" is not a branch, tag or commit of the release repo`, {}, { why: "For a pull request, use its branch name." });
  }
}

/** The dev-bundle leg on its own, at any pushed ref of the rt repo rather
 *  than a released tag. The tray restarts its helpers only when the app
 *  version changes, and a dev build between releases keeps the last tag's
 *  version, so the deck helper is kickstarted here or it keeps running the
 *  replaced bundle's binary. The relaunched app may still be registering its
 *  agents, so a failed kickstart is retried briefly. */
export async function runDevAppRebuild(seams: UpdateMachineSeams, ref: string): Promise<{ sha: string; result: LegResult }> {
  assertDevAppRef(ref);
  const sha = await resolveCommit(seams, ref);
  const leg = await runDevBundleLeg(seams, { tag: ref, ver: "", sha });
  if (leg.status !== "ok") return { sha, result: leg };

  const kickstart: [string, ...string[]] = ["launchctl", "kickstart", "-k", `gui/${seams.uid}/${DEV_DECK_LABEL}`];
  let kick = await seams.exec(kickstart);
  for (let attempt = 1; attempt < 3 && kick.exitCode !== 0; attempt++) {
    await seams.sleep(1000);
    kick = await seams.exec(kickstart);
  }
  if (kick.exitCode !== 0) {
    return { sha, result: errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `${leg.detail}, but \`${kickstart.join(" ")}\` failed: ${execTail(kick)}`) };
  }

  // Managed apps run the bundle's Helpers/bun; one still running the binary
  // deleted with the old bundle loses its privacy grants (EPERM reading
  // ~/Documents). Retry only while the restarted deck is not answering:
  // restart --managed also fails when one app fails, and retrying that would
  // re-kill every healthy app each time.
  const deckCli = await bundleDeck(seams, false);
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await seams.exec([deckCli, "list"])).exitCode === 0) break;
    await seams.sleep(1000);
  }
  const managed: [string, ...string[]] = [deckCli, "restart", "--managed"];
  const restart = await seams.exec(managed);
  if (restart.exitCode !== 0) {
    return {
      sha,
      result: errorLeg("dev-bundle", DEV_BUNDLE_LABEL, `${leg.detail}; deck helper restarted, but \`${managed.join(" ")}\` failed: ${execTail(restart)}`),
    };
  }
  return { sha, result: okLeg("dev-bundle", DEV_BUNDLE_LABEL, `${leg.detail}; deck helper and managed apps restarted`) };
}

const ANNOUNCE_ATTEMPTS = 30;

/** The dev bundle leg's relaunch takes the daemon down for several seconds, and a
 *  chat post needs the daemon, so an announce straight after it fails until the
 *  daemon answers again. */
async function announceOnceDaemonAnswers(seams: UpdateMachineSeams, message: string): Promise<boolean> {
  for (let attempt = 0; attempt < ANNOUNCE_ATTEMPTS; attempt++) {
    if (attempt > 0) await seams.sleep(1000);
    if (await seams.announce(message)) return true;
  }
  return false;
}

async function runDaemonLeg(seams: UpdateMachineSeams, ctx: ReleaseContext): Promise<LegResult> {
  // The dev daemon serves other sessions; the announce must land before it restarts
  // out from under them, and a failed announce refuses the restart outright.
  const announced = await announceOnceDaemonAnswers(seams, `update-machine: restarting the rt daemon for ${ctx.tag} (${ctx.sha.slice(0, 12)})`);
  if (!announced) {
    return abortedLeg("daemon", DAEMON_LABEL, `The announcement in #${CHAT_ROOM} failed ${ANNOUNCE_ATTEMPTS} times, so rt did not restart the daemon`);
  }

  const restart = await seams.exec(["rt", "daemon", "restart"]);
  if (restart.exitCode !== 0) return errorLeg("daemon", DAEMON_LABEL, `rt daemon restart failed: ${execTail(restart)}`);

  const status = await seams.exec(["rt", "daemon", "status", "--json"]);
  const sourceRev = parseDaemonSourceRev(status.stdout);
  if (!sourceRev) return errorLeg("daemon", DAEMON_LABEL, "daemon reports no source rev (prod daemon?)");
  const rev = await daemonRevCheck(seams, sourceRev, ctx.sha);
  if (!rev.ok) return errorLeg("daemon", DAEMON_LABEL, rev.reason);
  return okLeg(
    "daemon",
    DAEMON_LABEL,
    rev.exact ? `daemon restarted and reports ${ctx.tag} (${sourceRev})` : `daemon restarted on ${sourceRev}, which contains ${ctx.tag}`,
  );
}

interface DeckRegistryFile {
  apps?: Record<string, { dev?: { workingDirectory?: string } }>;
}

function parseDeckRegistry(raw: string | null): DeckRegistryFile {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as DeckRegistryFile;
  } catch {
    return {};
  }
}

/** deck registers a linked app by its source checkout; a row still pointing at the
 *  old apps checkout serves stale source until it is re-pointed at the shared one. */
async function reregisterMovedApps(seams: UpdateMachineSeams, deck: string): Promise<LegResult | null> {
  const registryPath = join(process.env.HOME ?? homedir(), ".mattstack", "deck", "registry.json");
  const registry = parseDeckRegistry(seams.readFile(registryPath));
  for (const app of REGISTERED_APPS) {
    const wanted = `${seams.sharedCheckoutPath}/apps/${app}`;
    if (registry.apps?.[app]?.dev?.workingDirectory === wanted) continue;
    const register = await seams.exec([deck, "register", "--dir", wanted]);
    if (register.exitCode !== 0) {
      return errorLeg("served-suite", SERVED_SUITE_LABEL, `deck register --dir ${wanted} failed for ${app}: ${execTail(register)}`);
    }
  }
  return null;
}

interface ServedAppManifest {
  dev?: { build?: string };
  port?: number;
}

function servedAppManifest(seams: UpdateMachineSeams, app: string): ServedAppManifest {
  const raw = seams.readFile(`${seams.sharedCheckoutPath}/apps/${app}/mattstack.deck.json`);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as ServedAppManifest;
  } catch {
    return {};
  }
}

/** tsc reports on stdout and vite on stderr, so a build's failure reads from both, last lines only. */
function buildOutputTail(r: RunResult, lines = 15): string {
  const all = `${r.stdout}\n${r.stderr}`.split("\n").filter((line) => line.trim() !== "");
  return all.slice(-lines).join("\n") || "no output";
}

/**
 * deck restart keeps an app's last browser bundle, and a checkout that never
 * built one serves "not found", so every served app builds first. One failed
 * build does not stop the others: the restart still has to put every built
 * bundle under its matching server.
 */
async function buildServedApps(seams: UpdateMachineSeams): Promise<string[]> {
  const failures: string[] = [];
  for (const app of REGISTERED_APPS) {
    const build = servedAppManifest(seams, app).dev?.build;
    if (!build) continue;
    const cwd = `${seams.sharedCheckoutPath}/apps/${app}`;
    const r = await seams.exec(["/bin/sh", "-c", build], { cwd });
    if (r.exitCode !== 0) failures.push(`${app} did not build (${build} in ${cwd}):\n${buildOutputTail(r)}`);
  }
  return failures;
}

/** Only a checkout-sync that ran clean this run proves the checkout is on main with its packages installed. */
const NOT_BUILT = "; rt built nothing, since the shared checkout sync did not run clean this time";

/** A fresh pid only proves the server started; the page itself answers only once the app's build is in place. */
async function rootUrlProblems(seams: UpdateMachineSeams, apps: string[]): Promise<string[]> {
  const problems: string[] = [];
  for (const app of apps) {
    const port = servedAppManifest(seams, app).port;
    if (!port) continue;
    const url = `http://127.0.0.1:${port}/`;
    let code = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await seams.sleep(1000);
      code = (await seams.exec(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", url])).stdout.trim();
      if (code === "200") break;
    }
    if (code !== "200") problems.push(`${app} answered ${code || "nothing"} at ${url}`);
  }
  return problems;
}

async function runServedSuiteLeg(seams: UpdateMachineSeams, deck: string, checkoutSynced: boolean): Promise<{ result: LegResult; witness: RestartWitness | null }> {
  const registerFailure = await reregisterMovedApps(seams, deck);
  if (registerFailure) return { result: registerFailure, witness: null };
  const buildFailures = checkoutSynced ? await buildServedApps(seams) : [];
  const restart = await restartManagedApps(seams, deck);
  if (buildFailures.length > 0) {
    const after = restart.result.status === "ok" ? "rt restarted the managed apps anyway, so the ones that built serve their new bundles" : restart.result.detail;
    return { result: errorLeg("served-suite", SERVED_SUITE_LABEL, `${buildFailures.join("\n")}\n${after}`), witness: restart.witness };
  }
  if (checkoutSynced || restart.result.status !== "ok") return restart;
  return { ...restart, result: { ...restart.result, detail: `${restart.result.detail}${NOT_BUILT}` } };
}

async function restartManagedApps(seams: UpdateMachineSeams, deck: string): Promise<{ result: LegResult; witness: RestartWitness | null }> {
  const namesResult = await managedAppNames(seams, deck);
  if ("error" in namesResult) return { result: errorLeg("served-suite", SERVED_SUITE_LABEL, namesResult.error), witness: null };
  const liveNow = await liveAppNames(seams, deck);
  const live = namesResult.apps.filter((a) => liveNow.has(a));
  const apps = namesResult.apps.filter((a) => !liveNow.has(a));

  const baselinePids = await snapshotPids(seams, apps);
  const witness: RestartWitness = { marker: seams.clock(), baselinePids };

  const restartAll = await seams.exec([deck, "restart", "--managed"]);
  if (restartAll.exitCode !== 0) {
    return { result: errorLeg("served-suite", SERVED_SUITE_LABEL, `deck restart --managed failed: ${execTail(restartAll)}`), witness };
  }

  let stragglers = await waitForFreshApps(seams, apps, witness, 5, 500);
  if (stragglers.length > 0) {
    for (const app of stragglers) {
      const r = await seams.exec([deck, "restart", app]);
      if (r.exitCode !== 0) {
        return { result: errorLeg("served-suite", SERVED_SUITE_LABEL, `deck restart ${app} failed: ${execTail(r)}`), witness };
      }
    }
    stragglers = await waitForFreshApps(seams, apps, witness, 5, 500);
    if (stragglers.length > 0) {
      return {
        result: errorLeg("served-suite", SERVED_SUITE_LABEL, `pid did not cycle for: ${stragglers.join(", ")}`),
        witness,
      };
    }
  }

  return { result: okLeg("served-suite", SERVED_SUITE_LABEL, `managed apps built, restarted and every pid cycled${liveNote(live)}`), witness };
}

/** The dev app, its daemon and its source rev are this Mac's only when the dev app was running. */
const DEV_NOT_RUNNING = `the dev app was not running, so this Mac runs ${brand.bundleName("prod")}`;

async function runVerifyLeg(
  seams: UpdateMachineSeams,
  ctx: ReleaseContext,
  witness: RestartWitness | null,
  devNotRunning = false,
): Promise<LegResult> {
  const problems: string[] = [];

  const plist = await seams.exec(["defaults", "read", `${await installedAppPath(seams, "prod")}/Contents/Info.plist`, "CFBundleShortVersionString"]);
  const prodVersion = plist.stdout.trim();
  if (plist.exitCode !== 0 || prodVersion !== ctx.ver) problems.push(`prod app is ${prodVersion || "unknown"}, expected ${ctx.ver}`);

  let devPid: number | undefined;
  let sourceRev: string | null = null;
  if (!devNotRunning) {
    devPid = (await pgrepPids(seams, devAppAnchor(seams.brand)))[0];
    if (!devPid) problems.push("dev app has no running pid");

    const daemonStatus = await seams.exec(["rt", "daemon", "status", "--json"]);
    sourceRev = parseDaemonSourceRev(daemonStatus.stdout);
    if (!sourceRev) problems.push("daemon reports no source rev (prod daemon?)");
    else {
      const rev = await daemonRevCheck(seams, sourceRev, ctx.sha);
      if (!rev.ok) problems.push(rev.reason);
    }
  }

  const deck = await bundleDeck(seams, devNotRunning);
  const deckVersion = (await seams.exec([deck, "--version"])).stdout.trim();
  try {
    const deckAtTag = await deckVersionAtTag(seams, ctx.tag);
    if (deckVersion !== deckAtTag) problems.push(`deck --version is ${deckVersion || "unknown"}, the tree at ${ctx.tag} has ${deckAtTag}`);
  } catch (err) {
    problems.push((err as Error).message);
  }

  let staleNote = "";
  if (witness) {
    const namesResult = await managedAppNames(seams, deck);
    if ("error" in namesResult) {
      problems.push(namesResult.error);
    } else {
      const liveNow = await liveAppNames(seams, deck);
      staleNote = liveNote(namesResult.apps.filter((a) => liveNow.has(a)));
      const checked = namesResult.apps.filter((a) => !liveNow.has(a));
      const stale = await staleManagedApps(seams, checked, witness);
      if (stale.length > 0) problems.push(`managed app pid predates the restart: ${stale.join(", ")}`);
      problems.push(...(await rootUrlProblems(seams, checked)));
    }
  } else {
    staleNote = " (no restart marker this run; managed-app freshness not checked)";
  }

  if (problems.length > 0) return errorLeg("verify", VERIFY_LABEL, problems.join("; "));
  const devPart = devNotRunning
    ? ` (${DEV_NOT_RUNNING}: dev app and daemon source rev not checked)`
    : "";
  return okLeg(
    "verify",
    VERIFY_LABEL,
    devNotRunning
      ? `prod ${ctx.ver}, deck ${deckVersion} all current${devPart}${staleNote}`
      : `prod ${ctx.ver}, dev pid ${devPid}, daemon ${sourceRev}, deck ${deckVersion} all current${staleNote}`,
  );
}

function describePlannedLeg(id: LegId, tag: string): string {
  switch (id) {
    case "prod-app":
      return `Download the ${tag} app, check its checksum, and swap it in for the installed one without opening it`;
    case "dev-bundle":
      return `Build the dev app at ${tag} in a scratch folder, quit the running copy, swap the new one in, and reopen it if it was running`;
    case "dev-publish":
      return `Notarize that dev app, zip it, and attach it and its checksum to the ${tag} release`;
    case "checkout-sync":
      return "Pull main into the shared checkout and install its packages";
    case "daemon":
      return `Announce in #${CHAT_ROOM}, then restart the rt daemon and check that it runs ${tag}`;
    case "served-suite":
      return "Register any app whose entry does not match the shared checkout, build board, console, chat and boxscore there if the checkout sync ran clean, then restart every managed app; a failed build fails this step after the restart";
    case "verify":
      return "Check the app version, the dev app, the daemon, deck and every managed app, including that each app's page answers";
  }
}

async function gateLeg(seams: UpdateMachineSeams, yes: boolean | undefined, label: string): Promise<boolean> {
  if (yes) return true;
  return seams.confirm(`Run ${label}?`);
}

export async function runUpdateMachine(seams: UpdateMachineSeams, options: UpdateMachineOptions = {}): Promise<UpdateMachineReport> {
  if (options.plan && options.verifyOnly) {
    throw new UserActionableError("update-machine-plan-verify-only", "A run can plan or check, not both");
  }

  const tag = await resolveTag(seams, options.tag);
  const ver = versionFromTag(tag);

  if (options.verifyOnly) {
    const sha = await resolveCommit(seams, tag);
    const devNotRunning = (await pgrepPids(seams, devAppAnchor(seams.brand))).length === 0;
    const result = await runVerifyLeg(seams, { tag, ver, sha }, null, devNotRunning);
    return { tag, legs: [result], haltedAfter: null, ok: result.status === "ok" };
  }

  if (options.plan) {
    const legs: LegResult[] = (["prod-app", "dev-bundle", "dev-publish", "checkout-sync", "daemon", "served-suite", "verify"] as LegId[]).map((id) => ({
      id,
      label: {
        "prod-app": PROD_APP_LABEL,
        "dev-bundle": DEV_BUNDLE_LABEL,
        "dev-publish": DEV_PUBLISH_LABEL,
        "checkout-sync": CHECKOUT_SYNC_LABEL,
        daemon: DAEMON_LABEL,
        "served-suite": SERVED_SUITE_LABEL,
        verify: VERIFY_LABEL,
      }[id],
      status: "planned",
      detail: describePlannedLeg(id, tag),
    }));
    return { tag, legs, haltedAfter: null, ok: true };
  }

  if (!options.yes && !seams.isTTY) {
    throw new UserActionableError("update-machine-noninteractive", "rt will not change this Mac without a terminal to confirm each step", {}, {
      why: "Approve every step up front to run it anyway.",
      next: "rt release update-machine --yes",
    });
  }

  const sha = await resolveCommit(seams, tag);
  const ctx: ReleaseContext = { tag, ver, sha };
  // Checked before any leg changes the Mac, so a missing profile is known up front.
  const notary = await probeNotary(seams);
  const legs: LegResult[] = [];
  let haltedAfter: string | null = null;

  async function runGatedLeg(id: LegId, label: string, run: () => Promise<LegResult>, halts = true): Promise<void> {
    if (haltedAfter) {
      legs.push(skippedLeg(id, label, `Not run: the run stopped at ${haltedAfter}`));
      return;
    }
    if (!(await gateLeg(seams, options.yes, label))) {
      legs.push(skippedLeg(id, label, "You said no at the prompt"));
      return;
    }
    const result = await run();
    legs.push(result);
    if (halts && (result.status === "aborted" || result.status === "error")) haltedAfter = label;
  }

  await runGatedLeg("prod-app", PROD_APP_LABEL, () => runProdAppLeg(seams, ctx));
  // Read here, not in the dev-bundle leg: a declined or failed one never reaches its own pgrep.
  let devNotRunning = (await pgrepPids(seams, devAppAnchor(seams.brand))).length === 0;
  await runGatedLeg("dev-bundle", DEV_BUNDLE_LABEL, () => runDevBundleLeg(seams, ctx, () => { devNotRunning = true; }, true));
  const publishBlocker = notary.kind !== "ready"
    ? notaryBlocker(notary, seams.notaryProfile)
    : legs.find((l) => l.id === "dev-bundle")?.status !== "ok"
      ? "Not run: the dev app was not built in this run"
      : null;
  if (publishBlocker && !haltedAfter) {
    legs.push(skippedLeg("dev-publish", DEV_PUBLISH_LABEL, publishBlocker));
  } else {
    // A failed publish leaves this Mac as current as a clean one, so later legs still run.
    await runGatedLeg(
      "dev-publish",
      DEV_PUBLISH_LABEL,
      async () => {
        const r = await publishDevApp(seams, {
          bundleDir: `${seams.workDir}/rt-dev-bundle`,
          workDir: seams.workDir,
          tag: ctx.tag,
          version: ctx.ver,
          notaryProfile: seams.notaryProfile,
        });
        return r.ok ? okLeg("dev-publish", DEV_PUBLISH_LABEL, r.detail) : errorLeg("dev-publish", DEV_PUBLISH_LABEL, r.error);
      },
      false,
    );
  }
  await runGatedLeg("checkout-sync", CHECKOUT_SYNC_LABEL, () => runCheckoutSyncLeg(seams));
  if (devNotRunning) {
    legs.push(skippedLeg("daemon", DAEMON_LABEL,
      `not run: ${DEV_NOT_RUNNING}; ${brand.bundleName("prod")} keeps running the previous build until it is relaunched`));
  } else {
    await runGatedLeg("daemon", DAEMON_LABEL, () => runDaemonLeg(seams, ctx));
  }

  let witness: RestartWitness | null = null;
  await runGatedLeg("served-suite", SERVED_SUITE_LABEL, async () => {
    const checkoutSynced = legs.find((l) => l.id === "checkout-sync")?.status === "ok";
    const { result, witness: w } = await runServedSuiteLeg(seams, await bundleDeck(seams, devNotRunning), checkoutSynced);
    witness = w;
    return result;
  });

  // Read-only: always runs and reports, halt or no halt.
  legs.push(await runVerifyLeg(seams, ctx, witness, devNotRunning));

  const ok = legs.every((l) => l.status === "ok" || l.status === "skipped");
  return { tag, legs, haltedAfter, ok };
}

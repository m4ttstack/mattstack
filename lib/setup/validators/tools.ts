/**
 * tools-group validators — provisioned tools (herdr, claude, fast-browser),
 * bundled-but-optional ones (editor, Chrome, Mission Control), team-declared
 * tools from pack requirements.jsonc, and per-pack `pack.*` install rows.
 *
 * RULING R1 (canInstall deadlock): a `pack.<pack>` row is satisfiable only by
 * Install itself (the plugins.install step) — never by a user action outside
 * setup — so it is emitted required:false with a real optionalNote here; a
 * later composePlan(mode) does the id-keyed post-pass that flips it to
 * required:true once `setup status` runs post-install. Every other row in
 * this group has a user-doable remedy (sign in, install, download,
 * flip a setting) and is required exactly per the table below.
 *
 * RULING R-T8-L1a: every team-declared tool row is id'd `tool.team.<name>`
 * (not `tool.<name>`) — a pack declaring "herdr" or "chrome" as a tool must
 * never collide with this file's own built-in row ids.
 */

import { join, resolve } from "path";
import { isBrokenLauncher, resolveTool } from "../../deps/resolve.ts";
import { detectEditors } from "../../editors.ts";
import { joinNames, planEditorFonts } from "../editor-font.ts";
import { readSetupState } from "../state.ts";
import { BACKUP_TOOLS as BACKUP_TOOL_NAMES } from "../../state/backup-tools.ts";
import { BASE_PLUGINS, SUPERPOWERS_FORK, resolveBasePlugin } from "../base-plugins.ts";
import { applyStepAction, row, type Action, type Row } from "../contract.ts";
import { integrationDef } from "../integrations.ts";
import { callableBySkills, claudeJsonPath, linearServerNames, nameTaken, readClaudeConfig } from "../linear-mcp.ts";
import { parsePluginList, readServedPacks, type InstalledPack, type ServedPack } from "../pack-cache.ts";
import { activeTeamFor } from "../../team/active-team.ts";
import type { ExecResult, Probes } from "../probes.ts";
import type { HostArch, PackRequirements, ToolRequirement } from "../requirements.ts";
import { atLeast } from "../semver.ts";
import { fits, heldCopy, runnableEngine, type Floor } from "../../engine-floor.ts";
import { chromeInstalled } from "../chrome.ts";
import { mattstackFloor } from "../mattstack-floor.ts";
import { deployedProxyVersion, pinnedPortlessVersion, PORTLESS_LAUNCHD_PLIST, PROXY_INSTALLER_MISSING, PROXY_VERSION_PATH, proxyCaIsTrusted, proxyInstallerMissing, proxyPredatesMattstack } from "../steps/services.ts";
import { fetchHerdrBuilds, HERDR_MIN_BUILD, herdrVerdict, parseHerdrVersion } from "../herdr-builds.ts";
import { shellQuote } from "../../herdr-launch.ts";
import { FLOCK_TOOL, flockBelowFloor, flockNeedsMacos, installedFlock } from "../flock-install.ts";
import { homebrewHerdrs, isHomebrewHerdr, staleHerdrSessions } from "../herdr-install.ts";
import { VENDOR_INSTALLERS, vendorBinPath } from "../tools-install.ts";
import type { SecretPresence } from "./accounts.ts";
import { writingStyleRowFor } from "./writing-style.ts";
import { skillsOverridesRowFor } from "./skills-overrides.ts";
import { brand } from "../../../packages/brand/src/index.ts";

/** Every exec in this module is bounded: a hung team-declared `--version`, or a wedged herdr/claude subprocess, must surface as "error" (124), never hang `rt setup plan` forever. This is the bound for a quick `--version`/status probe; `fast-browser doctor` is slow by design and uses DOCTOR_TIMEOUT_MS instead. */
const PROBE_TIMEOUT_MS = 5000;
const HERDR_RELEASES_PAGE = "https://github.com/m4ttstack/herdr/releases/latest";
/** `fast-browser doctor --json` runs ~22 real checks (runtime checksum, extension load, pairing) and takes about 20s on a healthy machine, so PROBE_TIMEOUT_MS reads a healthy doctor as hung. Only this one call gets the longer bound; a doctor that genuinely hangs still surfaces as "error" at 45s instead of never. */
const DOCTOR_TIMEOUT_MS = 45_000;

export const CLAUDE_SIGNIN_ACTION: Action = { type: "run", label: "Sign in to Claude", verb: ["setup", "claude", "connect"] };
/** Only the claude binary gates Install; the sign-in waits for Finish. */
const SIGNIN_NOT_REQUIRED = { required: false, action: CLAUDE_SIGNIN_ACTION };
const CHROME_DOWNLOAD_ACTION: Action = { type: "open-url", label: "Download", url: "https://www.google.com/chrome/" };
const MISSION_CONTROL_SETTINGS_ACTION: Action = { type: "open-settings", label: "Open Keyboard Settings…", target: "keyboard" };

// ─── injectable seams ─────────────────────────────────────────────────────────

export interface ToolsSeams {
  resolveTool: typeof resolveTool;
  detectEditors: typeof detectEditors;
  /** The engine this rt runs; absent means the real one. */
  engine?: () => string | null;
}

const REAL_SEAMS: ToolsSeams = { resolveTool, detectEditors, engine: runnableEngine };

// ─── shared helpers ────────────────────────────────────────────────────────

/**
 * A real version, preferred over a bare number — "2026-08-22 build 1.2.3"
 * must yield "1.2.3", not the leading date's "2026" (the date has no dots,
 * so the dotted match skips past it to the actual version). Falls back to
 * the first bare number, then the trimmed stdout, so an unparseable input
 * still fails a floor compare closed rather than throwing.
 */
export function extractVersion(stdout: string): string {
  const trimmed = stdout.trim();
  const semverLike = trimmed.match(/[0-9]+\.[0-9]+(?:\.[0-9]+)*/);
  if (semverLike) return semverLike[0];
  const bare = trimmed.match(/[0-9]+/);
  return bare ? bare[0] : trimmed;
}

/** A tool's name with its version, or the bare name when the version is empty because the tool printed nothing. */
export function named(name: string, version: string): string {
  return version ? `${name} ${version}` : name;
}

function provisionedInstallAction(tool: string, label: "Install" | "Upgrade" = "Install"): Action {
  return { type: "install", label, tool, via: tool === "herdr" || tool === FLOCK_TOOL ? "download" : "vendor" };
}

function exec(p: Probes, argv: string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<ExecResult> {
  return p.exec(argv, { timeoutMs });
}

/** Narrows past "parses as JSON" to "has fields worth dereferencing" — an array and null both pass typeof "object" in JS. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ─── tool.flock ────────────────────────────────────────────────────────────

/** Any installed version is ready: rt never upgrades Flock, Sparkle does. A Mac below Flock's macOS floor can never install it, so there the row is optional and skipped. */
async function flockRow(p: Probes): Promise<Row> {
  const base = { id: "tool.flock", kind: "tool" as const, title: "Flock", why: "The Mac app for your herdr panes and agents.", required: true, recheck: "on-activate" as const };
  const installed = await installedFlock(p);
  if (installed) return row({ ...base, status: "ready", detail: named("Flock", installed.version ?? "") });
  if (await flockBelowFloor(p)) return row({ ...base, required: false, status: "skipped", detail: flockNeedsMacos() });
  return row({ ...base, status: "missing", detail: "Flock is not installed", action: provisionedInstallAction(FLOCK_TOOL) });
}

// ─── tool.herdr ────────────────────────────────────────────────────────────

/**
 * `herdr integration status` prints one line per KNOWN integration whether
 * installed or not — "claude: not installed (...)" contains the substring
 * "claude" too, so a bare `.includes("claude")` is always true. The actual
 * signal is the claude line's state word, which this parses out.
 */
function parseHerdrClaudeState(stdout: string): { known: boolean; installed: boolean; state: string } {
  const m = stdout.match(/^\s*claude:\s*([^\n(]+)/m);
  if (!m) return { known: false, installed: false, state: "" };
  const state = m[1]!.trim();
  return { known: true, installed: state.toLowerCase().startsWith("current"), state };
}

/** The first herdr on PATH ahead of ~/.local/bin that runs something else: neither a link to it nor a fork build at or past the minimum, either of which ends the scan. Homebrew's copy is the Homebrew row's. */
async function shadowingHerdr(p: Probes): Promise<string | null> {
  const own = vendorBinPath(p.home, "herdr");
  for (const dir of (p.env.PATH ?? "").split(":").filter((d) => d.length > 0)) {
    const candidate = join(dir, "herdr");
    if (candidate === own) return null;
    if (!p.exists(candidate)) continue;
    const target = p.readlink(candidate);
    if (target !== null && resolve(dir, target) === own) return null;
    if (target?.includes("/Cellar/herdr/")) continue;
    const reported = await exec(p, [candidate, "--version"]);
    if (reported.code === 0 && herdrVerdict(parseHerdrVersion(reported.stdout), null).kind === "current") return null;
    return candidate;
  }
  return null;
}

async function herdrRow(p: Probes, seams: ToolsSeams): Promise<Row> {
  const base = { id: "tool.herdr", kind: "tool" as const, title: "herdr", why: "Drives Herdr panes for remote-control and multi-agent workflows.", required: true };

  // The copy herdr.integration will run, so the row never reports on a different one.
  const herdr = seams.resolveTool(p, "herdr").exec ?? ["herdr"];
  const versionRes = await exec(p, [...herdr, "--version"]);
  if (versionRes.code === 127) return row({ ...base, status: "missing", detail: "herdr is not installed", action: provisionedInstallAction("herdr") });
  if (versionRes.code === 124) return row({ ...base, status: "error", detail: "herdr did not answer in time" });
  const upgrade = provisionedInstallAction("herdr", "Upgrade");
  if (versionRes.code !== 0) return row({ ...base, status: "error", detail: `Could not run herdr (exit ${versionRes.code})`, action: upgrade });

  const list = await fetchHerdrBuilds(p);
  const verdict = herdrVerdict(parseHerdrVersion(versionRes.stdout), list);
  const version = verdict.version;

  const brews = homebrewHerdrs(p);
  if (brews.length > 0 && verdict.kind === "current" && !isHomebrewHerdr(p, herdr, brews)) {
    return row({
      ...base,
      status: "invalid",
      detail: "Homebrew's herdr is still installed beside the mattstack build. Upgrade removes it",
      action: upgrade,
    });
  }
  if (brews.length > 0) return row({ ...base, status: "invalid", detail: "Homebrew's herdr would run instead of the mattstack build. Upgrade removes it", action: upgrade });
  if (verdict.kind === "stock") {
    const which = /^[0-9]/.test(version) ? named("herdr", version) : "herdr";
    return row({ ...base, status: "invalid", detail: `${which} is not the mattstack build. Upgrade installs ${verdict.target}`, action: upgrade });
  }

  const shadow = herdr[0] === vendorBinPath(p.home, "herdr") ? await shadowingHerdr(p) : null;
  if (shadow) {
    return row({
      ...base,
      status: "invalid",
      detail: `${shadow} would run instead of the mattstack build. rt did not make it, so rt left it alone`,
      action: { type: "steps", label: "Show steps…", steps: [`rm ${shellQuote(shadow)}`] },
    });
  }

  if (verdict.kind === "outdated" && verdict.belowMinimum) {
    return row({ ...base, status: "invalid", detail: `${named("herdr", version)} is older than ${HERDR_MIN_BUILD}, which ${brand.displayName} needs`, action: upgrade });
  }
  if (verdict.kind === "outdated") {
    return row({
      ...base,
      required: false,
      optionalNote: "Installed by Install (herdr.integration).",
      status: "needs-you",
      detail: `${named("herdr", version)} has a newer mattstack build, ${verdict.target}`,
      action: upgrade,
    });
  }

  const integrationRes = await exec(p, [...herdr, "integration", "status"]);
  if (integrationRes.code === 124) return row({ ...base, status: "error", detail: "herdr's integration check did not answer in time" });
  if (integrationRes.code !== 0) return row({ ...base, status: "error", detail: `Could not check herdr's Claude integration (exit ${integrationRes.code})` });

  const claude = parseHerdrClaudeState(integrationRes.stdout);
  if (!claude.known) return row({ ...base, status: "error", detail: "Could not tell whether herdr's Claude integration is installed" });
  const unchecked = verdict.checked ? "" : " (rt could not check for a newer build)";
  const stale = claude.installed ? await staleHerdrSessions(p, herdr, version, list) : [];
  if (stale && stale.length > 0) {
    return row({
      ...base,
      required: false,
      optionalNote: "herdr keeps working; panes end only when you restart it.",
      status: "needs-you",
      detail: "Restart herdr when your agents are done",
      action: { type: "run", label: "Restart herdr", verb: ["tools", "restart", "herdr"] },
    });
  }
  const unlisted = stale ? "" : " (rt could not check its running servers)";
  if (claude.installed) return row({ ...base, status: "ready", detail: `${named("herdr", version)}, Claude integration installed${unchecked}${unlisted}` });
  // Install's own herdr.integration step adds this; only the binary gates Install.
  return row({
    ...base,
    required: false,
    optionalNote: "Installed by Install (herdr.integration).",
    status: "needs-you",
    detail: `${named("herdr", version)}, Claude integration ${claude.state}`,
    action: { type: "run", label: "Install integration", verb: ["tools", "setup", "herdr"] },
  });
}

// ─── tool.claude ───────────────────────────────────────────────────────────

async function claudeRow(p: Probes): Promise<Row> {
  const base = { id: "tool.claude", kind: "tool" as const, title: "Claude Code", why: "Runs the agent sessions rt drives and hands work off to.", required: true, recheck: "on-activate" as const };

  const versionRes = await exec(p, ["claude", "--version"]);
  if (versionRes.code === 127) return row({ ...base, status: "missing", detail: "Claude Code is not installed", action: provisionedInstallAction("claude") });
  if (!p.exists(vendorBinPath(p.home, "claude"))) {
    return row({ ...base, status: "needs-you", detail: `Claude Code needs to be installed where ${brand.displayName} looks for it`, action: provisionedInstallAction("claude") });
  }
  if (versionRes.code === 124) return row({ ...base, status: "error", detail: "Claude Code did not answer in time" });
  if (versionRes.code !== 0) return row({ ...base, status: "error", detail: `Could not run Claude Code (exit ${versionRes.code})` });
  const version = extractVersion(versionRes.stdout);

  const authRes = await exec(p, ["claude", "auth", "status"]);
  if (authRes.code === 124) return row({ ...base, status: "error", detail: "Claude Code's sign-in check did not answer in time" });

  // `claude auth status` exits 0 whether signed in or not — the JSON payload
  // is the actual signal, so it's checked before the exit code means anything.
  let authState: { loggedIn?: unknown } | null = null;
  try {
    authState = JSON.parse(authRes.stdout) as { loggedIn?: unknown };
  } catch {
    authState = null;
  }
  if (authState && typeof authState.loggedIn === "boolean") {
    if (authState.loggedIn) return row({ ...base, status: "ready", detail: `${named("Claude Code", version)}, signed in` });
    return row({ ...base, ...SIGNIN_NOT_REQUIRED, status: "needs-you", detail: "Not signed in yet" });
  }

  // An older `claude` with no `auth status` subcommand answers something
  // containing "unknown" — sign-in genuinely could not be checked, which
  // must never read as "ready": this row is required:true and feeds
  // canInstall, so a guessed ready would unlock Install against a claude
  // that may not be signed in. "needs-you" with the same remedy as an
  // explicit not-signed-in gives a real next step instead of a dead end.
  const sniff = `${authRes.stdout} ${authRes.stderr}`.toLowerCase();
  if (sniff.includes("unknown")) {
    return row({ ...base, ...SIGNIN_NOT_REQUIRED, status: "needs-you", detail: `${named("Claude Code", version)} is installed, but the sign-in could not be checked. Confirm you are signed in` });
  }

  if (authRes.code !== 0) return row({ ...base, ...SIGNIN_NOT_REQUIRED, status: "needs-you", detail: "Not signed in yet" });
  return row({ ...base, status: "error", detail: "Claude Code's sign-in check gave an unexpected answer" });
}

// ─── tool.fast-browser / tool.fast-browser-extension ───────────────────────

interface FastBrowserCheck {
  id: string;
  status: string;
  message?: string;
  remediation?: string | null;
}

/** The real envelope from `fast-browser doctor --json`: a flat `checks` array keyed by id, not the nested `{runtime, extension, pairing}` shape this used to declare (which no installed fast-browser has ever produced). */
interface FastBrowserDoctor {
  schemaVersion?: number;
  ok?: boolean;
  profile?: string;
  checks?: FastBrowserCheck[];
}

/** A well-formed-JSON-but-wrong-shape check must fail this before checkState ever dereferences it. */
function isValidDoctorCheck(value: unknown): value is FastBrowserCheck {
  return isPlainObject(value) && typeof value.id === "string";
}

/**
 * The parse boundary for `fast-browser doctor --json`: a payload whose
 * `checks` is present but isn't an array of id-bearing objects (older/newer
 * schema, a wrong CLI on the same name, a truncated print) is rejected here
 * as null, the same as unparsable JSON, so no later `.checks.find` can ever
 * run against a non-array.
 */
function parseFastBrowserDoctor(stdout: string): FastBrowserDoctor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.checks !== undefined && !(Array.isArray(parsed.checks) && parsed.checks.every(isValidDoctorCheck))) return null;
  return parsed as FastBrowserDoctor;
}

type CheckState = "pass" | "fail" | "absent";

/** Absent (an id doctor's schema doesn't carry, older or newer than this build expects) is its own state, never folded into "fail": a check rt cannot find is not a check that failed. */
function checkState(doctor: FastBrowserDoctor | null, id: string): CheckState {
  const found = doctor?.checks?.find((c) => c.id === id);
  if (!found) return "absent";
  return found.status === "pass" ? "pass" : "fail";
}

interface FastBrowserProbe {
  resolvable: boolean;
  /** The bundled copy is in use and ~/.local/bin/fast-browser can no longer run (see isBrokenLauncher). */
  launcherBroken: boolean;
  doctor: FastBrowserDoctor | null;
  /** Set only when fast-browser resolved but its report could not be read. */
  failure: string | null;
}

/** The checks the two rows read. The full doctor adds a live Codex agent smoke that costs most of its runtime. */
const DOCTOR_CHECKS = ["runtime-checksum", "extension-installed", "extension-loaded", "pairing", "data-permissions"];

/** One `doctor` run feeds both rows: they read different fields of the same report, and a second spawn would double the bounded wait on every plan. */
async function probeFastBrowser(p: Probes, seams: ToolsSeams): Promise<FastBrowserProbe> {
  const resolved = seams.resolveTool(p, "fast-browser");
  if (!resolved.exec) return { resolvable: false, launcherBroken: false, doctor: null, failure: null };
  const launcherBroken = resolved.bundled !== null && isBrokenLauncher(p, "fast-browser");

  let res = await exec(p, [...resolved.exec, "doctor", "--checks", DOCTOR_CHECKS.join(","), "--json"], DOCTOR_TIMEOUT_MS);
  // fast-browser before 0.1.4 has no --checks and refuses it as a usage error.
  if (res.code === 2 && res.stdout.trim() === "") res = await exec(p, [...resolved.exec, "doctor", "--json"], DOCTOR_TIMEOUT_MS);
  if (res.code === 124) return { resolvable: true, launcherBroken, doctor: null, failure: "fast-browser doctor timed out" };

  // `doctor` is a health check: it commonly exits non-zero BECAUSE it found a
  // problem, while still printing its JSON report, so a parseable, well-shaped
  // payload is honored regardless of exit code.
  if (res.stdout.trim() !== "") {
    const doctor = parseFastBrowserDoctor(res.stdout);
    if (doctor) return { resolvable: true, launcherBroken, doctor, failure: null };
  }
  const head = res.stderr.trim().split("\n")[0] || `exit ${res.code}`;
  return { resolvable: true, launcherBroken, doctor: null, failure: `fast-browser doctor failed: ${head}` };
}

const FAST_BROWSER_SETUP_ACTION: Action = { type: "run", label: "Run setup", verb: ["tools", "setup", "fast-browser"] };
/** rt owns ~/.local/bin/fast-browser while the bundled copy is in use, so a launcher that can no longer run is relinked to it. */
const FAST_BROWSER_RELINK: Action = { type: "link-bundled", label: "Relink", tool: "fast-browser" };

/**
 * Everything past the binary is created by the `fastbrowser.setup` Install
 * step, so none of it may gate Install: before Install neither the runtime nor
 * the extension directory exists, and no action on this screen can create
 * them. Same shape as herdrRow above, and the same ruling: binaries gate,
 * follow-ups don't.
 */
const FASTBROWSER_SETUP_NOTE = "Installed by Install (fastbrowser.setup).";
const FASTBROWSER_SOLO_NOTE = "Works without this; only the browser skills need it.";

function fastBrowserRow(probe: FastBrowserProbe, solo: boolean): Row {
  const soloNote = solo ? { optionalNote: FASTBROWSER_SOLO_NOTE } : {};
  const base = { id: "tool.fast-browser", kind: "tool" as const, title: "Fast Browser", why: "Backs rt's macro-first browser automation.", required: !solo, recheck: "on-activate" as const, ...soloNote };
  if (!probe.resolvable) return row({ ...base, status: "missing", detail: "Fast Browser is not installed", action: { type: "link-bundled", label: `Use ${brand.displayName}'s`, tool: "fast-browser" } });

  const pending = { required: false, optionalNote: FASTBROWSER_SETUP_NOTE, ...soloNote };
  if (probe.failure) return row({ ...base, ...pending, status: "error", detail: probe.failure });

  const runtime = checkState(probe.doctor, "runtime-checksum");
  if (runtime === "absent") return row({ ...base, ...pending, status: "error", detail: "Fast Browser's doctor report has no runtime check. Update Fast Browser" });
  if (runtime === "fail") return row({ ...base, ...pending, status: "needs-you", detail: "The runtime is not ready yet", action: FAST_BROWSER_SETUP_ACTION });

  // setup installs the runtime before it registers the host plugin and writes
  // config.json, so a setup refused in between leaves a passing runtime and a
  // CLI that cannot run; data-permissions is the check that reads config.json.
  const config = checkState(probe.doctor, "data-permissions");
  if (config === "absent") return row({ ...base, ...pending, status: "error", detail: "Fast Browser's doctor report has no permissions check. Update Fast Browser" });
  if (config === "fail") return row({ ...base, ...pending, status: "needs-you", detail: "The runtime is ready, but setup needs to run again", action: FAST_BROWSER_SETUP_ACTION });
  if (probe.launcherBroken) return row({ ...base, ...pending, status: "needs-you", detail: "The fast-browser command points at a copy that no longer exists", action: FAST_BROWSER_RELINK });
  return row({ ...base, status: "ready", detail: "Ready" });
}

/** Install runs Fast Browser's setup and the default connection is manual, so only an unpaired auto-mode Mac sees these. */
const PAIRING_STEPS = [
  "Click the Fast Browser icon in Chrome and copy its reconnect token",
  "Run: fast-browser configure --connection auto, then paste the token into the Keychain prompt",
  "Run: fast-browser doctor",
];
/** The id fast-browser's runtime-lock.json pins; doctor passes a Web Store install as extension-installed. */
const FAST_BROWSER_WEB_STORE_URL = "https://chromewebstore.google.com/detail/fnfikoifhimpdedpdepehibjjkcfbacm";
export const FAST_BROWSER_ADD_ACTION: Action = {
  type: "open-url",
  label: "Add to Chrome",
  url: FAST_BROWSER_WEB_STORE_URL,
  primary: true,
  waiting: "Waiting for Chrome…",
  again: "Open again",
};
const FAST_BROWSER_PAIR_STEPS: Action = { type: "steps", label: "Show steps…", steps: PAIRING_STEPS };
/** doctor warns extension-installed when macOS privacy keeps it out of Chrome's profile; its remedy names a terminal, so the app says it in its own words. */
const FAST_BROWSER_PROFILE_ACCESS_STEPS: Action = {
  type: "steps",
  label: "Show steps…",
  steps: [`Turn on Full Disk Access for ${brand.displayName} in System Settings, then Re-check`],
};
/** A doctor report this build cannot read blocks Finish like any other non-ready state, so the row carries its own way out rather than leaving Skip for now as the only affordance. */
const FAST_BROWSER_RECHECK: Action = { type: "run", label: "Re-check", verb: ["setup", "status"] };
const DOCTOR_CHECK_MISSING_REMEDY = "update Fast Browser, then Re-check";

/** Swift decodes detail as String and steps as [String]; one wrong-typed field from doctor would fail the whole plan. */
function doctorText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** doctor's remedy for a missing extension is the unpacked load; rt offers the Web Store install in its place. */
const UNPACKED_LOAD_REMEDY = /Load unpacked/i;

function doctorRemedy(check: FastBrowserCheck | undefined): Action {
  const remedy = doctorText(check?.remediation);
  return remedy && !UNPACKED_LOAD_REMEDY.test(remedy) ? { type: "steps", label: "Show steps…", steps: [remedy] } : FAST_BROWSER_ADD_ACTION;
}

/**
 * Never gates Install in any Chrome state: installing the extension is a
 * Chrome step rt cannot perform, and nothing on the checklist can create the
 * extension directory before Install does. It gates Finish instead
 * (`finishGated`), and is never waivable.
 */
function fastBrowserExtensionRow(p: Probes, probe: FastBrowserProbe, solo: boolean): Row {
  const base = {
    id: "tool.fast-browser-extension",
    kind: "tool" as const,
    title: "Fast Browser extension",
    why: "Fast Browser drives your real Chrome session through this extension.",
    required: false,
    optionalNote: "You load this into Chrome yourself; Install cannot do it for you.",
    finishGated: !solo,
    recheck: "on-activate" as const,
  };

  if (!chromeInstalled(p)) return row({ ...base, status: "skipped", detail: "Google Chrome is not installed, so there is nothing to load it into" });
  // tool.fast-browser already reports an unreadable doctor; repeating it here
  // would be two rows for one fact.
  if (!probe.doctor) return row({ ...base, status: "skipped", detail: "Fast Browser's doctor report could not be read. See the Fast Browser row" });

  const installed = probe.doctor.checks?.find((c) => c.id === "extension-installed");
  if (!installed) return row({ ...base, status: "error", detail: `Fast Browser's doctor report has no extension check; ${DOCTOR_CHECK_MISSING_REMEDY}`, action: FAST_BROWSER_RECHECK });
  // doctor tells a missing extension from a store copy on another version;
  // a store copy keeps doctor's own remedy, and a missing one gets the Web
  // Store install rather than an unpacked load that never auto-updates.
  if (installed.status === "warn") return row({ ...base, status: "needs-you", detail: `${brand.displayName} cannot read Chrome's profile. Turn on Full Disk Access for ${brand.displayName}, then Re-check`, action: FAST_BROWSER_PROFILE_ACCESS_STEPS });
  if (installed.status !== "pass") return row({ ...base, status: "needs-you", detail: doctorText(installed.message) ?? "Not installed in Chrome", action: doctorRemedy(installed) });

  const extension = checkState(probe.doctor, "extension-loaded");
  if (extension === "absent") return row({ ...base, status: "error", detail: `Fast Browser's doctor report has no extension-loaded check; ${DOCTOR_CHECK_MISSING_REMEDY}`, action: FAST_BROWSER_RECHECK });
  // A stale unpacked load needs Chrome's reload arrow; loading unpacked again
  // wipes the reconnect token and forces a re-pair.
  if (extension === "fail") return row({ ...base, status: "needs-you", detail: "Not loaded in Chrome", action: doctorRemedy(probe.doctor.checks?.find((c) => c.id === "extension-loaded")) });

  // Trust doctor's own pairing check rather than a separate rule: pairing
  // passes whenever the connection mode isn't auto, and manual is the
  // documented default, so a loaded-but-unpaired manual-mode machine is not
  // an outstanding step.
  const pairing = checkState(probe.doctor, "pairing");
  if (pairing === "absent") return row({ ...base, status: "error", detail: `Fast Browser's doctor report has no pairing check; ${DOCTOR_CHECK_MISSING_REMEDY}`, action: FAST_BROWSER_RECHECK });
  if (pairing === "fail") return row({ ...base, status: "needs-you", detail: "Loaded in Chrome but not paired yet", action: FAST_BROWSER_PAIR_STEPS });
  return row({ ...base, status: "ready", detail: "Loaded and paired" });
}

// ─── tool.editor ───────────────────────────────────────────────────────────

function editorRow(seams: ToolsSeams): Row {
  const base = {
    id: "tool.editor",
    kind: "tool" as const,
    title: "Editor",
    why: "Lets rt open the rt-context extension and hand files off to an editor.",
    required: false,
    optionalNote: "Works without this; rt just won't have an editor to open files in.",
    recheck: "on-activate" as const,
  };
  const editors = seams.detectEditors();
  if (editors.length === 0) return row({ ...base, status: "skipped", detail: "No editor found. rt works without one" });
  return row({ ...base, status: "ready", detail: editors.map((e) => e.name).join(", ") });
}

// ─── editor.terminal-font ──────────────────────────────────────────────────

/** `appDirs` is a test seam; production scans /Applications and ~/Applications. */
export function editorFontRow(p: Probes, appDirs?: string[]): Row {
  const base = {
    id: "editor.terminal-font",
    kind: "tool" as const,
    title: "Editor terminal font",
    why: "Adds a Nerd Font to your editor's terminal so rt's icons show.",
    required: false,
    optionalNote: "Works without this; some icons in the editor's terminal show as boxes.",
    recheck: "on-activate" as const,
  };
  const plan = planEditorFonts(p, readSetupState(p).editorFontWritten ?? {}, appDirs);
  if (plan.every((r) => r.outcome === "not-installed")) return row({ ...base, status: "skipped", detail: "No supported editor is installed" });
  const toWrite = plan.filter((r) => r.outcome === "written").map((r) => r.editor);
  if (toWrite.length > 0) {
    return row({ ...base, status: "missing", detail: `No Nerd Font in the terminal for ${joinNames(toWrite)}`, action: applyStepAction("Add font", "editor.terminal-font") });
  }
  const editorsWith = (outcome: string) => plan.filter((r) => r.outcome === outcome).map((r) => r.editor);
  const leftAlone = (names: string[]) => `rt left ${names.length === 1 ? "it" : "them"} alone`;
  const unreadable = editorsWith("unreadable");
  const undone = editorsWith("member-undid");
  const notes = [
    ...(unreadable.length > 0 ? [`Could not read settings for ${joinNames(unreadable)}, so ${leftAlone(unreadable)}`] : []),
    ...(undone.length > 0 ? [`You changed the terminal font in ${joinNames(undone)}, so ${leftAlone(undone)}`] : []),
  ];
  return row({ ...base, status: "ready", detail: notes.length > 0 ? notes.join(". ") : "Terminal fonts include a Nerd Font" });
}

// ─── tool.chrome / tool.chrome-signin ──────────────────────────────────────

function chromeRow(p: Probes, reqs: PackRequirements[]): Row {
  const required = reqs.some((r) => r.chrome?.required === true);
  const base = {
    id: "tool.chrome",
    kind: "tool" as const,
    title: "Google Chrome",
    why: "Fast Browser and any Chrome-based pack tools drive Chrome directly.",
    required,
    recheck: "on-activate" as const,
    ...(required ? {} : { optionalNote: "Works without this unless your pack declares chrome.required." }),
  };
  const found = chromeInstalled(p);
  if (found) return row({ ...base, status: "ready", detail: "Google Chrome installed" });
  return row({ ...base, status: "missing", detail: "Google Chrome is not installed", action: CHROME_DOWNLOAD_ACTION });
}

/** Not directly probeable (which Chrome profile is signed in isn't observable from disk) — surfaced only when a pack declares chrome.signedIntoApp, always as a manual confirm. */
function chromeSigninRow(reqs: PackRequirements[]): Row | null {
  const declaring = reqs.find((r) => r.chrome?.signedIntoApp);
  if (!declaring) return null;
  const profile = declaring.chrome!.signedIntoApp!;
  return row({
    id: "tool.chrome-signin",
    kind: "tool" as const,
    title: "Chrome sign-in",
    why: `${declaring.pack} needs Chrome signed into ${profile}.`,
    required: false,
    optionalNote: "Cannot be checked automatically; confirm it by hand.",
    recheck: "on-activate",
    status: "needs-you",
    detail: `Confirm Chrome is signed into ${profile}`,
    action: { type: "steps", label: "Show steps…", steps: ["Open Chrome", "Click your profile picture (top right)", `Confirm you're signed into ${profile}`] },
  });
}

// ─── tool.mission-control ──────────────────────────────────────────────────

/**
 * RULING R-T8-L1c: an ABSENT "32" key means macOS's factory-default binding
 * (Control+Up → Mission Control) is in effect — i.e. the conflict EXISTS —
 * so absence reads as "not unbound", never as "free". The capture stops at
 * the entry's own first "}" (its "enabled" field precedes any nested
 * "value = {...}" sub-dict in real `defaults read` output), which both
 * finds "enabled" and guarantees the match can never bleed into a
 * neighbouring key's dict.
 */
function missionControlUnbound(stdout: string): boolean {
  const m = stdout.match(/(^|[\s{;])"?32"?\s*=\s*\{([^}]*)\}/m);
  if (!m) return false;
  const enabledMatch = m[2]!.match(/enabled\s*=\s*(\d)/);
  if (!enabledMatch) return false;
  return enabledMatch[1] === "0";
}

async function missionControlRow(p: Probes): Promise<Row> {
  const base = {
    id: "tool.mission-control",
    kind: "tool" as const,
    title: "Mission Control shortcut",
    why: "rt's nav picker uses Control+Up, which macOS binds to Mission Control by default.",
    required: false,
    optionalNote: "Works without this; only matters if Control+Up doesn't reach rt's nav picker.",
    recheck: "on-activate" as const,
  };
  const res = await exec(p, ["defaults", "read", "com.apple.symbolichotkeys", "AppleSymbolicHotKeys"]);
  if (res.code === 124) return row({ ...base, status: "error", detail: "The keyboard shortcut check did not answer in time" });
  if (res.code !== 0) return row({ ...base, status: "skipped", detail: "Could not read your keyboard shortcut settings" });

  if (missionControlUnbound(res.stdout)) return row({ ...base, status: "ready", detail: "Control+Up is free for rt's picker" });
  return row({ ...base, status: "needs-you", detail: "Control+Up opens Mission Control, and rt's picker needs it", action: MISSION_CONTROL_SETTINGS_ACTION });
}

// ─── tool.team.<name> — team-declared tools from pack requirements.jsonc ───

/** First occurrence wins across packs — two packs declaring the same tool name collapse to one row rather than one per pack. */
export function dedupeTeamTools(reqs: PackRequirements[]): ToolRequirement[] {
  const seen = new Map<string, ToolRequirement>();
  for (const req of reqs) {
    for (const tool of req.tools) {
      if (!seen.has(tool.name)) seen.set(tool.name, tool);
    }
  }
  return [...seen.values()];
}

function isHttpsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname !== "";
  } catch {
    return false;
  }
}

function teamToolRemedyAction(req: ToolRequirement, arch: HostArch, verb: "Install" | "Upgrade"): Action {
  // installTool runs rt's own install for these names, whatever the pack declares.
  if (req.name === "herdr") return provisionedInstallAction("herdr", verb);
  if (VENDOR_INSTALLERS[req.name]) return { type: "install", label: verb, tool: req.name, via: "vendor" };
  if (req.install?.download?.[arch]) return { type: "install", label: verb, tool: req.name, via: "download" };
  // A pack is team-authored, so its link opens in the browser only over https.
  if (req.install?.url && isHttpsUrl(req.install.url)) return { type: "open-url", label: "Download", url: req.install.url };
  const step = verb === "Upgrade" && req.floor ? `Upgrade ${req.name} to ${req.floor}+` : `Install ${req.name}`;
  return { type: "steps", label: "Show steps…", steps: [step, "Then re-run rt setup status"] };
}

/** The route around a failed Install, or null when the team declared no way to install the tool by hand. */
export function teamToolManualSteps(req: ToolRequirement): Action | null {
  if (req.name === "herdr") {
    return {
      type: "steps",
      label: "Show steps…",
      steps: [`Download the herdr build for this Mac's processor from ${HERDR_RELEASES_PAGE}`, "Move it to ~/.local/bin/herdr", "Run: chmod 755 ~/.local/bin/herdr", "Run: xattr -d com.apple.quarantine ~/.local/bin/herdr"],
    };
  }
  const vendor = VENDOR_INSTALLERS[req.name];
  if (vendor) return { type: "steps", label: "Show steps…", steps: [`curl -fsSL ${vendor.url} | ${vendor.shell}`] };
  const url = req.install?.url;
  return url && isHttpsUrl(url) ? { type: "steps", label: "Show steps…", steps: [`Download it from ${url}`] } : null;
}

export async function teamToolRow(p: Probes, req: ToolRequirement, arch: HostArch): Promise<Row> {
  const base = {
    id: `tool.team.${req.name}`,
    kind: "tool" as const,
    title: req.name,
    why: req.why,
    required: !req.optional,
    ...(req.optional ? { optionalNote: `Works without this. ${req.why}` } : {}),
  };

  const res = await exec(p, [req.name, "--version"]);
  if (res.code === 127) return row({ ...base, status: "missing", detail: `${req.name} is not installed`, action: teamToolRemedyAction(req, arch, "Install") });
  if (res.code === 124) return row({ ...base, status: "error", detail: `${req.name} did not answer in time` });
  if (res.code !== 0) return row({ ...base, status: "error", detail: `Could not run ${req.name} (exit ${res.code})` });

  const version = extractVersion(res.stdout);
  if (req.floor && !atLeast(version, req.floor)) {
    return row({ ...base, status: "invalid", detail: /^[0-9]/.test(version) ? `${named(req.name, version)} is older than ${req.floor}` : `rt could not read ${req.name}'s version (it needs ${req.floor} or newer)`, action: teamToolRemedyAction(req, arch, "Upgrade") });
  }
  return row({ ...base, status: "ready", detail: named(req.name, version) });
}

// ─── pack.<pack> ────────────────────────────────────────────────────────────

const INSTALL_PLUGINS_ACTION: Action = { type: "run", label: "Install plugins", verb: ["setup", "pack"] };
const ENABLE_PLUGINS_ACTION: Action = { type: "run", label: "Enable plugins", verb: ["setup", "pack"] };

/** Shared with plan.ts's install-satisfied flip so the two never drift apart into two different wordings for the same fact. */
export const INSTALLED_BY_INSTALL_NOTE = "Installed by Install (plugins.install).";

/** RULING R-T8-L1b: a malformed pack (readPackRequirements/parseRequirements set `.error`) surfaces as an honest error row here — the one row this module always emits per pack — rather than being silently dropped. */
function packRow(req: PackRequirements, pluginList: ExecResult, served: ServedPack | undefined, engine: string | null): Row {
  const base = {
    id: `pack.${req.pack}`,
    kind: "tool" as const,
    title: req.pack,
    why: `Installed by Install for the ${req.pack} pack.`,
    required: false,
    optionalNote: INSTALLED_BY_INSTALL_NOTE,
  };
  if (req.error) return row({ ...base, status: "error", detail: req.error });

  if (pluginList.code === 127) return row({ ...base, status: "skipped", detail: "Claude Code is not installed" });
  if (pluginList.code === 124) return row({ ...base, status: "error", detail: "Claude Code's plugin list did not answer in time" });
  // Any other non-zero (corrupt config, a permissions error, a crashed CLI)
  // is a real failure this module could not determine past — "skipped"
  // reads as "nothing to check here", which a genuine failure is not.
  if (pluginList.code !== 0) return row({ ...base, status: "error", detail: `Could not list Claude Code's plugins (exit ${pluginList.code})` });

  const entries = parsePluginList(pluginList.stdout);
  if (!entries) return row({ ...base, status: "error", detail: "Claude Code's plugin list could not be read" });
  const entry = entries.find((e) => e.id === `${req.pack}@${served?.id.split("@")[1] ?? ""}`) ?? entries.find((e) => e.id.startsWith(`${req.pack}@`));

  if (served && served.servedVersion === null && !entry) {
    // optionalNote is dropped: base carries "Installed by Install", which
    // contradicts this row's own detail.
    return row({ ...base, optionalNote: null, status: "skipped", detail: "Version unknown; rt does not track this source's version" });
  }
  // A held pack offers no action: Install could not install it either, and the app update is the only fix.
  if (served && served.servedVersion !== null && served.floor !== null && !fits(served.floor, engine) && entry?.version !== served.servedVersion) {
    return row({ ...base, status: "needs-you", detail: heldCopy(req.pack, served.servedVersion, served.floor), action: null });
  }
  if (!entry) return row({ ...base, status: "missing", detail: "Not installed yet", action: applyStepAction("Install plugins", "plugins.install") });

  const installed = entry.version ?? "unknown";
  if (served && served.servedVersion !== null && entry.version !== null && entry.version !== served.servedVersion) {
    return row({ ...base, status: "needs-you", detail: `Installed ${installed}; the team serves ${served.servedVersion}`, action: INSTALL_PLUGINS_ACTION });
  }
  if (!served && entry.version === null) return row({ ...base, status: "ready", detail: "Installed" });
  if (!served || served.servedVersion === null) {
    return row({ ...base, status: "ready", detail: entry.version === null ? "Installed, version unknown" : `${installed} installed; the served version is unknown` });
  }
  if (entry.version === null) {
    return row({ ...base, status: "ready", detail: `Installed, version unknown; the team serves ${served.servedVersion}` });
  }
  const caveat = "a Claude session started before this version landed uses the old cache until it restarts";
  const enablement = entry.enabled ? "installed and enabled" : `installed, not enabled ... claude plugin enable ${entry.id}`;
  return row({ ...base, status: "ready", detail: `${installed} ${enablement}; ${caveat}` });
}

// ─── tool.plugins ───────────────────────────────────────────────────────────

/** Exactly the classification packRow uses, so the two rows never disagree about what a `claude plugin list --json` result means. */
function pluginsRow(pluginList: ExecResult, msFloor: Floor, engine: string | null): Row {
  const base = {
    id: "tool.plugins",
    kind: "tool" as const,
    title: "Claude plugins",
    why: "rt's skills, Fast Browser's and rt chat's all reach Claude Code as marketplace plugins.",
    required: false,
    optionalNote: INSTALLED_BY_INSTALL_NOTE,
  };
  if (pluginList.code === 127) return row({ ...base, status: "skipped", detail: "Claude Code is not installed" });
  if (pluginList.code === 124) return row({ ...base, status: "error", detail: "Claude Code's plugin list did not answer in time" });
  if (pluginList.code !== 0) return row({ ...base, status: "error", detail: `Could not list Claude Code's plugins (exit ${pluginList.code})` });

  const entries = parsePluginList(pluginList.stdout);
  if (!entries) return row({ ...base, status: "error", detail: "Claude Code's plugin list could not be read" });

  const byId = new Map(entries.map((e) => [e.id, e]));
  const expected = BASE_PLUGINS.map((id) => resolveBasePlugin(id, (candidate) => byId.has(candidate)));
  if (msFloor !== null && !fits(msFloor, engine)) return row({ ...base, status: "needs-you", detail: heldCopy("mattstack", null, msFloor), action: null });
  const absent = expected.filter((id) => !byId.has(id));
  if (absent.length > 0) return row({ ...base, status: "missing", detail: `Not installed: ${absent.join(", ")}`, action: INSTALL_PLUGINS_ACTION });

  // `plugins.install` only enables a plugin best-effort, and disabling one is
  // a deliberate user choice rather than a broken install: needs-you (not
  // invalid) so verify names it and nags without going critical.
  const disabled = expected.filter((id) => byId.get(id)!.enabled !== true);
  if (disabled.length > 0) return row({ ...base, status: "needs-you", detail: `Disabled: ${disabled.join(", ")}`, action: ENABLE_PLUGINS_ACTION });

  const extras = entries.filter((e) => e.enabled && e.id.startsWith("superpowers@") && e.id !== SUPERPOWERS_FORK);
  // No action: a copy the member turned back on is theirs, and a row with an action would hold a finished Mac on a screen whose button cannot change it.
  if (extras.length > 0) return row({ ...base, status: "needs-you", detail: secondSuperpowersDetail(extras), action: null });

  return row({ ...base, status: "ready", detail: `${BASE_PLUGINS.length} plugins installed` });
}


function secondSuperpowersDetail(extras: InstalledPack[]): string {
  const steps = extras.map((e) =>
    e.scope === undefined || e.scope === "user" ? `to keep one, run claude plugin disable ${e.id}` : `${e.id} is enabled at ${e.scope} scope, which rt cannot change; turn it off in that settings file`,
  );
  return `Two superpowers plugins are enabled (${SUPERPOWERS_FORK}, ${extras.map((e) => e.id).join(", ")}); the superpowers:* skills may come from either. ${steps.join("; ")}`;
}

// ─── tool.proxy ─────────────────────────────────────────────────────────────

/** Every remedy this row offers runs the same step, which reads the same three facts this row does and decides from them whether to install, update, or only trust (lib/setup/steps/services.ts). A remedy that named a different route could disagree with the row that offered it. `--only`, never `--from`, which would also run the fourteen steps after it (down to `snapshot.push`) for a button that says "Trust certificate". */
function reRunProxyInstallAction(label: string): Action {
  return { type: "run", label, verb: ["setup", "apply", "--only", "proxy.install"] };
}

async function proxyRow(p: Probes): Promise<Row> {
  const base = {
    id: "tool.proxy",
    kind: "tool" as const,
    title: "Local proxy",
    why: "Serves apps on .localhost/.mattstack domains instead of raw ports.",
    required: false,
    optionalNote: "Works without this; apps serve on their ports meanwhile.",
    recheck: "on-activate" as const,
  };
  // Every remedy below runs the installer; offering one the build cannot run only fails on click.
  if (proxyInstallerMissing(p)) {
    const ready = p.exists(PORTLESS_LAUNCHD_PLIST) && !proxyPredatesMattstack(p);
    return row({ ...base, status: ready ? "ready" : "skipped", detail: ready ? `portless ${deployedProxyVersion(p) ?? "installed"}` : PROXY_INSTALLER_MISSING });
  }
  if (!p.exists(PORTLESS_LAUNCHD_PLIST)) return row({ ...base, status: "missing", detail: "Not installed", action: reRunProxyInstallAction("Install proxy") });

  // A plist with no VERSION beside it is the machine deck's own README
  // produces (`portless service install`), not a broken install: the same
  // remedy adopts it, because the helper replaces whatever daemon is running.
  if (proxyPredatesMattstack(p)) {
    return row({ ...base, status: "needs-you", detail: `A portless install from before ${brand.displayName} is present. Update proxy adopts it`, action: reRunProxyInstallAction("Update proxy") });
  }

  const deployedVersion = deployedProxyVersion(p);
  if (deployedVersion === null) return row({ ...base, status: "error", detail: `Could not read ${PROXY_VERSION_PATH}` });

  const pinned = pinnedPortlessVersion(p);
  if (!pinned) return row({ ...base, status: "error", detail: "This build does not pin a portless version" });
  if (deployedVersion !== pinned) {
    return row({ ...base, status: "needs-you", detail: `The proxy runs portless ${deployedVersion}; this build ships ${pinned}`, action: reRunProxyInstallAction("Update proxy") });
  }

  // The right version, running, but untrusted: macOS gates the trust write
  // behind its own uncacheable authorization, so an install where the user
  // declined that second dialog lands here. The proxy serves either way; only
  // browser trust is missing, which is why this is needs-you and not an error.
  if (!(await proxyCaIsTrusted(p))) {
    return row({ ...base, status: "needs-you", detail: "Browsers will warn until the proxy certificate is trusted", action: reRunProxyInstallAction("Trust certificate") });
  }
  return row({ ...base, status: "ready", detail: `portless ${deployedVersion}` });
}

// ─── tool.state-backup ──────────────────────────────────────────────────────

/**
 * The three binaries the encrypted state-backup pipeline shells out to. None
 * ships with macOS, so the bundle carrying them is what makes a brew-less Mac
 * able to back up at all — and the daemon runs the same pipeline on a timer
 * under launchd's PATH, which never reaches Homebrew. Resolution order here
 * is the pipeline's own (lib/state/backup-tools.ts): the bundle, then PATH.
 */
function stateBackupRow(p: Probes, seams: ToolsSeams): Row {
  const base = {
    id: "tool.state-backup",
    kind: "tool" as const,
    title: "State backup tools",
    why: "Encrypted state backup compresses with zstd, encrypts with age, and ships the result through git-lfs.",
    required: false,
    optionalNote: "Works without this; `rt state backup` is what needs them.",
    recheck: "on-activate" as const,
  };

  const resolutions = BACKUP_TOOL_NAMES.map((tool) => seams.resolveTool(p, tool));
  const missing = resolutions.filter((r) => !r.chosen).map((r) => r.tool);
  if (missing.length > 0) {
    return row({
      ...base,
      status: "needs-you",
      detail: `Not installed: ${missing.join(", ")}`,
      action: {
        type: "steps",
        label: "Show steps…",
        steps: [
          `Update ${brand.bundleName("prod")}; it ships age, zstd and git-lfs`,
          "Then re-run rt setup status",
        ],
      },
    });
  }

  const bundled = resolutions.filter((r) => r.bundled).map((r) => r.tool);
  const onPath = resolutions.filter((r) => !r.bundled).map((r) => r.tool);
  if (onPath.length === 0) return row({ ...base, status: "ready", detail: `${bundled.join(", ")} from ${brand.bundleName("prod")}` });
  if (bundled.length === 0) {
    return row({ ...base, status: "ready", detail: `${onPath.join(", ")} from your own copies on your PATH` });
  }
  const copies = onPath.length === 1 ? "copy" : "copies";
  return row({ ...base, status: "ready", detail: `${bundled.join(", ")} from ${brand.bundleName("prod")}; ${onPath.join(", ")} from your own ${copies} on your PATH` });
}

// ─── tool.linear-mcp ────────────────────────────────────────────────────────

const CONNECT_LINEAR_ACTION: Action = { type: "connect", label: "Connect Linear", integration: "linear", fields: integrationDef("linear").fields };
const ADD_LINEAR_MCP_ACTION: Action = { type: "run", label: "Add to Claude", verb: ["setup", "apply", "--only", "linear.mcp"] };

/** Wiring only: the credential itself is `account.linear`'s job, which validates this same secret against api.linear.app. Two probes of one key is one probe too many, and two rows that can disagree. */
async function linearMcpRow(p: Probes, secrets: SecretPresence, usesLinear: boolean): Promise<Row> {
  const base = {
    id: "tool.linear-mcp",
    kind: "tool" as const,
    title: "Linear MCP",
    why: "Skills that read and update Linear tickets reach them through this MCP server.",
    required: false,
    optionalNote: "Works without this; only the skills that read Linear tickets need it.",
  };
  const path = claudeJsonPath(p);
  const read = readClaudeConfig(p, path);
  if (!read.ok && read.reason === "unparsable") return row({ ...base, status: "error", detail: `${path} is not valid JSON` });
  if (!read.ok && read.reason === "unreadable") return row({ ...base, status: "error", detail: `Could not read ${path}` });

  const config = read.ok ? read.config : {};
  if (callableBySkills(config)) return row({ ...base, status: "ready", detail: "Linear is set up in Claude Code" });
  if (!usesLinear) {
    // Not the team's tool, so it never holds Finish; the action stays for a member who uses Linear on their own.
    const hasKey = await secrets.has("rt", "linearApiKey").then((v) => v !== null, () => false);
    return row({ ...base, status: "skipped", detail: "Your team doesn't use Linear", action: hasKey ? ADD_LINEAR_MCP_ACTION : CONNECT_LINEAR_ACTION });
  }
  if (nameTaken(config)) return row({ ...base, status: "needs-you", detail: "Claude Code has a server named linear that is not Linear's" });

  // Every remaining state depends on the key, because Install skips without
  // one: a row promising Install will act, on a machine where it would not,
  // leaves the user with no next step anywhere. The seam throwing (a locked
  // keychain, a bad recipient, a corrupt sops file) degrades this row alone;
  // uncaught it would take the whole tools group down with it.
  let hasKey: boolean;
  try {
    hasKey = (await secrets.has("rt", "linearApiKey")) !== null;
  } catch (err) {
    return row({ ...base, status: "error", detail: err instanceof Error ? err.message : String(err) });
  }

  const others = linearServerNames(config);
  if (others.length > 0) {
    const present = `Linear MCP present as ${others.join(", ")}`;
    return hasKey
      ? row({ ...base, status: "missing", detail: `${present}. Linear is not added to Claude Code yet, and the skills need it`, action: ADD_LINEAR_MCP_ACTION })
      : row({ ...base, status: "needs-you", detail: `${present}. Connect Linear so Install can add it to Claude Code`, action: CONNECT_LINEAR_ACTION });
  }

  if (!hasKey) return row({ ...base, status: "needs-you", detail: "No Linear account connected yet", action: CONNECT_LINEAR_ACTION });
  return row({ ...base, status: "missing", detail: "Linear is connected but not added to Claude Code yet", action: ADD_LINEAR_MCP_ACTION });
}

// ─── entry point ────────────────────────────────────────────────────────────

export async function toolRows(
  p: Probes,
  reqs: PackRequirements[],
  // Optional, not required: the existing test call sites pass only
  // { arch, secrets }, and tests are inside the root tsconfig, so a required
  // field turns `bunx tsc --noEmit` red while `bun test` stays green.
  opts: { arch: HostArch; secrets: SecretPresence; teamSlug?: string; solo?: boolean; activeTeam?: string | null; usesLinear?: boolean },
  seams: ToolsSeams = REAL_SEAMS,
): Promise<Row[]> {
  const fastBrowser = await probeFastBrowser(p, seams);
  const solo = opts.solo === true;
  const rows: Row[] = [
    await herdrRow(p, seams),
    await flockRow(p),
    await claudeRow(p),
    fastBrowserRow(fastBrowser, solo),
    fastBrowserExtensionRow(p, fastBrowser, solo),
    editorRow(seams),
    editorFontRow(p),
    chromeRow(p, reqs),
  ];

  const chromeSignin = chromeSigninRow(reqs);
  if (chromeSignin) rows.push(chromeSignin);

  rows.push(await missionControlRow(p));
  rows.push(await proxyRow(p));
  rows.push(stateBackupRow(p, seams));

  for (const tool of dedupeTeamTools(reqs)) rows.push(await teamToolRow(p, tool, opts.arch));

  // One listing feeds tool.plugins and every pack row; tool.plugins is
  // unconditional, so there is no longer a case where nothing needs it.
  const pluginList = await exec(p, ["claude", "plugin", "list", "--json"]);
  const engine = (seams.engine ?? runnableEngine)();
  const msFloor = await mattstackFloor(p, (args) => exec(p, ["claude", ...args]), { refresh: false }).catch((): Floor => null);
  rows.push(pluginsRow(pluginList, msFloor, engine));
  rows.push(writingStyleRowFor(p, pluginList));
  rows.push(skillsOverridesRowFor(p));

  const only = opts.activeTeam !== undefined ? opts.activeTeam : opts.teamSlug ? activeTeamFor(p, opts.teamSlug).team : null;
  const served = opts.teamSlug ? await readServedPacks(p, opts.teamSlug, { only }) : { packs: [], error: null };
  if (served.error) {
    // `team.marketplace`, NOT `pack.marketplace`: isInstallSatisfied matches any
    // id starting with "pack.", and an error row can never become ready, so a
    // pack-namespaced id would hold canInstall at false permanently. A member is
    // pull-only and cannot repair the team's marketplace.json, so they would
    // have no way out but --force.
    rows.push(row({ id: "team.marketplace", kind: "tool", title: "Team marketplace", why: "The team's marketplace.json lists the packs Install manages.", required: false, status: "error", detail: served.error }));
  }
  const orgError = reqs.find((r) => r.orgError)?.orgError;
  if (orgError) {
    rows.push(row({ id: "org.requirements", kind: "tool", title: "Org requirements", why: "Tools every team in this org needs.", required: false, status: "error", detail: orgError }));
  }
  const byPack = new Map(served.packs.map((s) => [s.name, s]));
  const names = [...new Set([...reqs.filter((r) => !r.orgOnly).map((r) => r.pack), ...served.packs.map((s) => s.name)])].sort();
  for (const name of names) {
    const req = reqs.find((r) => r.pack === name) ?? { pack: name, tools: [], integrations: [] };
    rows.push(packRow(req, pluginList, byPack.get(name), engine));
  }

  rows.push(await linearMcpRow(p, opts.secrets, opts.usesLinear ?? true));

  return rows;
}

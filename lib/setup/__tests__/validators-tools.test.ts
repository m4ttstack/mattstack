import { applyInstallSatisfiedFlip } from "../plan.ts";
import { resolveTool } from "../../deps/resolve.ts";
import { afterEach, beforeEach, describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { __test__ as bundleLayoutTest } from "../../bundle-layout.ts";
import { setSetting } from "../../settings/write.ts";
import { FINISH_GATED_ROW_IDS, STEP_IDS } from "../contract.ts";
import { FAST_BROWSER_ADD_ACTION, teamToolManualSteps, toolRows, extractVersion } from "../validators/tools.ts";
import type { ToolsSeams } from "../validators/tools.ts";
import { fakeProbes, gitShowFromFiles, ok, missing } from "./fakes.ts";
import type { ExecScript } from "./fakes.ts";
import type { PackRequirements } from "../requirements.ts";
import type { ToolResolution } from "../../deps/resolve.ts";
import type { DetectedEditor } from "../../editors.ts";
import type { ExecResult } from "../probes.ts";
import type { Action, Row } from "../contract.ts";
import type { SecretPresence } from "../validators/accounts.ts";
import { heldCopy } from "../../engine-floor.ts";
import { PORTLESS_LAUNCHD_PLIST } from "../steps/services.ts";
import { brand } from "../../../packages/brand/src/index.ts";

// ─── ground truth, shaped from the real CLIs captured on 2026-09-03 ───
// The fixtures under ./fixtures/ preserve the captured shape exactly (every field,
// the nested mcpServers variants, the human form's chevron glyph and indentation);
// only values (names, paths) are sanitized for a public repo. Every plugin-list and
// doctor fixture below traces back to one of these three files rather than an
// invented shape: the two Critical defects this suite guards against both shipped
// because the old fixtures were invented and agreed with code that had never run
// against a real machine.

const FIXTURE_DIR = join(import.meta.dir, "fixtures");

/** Real `claude plugin list --json` shape: every BASE_PLUGINS entry enabled, plus other real plugins. */
const REAL_PLUGIN_LIST_JSON = readFileSync(join(FIXTURE_DIR, "plugin-list.json"), "utf8");
type RealPluginEntry = { id: string; enabled: boolean };
const REAL_PLUGIN_ENTRIES: RealPluginEntry[] = JSON.parse(REAL_PLUGIN_LIST_JSON);

/** Real `claude plugin list` (human form): a chevron glyph before each name, never the bare id. */
const REAL_PLUGIN_LIST_TXT = readFileSync(join(FIXTURE_DIR, "plugin-list.txt"), "utf8");

interface RealDoctorCheck {
  id: string;
  status: string;
  message: string;
  remediation: string | null;
}
interface RealDoctor {
  schemaVersion: number;
  ok: boolean;
  profile: string;
  checks: RealDoctorCheck[];
}

/** Real `fast-browser doctor --json` shape from a fully healthy machine: all 21 checks report "pass". */
const REAL_DOCTOR: RealDoctor = JSON.parse(readFileSync(join(FIXTURE_DIR, "doctor.json"), "utf8"));

/**
 * Real `fast-browser doctor --checks … --json` from bundled fast-browser 0.1.8
 * under a HOME holding only the pinned runtime: a setup that installed the
 * runtime, then stopped before writing ~/.fast-browser/config.json.
 */
const SETUP_INCOMPLETE_DOCTOR: RealDoctor = JSON.parse(readFileSync(join(FIXTURE_DIR, "doctor-setup-incomplete.json"), "utf8"));

const WEB_STORE_URL = "https://chromewebstore.google.com/detail/fnfikoifhimpdedpdepehibjjkcfbacm";

function withCheckStatus(doctor: RealDoctor, id: string, status: string): RealDoctor {
  return { ...doctor, checks: doctor.checks.map((c) => (c.id === id ? { ...c, status } : c)) };
}

function withCheck(doctor: RealDoctor, id: string, patch: Record<string, unknown>): RealDoctor {
  return { ...doctor, checks: doctor.checks.map((c) => (c.id === id ? { ...c, ...patch } : c)) };
}

function withoutCheck(doctor: RealDoctor, id: string): RealDoctor {
  return { ...doctor, checks: doctor.checks.filter((c) => c.id !== id) };
}

function pluginListJsonWithout(...ids: string[]): string {
  return JSON.stringify(REAL_PLUGIN_ENTRIES.filter((e) => !ids.includes(e.id)));
}

function pluginListJsonWithDisabled(id: string): string {
  return JSON.stringify(REAL_PLUGIN_ENTRIES.map((e) => (e.id === id ? { ...e, enabled: false } : e)));
}

/** No bundled/user copy of anything, no detected editors — the safe default so a test that doesn't care about tool.fast-browser or tool.editor never touches the real machine's /Applications or a real bundle lookup. */
function noopResolution(tool: string): ToolResolution {
  return { tool, bundled: null, exec: null, userCopy: null, linked: false, chosen: null };
}

const NOOP_SEAMS: ToolsSeams = { resolveTool: (_p, tool) => noopResolution(tool), detectEditors: () => [] };
const NO_SECRETS: SecretPresence = { has: async () => null };
const HAS_KEY: SecretPresence = { has: async () => "lin_api_k" };

const TIMEOUT: ExecScript = () => ({ code: 124, stdout: "", stderr: "" });
/** fakeProbes' default home with Claude Code where the vendor script puts it. */
const CLAUDE_AT_VENDOR_PATH = { "/fake-home/.local/bin/claude": "bin" };

async function pickRow(rowsP: ReturnType<typeof toolRows>, id: string) {
  const rows = await rowsP;
  const r = rows.find((row) => row.id === id);
  if (!r) throw new Error(`no row ${id}; got ids: ${rows.map((row) => row.id).join(", ")}`);
  return r;
}

describe("extractVersion", () => {
  test("plain version string", () => expect(extractVersion("0.8.0\n")).toBe("0.8.0"));
  test("prefixed with a leading v", () => expect(extractVersion("v0.8.0")).toBe("0.8.0"));
  test("prose before the version", () => expect(extractVersion("herdr version 0.8.0")).toBe("0.8.0"));
  test("a build-date-prefixed banner prefers the dotted version over the leading date", () => {
    expect(extractVersion("2026-08-22 build 1.2.3")).toBe("1.2.3");
  });
  test("a bare number with no dots falls back to the number", () => expect(extractVersion("24")).toBe("24"));
  test("nothing numeric falls back to the trimmed input", () => expect(extractVersion("  no version here  ")).toBe("no version here"));
});

describe("toolRows — tool.flock", () => {
  const FLOCK_PLIST = "/Applications/Flock.app/Contents/Info.plist";
  const flockRowOf = (p: ReturnType<typeof fakeProbes>) => pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.flock");
  const plutil =
    (id: string, version: string): ExecScript =>
    (argv) => (argv[0] === "/usr/bin/plutil" ? ok(`${argv[2] === "CFBundleIdentifier" ? id : version}\n`) : ok());

  test("flock row reads ready with its version", async () => {
    const r = await flockRowOf(fakeProbes({ files: { [FLOCK_PLIST]: "plist" }, exec: plutil("dev.mattstack.Flock", "0.12.2") }));
    expect(r).toMatchObject({ kind: "tool", title: "Flock", why: "The Mac app for your herdr panes and agents.", required: true, recheck: "on-activate", status: "ready", detail: "Flock 0.12.2" });
    expect(r.action).toBeNull();
  });

  test("the app renamed to Stable.app reads ready too", async () => {
    const r = await flockRowOf(fakeProbes({ files: { "/Applications/Stable.app/Contents/Info.plist": "plist" }, exec: plutil("dev.mattstack.Flock", "0.13.0") }));
    expect(r).toMatchObject({ status: "ready", detail: "Flock 0.13.0" });
  });

  test("flock row reads missing with Install", async () => {
    const r = await flockRowOf(fakeProbes());
    expect(r.status).toBe("missing");
    expect(r.detail).toBe("Flock is not installed");
    expect(r.action).toEqual({ type: "install", label: "Install", tool: "flock-app", via: "download" });
  });

  test("a Mac below macOS 15 with no Flock reads optional and skipped, with nothing to press", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "sw_vers" ? ok("14.7.1\n") : ok());
    const r = await flockRowOf(fakeProbes({ exec }));
    expect(r).toMatchObject({ required: false, status: "skipped", detail: "Flock needs macOS 15 or newer" });
    expect(r.action).toBeNull();
  });

  test("macOS 15 or an unreadable version still offers Install", async () => {
    const at15: ExecScript = (argv) => (argv[0] === "sw_vers" ? ok("15.0\n") : ok());
    expect(await flockRowOf(fakeProbes({ exec: at15 }))).toMatchObject({ required: true, status: "missing" });
    const unreadable: ExecScript = (argv) => (argv[0] === "sw_vers" ? missing("sw_vers") : ok());
    expect(await flockRowOf(fakeProbes({ exec: unreadable }))).toMatchObject({ required: true, status: "missing" });
  });

  test("an installed Flock is ready on macOS 14 too", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "sw_vers" ? ok("14.7.1\n") : plutil("dev.mattstack.Flock", "0.12.2")(argv, {}));
    expect(await flockRowOf(fakeProbes({ files: { [FLOCK_PLIST]: "plist" }, exec }))).toMatchObject({ status: "ready", required: true });
  });

  test("Flock-dev alone reads missing", async () => {
    const r = await flockRowOf(fakeProbes({ files: { [FLOCK_PLIST]: "plist" }, exec: plutil("dev.mattstack.Flock.dev", "0.12.2") }));
    expect(r.status).toBe("missing");
  });

  test("a Flock whose version cannot be read is ready as plain Flock", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "/usr/bin/plutil" ? (argv[2] === "CFBundleIdentifier" ? ok("dev.mattstack.Flock\n") : missing("plutil")) : ok());
    const r = await flockRowOf(fakeProbes({ files: { [FLOCK_PLIST]: "plist" }, exec }));
    expect(r).toMatchObject({ status: "ready", detail: "Flock" });
  });
});

describe("toolRows — tool.herdr", () => {
  test("127 with brew available -> missing, install action via the fork's download", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "herdr" && argv[1] === "--version" ? missing("herdr") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("missing");
    expect(r.action).toEqual({ type: "install", label: "Install", tool: "herdr", via: "download" });
  });

  test("127 with no brew -> install action via download", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "herdr" && argv[1] === "--version" ? missing("herdr") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.action).toEqual({ type: "install", label: "Install", tool: "herdr", via: "download" });
  });

  test("--version times out -> error, never missing/needs-you", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: TIMEOUT }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("did not answer in time");
  });

  test("probes the copy the resolver chose, so the row and the integration step read the same herdr", async () => {
    const brewed = "/opt/homebrew/bin/herdr";
    const seen: string[][] = [];
    const exec: ExecScript = (argv) => {
      seen.push(argv);
      if (argv[0] === brewed && argv[1] === "--version") return ok("herdr 0.9.5-ms.5\n");
      if (argv[0] === brewed && argv[1] === "integration") return ok("claude: current (v7) (/x)\n");
      return argv[0] === "herdr" ? ok("0.1.0\n") : ok();
    };
    const seams = { ...NOOP_SEAMS, resolveTool: (_p: unknown, tool: string) => ({ tool, bundled: null, exec: tool === "herdr" ? [brewed] : null, userCopy: tool === "herdr" ? brewed : null, linked: false, chosen: tool === "herdr" ? brewed : null }) };
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, seams), "tool.herdr");
    expect(r.status).toBe("ready");
    expect(seen).toContainEqual([brewed, "--version"]);
    expect(seen).toContainEqual([brewed, "integration", "status"]);
    expect(seen.some((argv) => argv[0] === "herdr")).toBe(false);
  });

  test("skips rt's own wrapper in ~/.local/bin end to end, with the real resolver", async () => {
    const home = "/home/acme";
    const brewed = "/opt/homebrew/bin/herdr";
    const seen: string[][] = [];
    const exec: ExecScript = (argv) => {
      seen.push(argv);
      if (argv[0] === brewed && argv[1] === "--version") return ok("herdr 0.9.5-ms.5\n");
      if (argv[0] === brewed && argv[1] === "integration") return ok("claude: current (v7) (/x)\n");
      return ok();
    };
    const p = fakeProbes({ home, env: { PATH: "/usr/bin:/bin" }, exec, files: { [`${home}/.local/bin/herdr`]: "#!/bin/sh\n# mattstack-link: herdr\nexec x\n", [brewed]: "bin" } });
    const seams = { ...NOOP_SEAMS, resolveTool };
    expect((await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, seams), "tool.herdr")).status).toBe("ready");
    expect(seen).toContainEqual([brewed, "--version"]);
    expect(seen.some((argv) => argv[0] === "herdr")).toBe(false);
  });

  test("a fork build + the claude line reads 'current' -> ready, noting the list was not checked", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "herdr" && argv[1] === "--version") return ok("herdr 0.9.5-ms.5\n");
      if (argv[0] === "herdr" && argv[1] === "integration" && argv[2] === "status") {
        return ok("claude: current (v7) (/Users/x/.claude/hooks/herdr-agent-state.sh)\ncodex: current (v7) (/Users/x/.codex/herdr-agent-state.sh)\n");
      }
      if (argv[1] === "session") return ok('{"sessions":[]}');
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("herdr 0.9.5-ms.5, Claude integration installed (rt could not check for a newer build)");
    expect(r.required).toBe(true);
  });

  test("the claude line reads 'not installed' -> needs-you, not a false ready (H1)", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "herdr" && argv[1] === "--version") return ok("herdr 0.9.5-ms.5\n");
      if (argv[0] === "herdr" && argv[1] === "integration" && argv[2] === "status") {
        return ok("claude: not installed (/Users/x/.claude/hooks/herdr-agent-state.sh)\ncodex: current (v7) (/Users/x/.codex/herdr-agent-state.sh)\n");
      }
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("herdr 0.9.5-ms.5, Claude integration not installed");
    expect(r.action).toEqual({ type: "run", label: "Install integration", verb: ["tools", "setup", "herdr"] });
    // Install's own herdr.integration step adds it — the binary gates Install, the integration never.
    expect(r.required).toBe(false);
    expect(r.optionalNote).toContain("Install");
  });

  test("the claude line is entirely absent -> error, never a determined negative", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "herdr" && argv[1] === "--version") return ok("herdr 0.9.5-ms.5\n");
      if (argv[0] === "herdr" && argv[1] === "integration") return ok("codex: current (v7) (/x)\n");
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("error");
  });

  test("integration status times out -> error", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "herdr" && argv[1] === "--version") return ok("herdr 0.9.5-ms.5\n");
      if (argv[0] === "herdr" && argv[1] === "integration") return { code: 124, stdout: "", stderr: "" };
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("error");
  });

  test("integration status a hard failure (non-0, non-124) -> error", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "herdr" && argv[1] === "--version") return ok("herdr 0.9.5-ms.5\n");
      if (argv[0] === "herdr" && argv[1] === "integration") return { code: 1, stdout: "", stderr: "boom" };
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("error");
  });

  test("a herdr whose --version fails offers Upgrade", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "herdr" && argv[1] === "--version" ? { code: 1, stdout: "", stderr: "dyld: Library not loaded" } : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("error");
    expect(r.required).toBe(true);
    expect(r.action).toEqual({ type: "install", label: "Upgrade", tool: "herdr", via: "download" });
  });

  test("stock herdr -> invalid, Upgrade installs the minimum when the list is unreachable", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "herdr" && argv[1] === "--version" ? ok("herdr 0.9.9\n") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.status).toBe("invalid");
    expect(r.required).toBe(true);
    expect(r.detail).toBe("herdr 0.9.9 is not the mattstack build. Upgrade installs 0.9.5-ms.5");
    expect(r.action).toEqual({ type: "install", label: "Upgrade", tool: "herdr", via: "download" });
  });

});

describe("toolRows — tool.herdr against the fork's build list", () => {
  const HOME = "/fake-home";
  const LOCAL = `${HOME}/.local/bin/herdr`;
  const sha = "a".repeat(64);
  const asset = (v: string) => ({ url: `https://github.com/m4ttstack/herdr/releases/download/v${v}/herdr-macos-aarch64`, sha256: sha });
  const buildsOf = (changes: Record<string, boolean>) =>
    JSON.stringify({
      schema: 1,
      newest: Object.keys(changes).at(-1),
      builds: Object.entries(changes).map(([version, changesServer]) => ({ version, herdr: "0.9.5", revision: Number(version.split("-ms.")[1]), changesServer, assets: { arm64: asset(version) }, supersedes: [] })),
    });
  const builds = buildsOf({ "0.9.5-ms.5": true, "0.9.5-ms.6": true });
  const listFetch = async () => ({ status: 200, body: builds, headers: {} });
  const INTEGRATED = "claude: current (v7) (/x)\n";

  interface HerdrScript {
    version: string;
    /** A version per binary path, for a herdr other than the one setup runs. */
    versions?: Record<string, string>;
    sessions?: { name: string; socket: string; version: string }[];
    integration?: string;
  }

  function herdrExec(script: HerdrScript): ExecScript {
    return (argv, opts) => {
      if (argv[1] === "--version") return ok(`herdr ${script.versions?.[argv[0]!] ?? script.version}\n`);
      if (argv[1] === "integration") return ok(script.integration ?? INTEGRATED);
      if (argv[1] === "session" && argv[2] === "list") {
        return ok(JSON.stringify({ sessions: (script.sessions ?? []).map((s) => ({ name: s.name, running: true, socket_path: s.socket })) }));
      }
      if (argv[1] === "status" && argv[2] === "server") {
        const s = script.sessions?.find((x) => x.socket === opts?.env?.HERDR_SOCKET_PATH);
        return s?.version ? ok(JSON.stringify({ running: true, version: s.version })) : { code: 1, stdout: "", stderr: "" };
      }
      return ok();
    };
  }

  function herdrProbes(script: HerdrScript, extra: Parameters<typeof fakeProbes>[0] = {}) {
    return fakeProbes({ home: HOME, exec: herdrExec(script), fetch: listFetch, ...extra });
  }

  const resolvedTo = (path: string): ToolsSeams => ({
    ...NOOP_SEAMS,
    resolveTool: (_p, tool) => (tool === "herdr" ? { tool, bundled: null, exec: [path], userCopy: path, linked: false, chosen: path } : noopResolution(tool)),
  });
  const herdrRowOf = (p: ReturnType<typeof fakeProbes>, seams: ToolsSeams = resolvedTo(LOCAL)) => pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, seams), "tool.herdr");
  const UPGRADE: Action = { type: "install", label: "Upgrade", tool: "herdr", via: "download" };

  test("newest fork build with the integration reads ready", async () => {
    const p = herdrProbes({ version: "0.9.5-ms.6" });
    const r = await herdrRowOf(p);
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("herdr 0.9.5-ms.6, Claude integration installed");
    expect(p.calls.fetch).toEqual(["https://github.com/m4ttstack/herdr/releases/latest/download/herdr-builds.json"]);
  });

  test("Homebrew herdr is named even when the version is also stock", async () => {
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5" }, { links: { "/opt/homebrew/bin/herdr": "../Cellar/herdr/0.9.5/bin/herdr" } }));
    expect(r.status).toBe("invalid");
    expect(r.required).toBe(true);
    expect(r.detail).toBe("Homebrew's herdr would run instead of the mattstack build. Upgrade removes it");
    expect(r.action).toEqual(UPGRADE);
  });

  test("Homebrew's herdr left beside a current build offers Upgrade, which removes it", async () => {
    const links = { "/opt/homebrew/bin/herdr": "../Cellar/herdr/0.9.5/bin/herdr", "/usr/local/bin/herdr": "../Cellar/herdr/0.9.5/bin/herdr" };
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6" }, { links }));
    expect(r.status).toBe("invalid");
    expect(r.required).toBe(true);
    expect(r.detail).toBe("Homebrew's herdr is still installed beside the mattstack build. Upgrade removes it");
    expect(r.action).toEqual(UPGRADE);
  });

  test("stock herdr reads invalid with Upgrade to the list's newest", async () => {
    const r = await herdrRowOf(herdrProbes({ version: "0.9.9" }));
    expect(r.status).toBe("invalid");
    expect(r.required).toBe(true);
    expect(r.detail).toBe("herdr 0.9.9 is not the mattstack build. Upgrade installs 0.9.5-ms.6");
    expect(r.action).toEqual(UPGRADE);
  });

  test.each(["0.9.4-ms.3", "0.9.5-ms.4"])("a fork build below the minimum reads invalid: %s", async (version) => {
    const r = await herdrRowOf(herdrProbes({ version }));
    expect(r.status).toBe("invalid");
    expect(r.required).toBe(true);
    expect(r.detail).toBe(`herdr ${version} is older than 0.9.5-ms.5, which ${brand.displayName} needs`);
    expect(r.action).toEqual(UPGRADE);
  });

  test("an older fork build reads needs-you, optional, with Upgrade", async () => {
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.5" }));
    expect(r.status).toBe("needs-you");
    expect(r.required).toBe(false);
    expect(r.optionalNote).toBe("Installed by Install (herdr.integration).");
    expect(r.detail).toBe("herdr 0.9.5-ms.5 has a newer mattstack build, 0.9.5-ms.6");
    expect(r.action).toEqual(UPGRADE);
  });

  test("non-brew shadow offers steps, never deletes", async () => {
    const shadow = "/Users/x/.cargo/bin/herdr";
    const p = herdrProbes({ version: "0.9.5-ms.6", versions: { [shadow]: "0.9.5" } }, { env: { PATH: `/Users/x/.cargo/bin:${HOME}/.local/bin:/usr/bin` }, files: { [shadow]: "bin", [LOCAL]: "bin" } });
    const r = await herdrRowOf(p);
    expect(r.status).toBe("invalid");
    expect(r.required).toBe(true);
    expect(r.detail).toBe(`${shadow} would run instead of the mattstack build. rt did not make it, so rt left it alone`);
    expect(r.action).toEqual({ type: "steps", label: "Show steps…", steps: [`rm ${shadow}`] });
    expect(p.calls.removed).toEqual([]);
    expect(p.calls.exec.some((argv) => argv[0] === "rm")).toBe(false);
  });

  test("a shadow whose path has a space is quoted in its step", async () => {
    const shadow = "/Users/x/my tools/herdr";
    const p = herdrProbes({ version: "0.9.5-ms.6", versions: { [shadow]: "0.9.5" } }, { env: { PATH: `/Users/x/my tools:${HOME}/.local/bin` }, files: { [shadow]: "bin", [LOCAL]: "bin" } });
    expect((await herdrRowOf(p)).action).toEqual({ type: "steps", label: "Show steps…", steps: ["rm '/Users/x/my tools/herdr'"] });
  });

  test("a fork build earlier on PATH than ~/.local/bin is no shadow", async () => {
    const other = "/Users/x/.cargo/bin/herdr";
    const p = herdrProbes({ version: "0.9.5-ms.6", versions: { [other]: "0.9.5-ms.5" } }, { env: { PATH: `/Users/x/.cargo/bin:${HOME}/.local/bin` }, files: { [other]: "bin", [LOCAL]: "bin" } });
    expect((await herdrRowOf(p)).status).toBe("ready");
  });

  test("a dev fork build outside ~/.local/bin, with none there, reads ready", async () => {
    for (const dev of ["/Users/x/bin/herdr", "/Users/x/.cargo/bin/herdr"]) {
      const p = herdrProbes({ version: "0.9.5-ms.13" }, { env: { PATH: `${dev.slice(0, -"/herdr".length)}:/usr/bin` }, files: { [dev]: "bin" } });
      const r = await herdrRowOf(p, resolvedTo(dev));
      expect({ dev, status: r.status }).toEqual({ dev, status: "ready" });
      expect(p.calls.exec.some((argv) => argv[0] === "rm")).toBe(false);
    }
  });

  test("a link to ~/.local/bin/herdr earlier on PATH is no shadow", async () => {
    const p = herdrProbes({ version: "0.9.5-ms.6" }, { env: { PATH: `/Users/x/bin:${HOME}/.local/bin` }, links: { "/Users/x/bin/herdr": LOCAL }, files: { [LOCAL]: "bin" } });
    expect((await herdrRowOf(p)).status).toBe("ready");
  });

  test("a link to ~/.local/bin/herdr ends the scan, so a stock copy after it is no shadow", async () => {
    const stock = "/Users/x/.cargo/bin/herdr";
    const p = herdrProbes(
      { version: "0.9.5-ms.6", versions: { [stock]: "0.9.5" } },
      { env: { PATH: `/Users/x/bin:/Users/x/.cargo/bin:${HOME}/.local/bin` }, links: { "/Users/x/bin/herdr": LOCAL }, files: { [stock]: "bin", [LOCAL]: "bin" } },
    );
    expect((await herdrRowOf(p)).status).toBe("ready");
  });

  test("a fork build earlier on PATH ends the scan, so a stock copy after it is no shadow", async () => {
    const [fork, stock] = ["/Users/x/a/herdr", "/Users/x/.cargo/bin/herdr"];
    const p = herdrProbes(
      { version: "0.9.5-ms.6", versions: { [stock]: "0.9.5" } },
      { env: { PATH: `/Users/x/a:/Users/x/.cargo/bin:${HOME}/.local/bin` }, files: { [fork]: "bin", [stock]: "bin", [LOCAL]: "bin" } },
    );
    expect((await herdrRowOf(p)).status).toBe("ready");
  });

  test("a link to Homebrew's current build offers Upgrade, never a bare uninstall", async () => {
    const links = { "/opt/homebrew/bin/herdr": "../Cellar/herdr/0.9.5/bin/herdr", [LOCAL]: "/opt/homebrew/bin/herdr" };
    expect((await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6" }, { links }))).action).toEqual(UPGRADE);
  });

  test("sessions that cannot be listed read ready, and say the servers were not checked", async () => {
    const p = herdrProbes({ version: "0.9.5-ms.6" });
    const exec = p.exec;
    p.exec = async (argv, opts) => (argv[1] === "session" ? { code: 124, stdout: "", stderr: "" } : exec(argv, opts));
    const r = await herdrRowOf(p);
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("herdr 0.9.5-ms.6, Claude integration installed (rt could not check its running servers)");
  });

  test("a fork build below the minimum earlier on PATH is a shadow", async () => {
    const old = "/Users/x/.cargo/bin/herdr";
    const p = herdrProbes({ version: "0.9.5-ms.6", versions: { [old]: "0.9.4-ms.3" } }, { env: { PATH: `/Users/x/.cargo/bin:${HOME}/.local/bin` }, files: { [old]: "bin", [LOCAL]: "bin" } });
    const r = await herdrRowOf(p);
    expect(r.status).toBe("invalid");
    expect(r.action).toEqual({ type: "steps", label: "Show steps…", steps: [`rm ${old}`] });
  });

  test("a current build that only Homebrew has offers Upgrade, never a bare uninstall", async () => {
    const brew = "/opt/homebrew/bin/herdr";
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6" }, { links: { [brew]: "../Cellar/herdr/0.9.5/bin/herdr" } }), resolvedTo(brew));
    expect(r.status).toBe("invalid");
    expect(r.action).toEqual(UPGRADE);
  });

  test("a missing Claude integration is named before a stale server", async () => {
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6", integration: "claude: not installed (/x)\n", sessions: [{ name: "work", socket: "/s/work.sock", version: "0.9.5-ms.5" }] }));
    expect(r.detail).toBe("herdr 0.9.5-ms.6, Claude integration not installed");
    expect(r.action).toEqual({ type: "run", label: "Install integration", verb: ["tools", "setup", "herdr"] });
  });

  test("a herdr after ~/.local/bin on PATH is no shadow", async () => {
    const p = herdrProbes({ version: "0.9.5-ms.6" }, { env: { PATH: `${HOME}/.local/bin:/Users/x/.cargo/bin` }, files: { "/Users/x/.cargo/bin/herdr": "bin", [LOCAL]: "bin" } });
    expect((await herdrRowOf(p)).status).toBe("ready");
  });

  test("stale server reads needs-you with Restart", async () => {
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6", sessions: [{ name: "work", socket: "/s/work.sock", version: "0.9.5-ms.5" }] }));
    expect(r.status).toBe("needs-you");
    expect(r.required).toBe(false);
    expect(r.optionalNote).toBe("herdr keeps working; panes end only when you restart it.");
    expect(r.detail).toBe("Restart herdr when your agents are done");
    expect(r.action).toEqual({ type: "run", label: "Restart herdr", verb: ["tools", "restart", "herdr"] });
  });

  test("a server no build since has changed reads ready, with no Restart", async () => {
    const body = buildsOf({ "0.9.5-ms.5": true, "0.9.5-ms.6": false });
    const p = herdrProbes({ version: "0.9.5-ms.6", sessions: [{ name: "work", socket: "/s/work.sock", version: "0.9.5-ms.5" }] }, { fetch: async () => ({ status: 200, body, headers: {} }) });
    const r = await herdrRowOf(p);
    expect(r.status).toBe("ready");
    expect(r.action).toBeNull();
  });

  test("a stock version string that is not a version is never quoted", async () => {
    const p = fakeProbes({ home: HOME, fetch: listFetch, exec: (argv) => (argv[1] === "--version" ? ok("development build\n") : ok()) });
    expect((await herdrRowOf(p)).detail).toBe("herdr is not the mattstack build. Upgrade installs 0.9.5-ms.6");
  });

  test("an outdated fork build behind a stock shadow reads the shadow row", async () => {
    const shadow = "/Users/x/.cargo/bin/herdr";
    const p = herdrProbes({ version: "0.9.5-ms.5", versions: { [shadow]: "0.9.5" } }, { env: { PATH: `/Users/x/.cargo/bin:${HOME}/.local/bin` }, files: { [shadow]: "bin", [LOCAL]: "bin" } });
    const r = await herdrRowOf(p);
    expect(r.detail).toBe(`${shadow} would run instead of the mattstack build. rt did not make it, so rt left it alone`);
    expect(r.required).toBe(true);
  });

  test("a server whose version cannot be read reads needs-you with Restart", async () => {
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6", sessions: [{ name: "work", socket: "/s/work.sock", version: "" }] }));
    expect(r.action).toEqual({ type: "run", label: "Restart herdr", verb: ["tools", "restart", "herdr"] });
  });

  test("with the build list unreachable, only a stock server waits on Restart", async () => {
    const offline = { fetch: async () => ({ status: 404, body: "Not Found", headers: {} }) };
    const fork = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6", sessions: [{ name: "work", socket: "/s/work.sock", version: "0.9.5-ms.5" }] }, offline));
    expect(fork.status).toBe("ready");
    const stock = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6", sessions: [{ name: "work", socket: "/s/work.sock", version: "0.9.5" }] }, offline));
    expect(stock.action).toEqual({ type: "run", label: "Restart herdr", verb: ["tools", "restart", "herdr"] });
  });

  test("a server already on the installed build reads ready", async () => {
    const r = await herdrRowOf(herdrProbes({ version: "0.9.5-ms.6", sessions: [{ name: "work", socket: "/s/work.sock", version: "0.9.5-ms.6" }] }));
    expect(r.status).toBe("ready");
  });
});

describe("toolRows — tool.claude", () => {
  test("127 -> missing, install action", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "--version" ? missing("claude") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("missing");
    expect(r.action).toEqual({ type: "install", label: "Install", tool: "claude", via: "vendor" });
    expect(r.recheck).toBe("on-activate");
  });

  test("a claude that runs from outside ~/.local/bin -> needs-you with the vendor install, before any sign-in check", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("2.1.0\n");
      if (argv[0] === "claude" && argv[1] === "auth") return ok(JSON.stringify({ loggedIn: true }));
      return ok();
    };
    const p = fakeProbes({ exec, files: { "/opt/homebrew/bin/claude": "bin" } });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("needs-you");
    expect(r.required).toBe(true);
    expect(r.detail).toBe(`Claude Code needs to be installed where ${brand.displayName} looks for it`);
    expect(r.action).toEqual({ type: "install", label: "Install", tool: "claude", via: "vendor" });
    expect(p.calls.exec).not.toContainEqual(["claude", "auth", "status"]);
  });

  test("a claude at ~/.local/bin goes on to the sign-in check", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("2.1.0\n");
      if (argv[0] === "claude" && argv[1] === "auth") return ok(JSON.stringify({ loggedIn: true }));
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("ready");
  });

  test("a hung or broken claude elsewhere, with none at ~/.local/bin, still offers the vendor install", async () => {
    for (const answer of [{ code: 124, stdout: "", stderr: "" }, { code: 1, stdout: "", stderr: "dyld: missing library" }]) {
      const exec: ExecScript = (argv) => (argv[0] === "claude" ? answer : ok());
      const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
      expect([r.status, r.action?.type]).toEqual(["needs-you", "install"]);
    }
  });

  test("--version times out -> error", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: TIMEOUT, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("error");
  });

  test("auth status JSON loggedIn:true -> ready, signed in (never trusts exit 0 alone)", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth" && argv[2] === "status") return ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("Claude Code 1.2.3, signed in");
  });

  test("auth status JSON loggedIn:false, exit 0 -> needs-you (M2: exit 0 is not proof of sign-in)", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return ok(JSON.stringify({ loggedIn: false }));
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("needs-you");
    // The binary gates Install; the sign-in never does.
    expect(r.required).toBe(false);
  });

  test("not signed in offers Sign in to Claude, which runs rt setup claude connect", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return ok(JSON.stringify({ loggedIn: false }));
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.detail).toBe("Not signed in yet");
    expect(r.action).toEqual({ type: "run", label: "Sign in to Claude", verb: ["setup", "claude", "connect"] });
    expect(r.optionalNote).toBeNull();
  });

  test("no row tells the member to open a terminal", async () => {
    const answers: ExecResult[] = [ok(JSON.stringify({ loggedIn: false })), { code: 1, stdout: "", stderr: "unknown command \"auth\"" }, { code: 1, stdout: "", stderr: "not logged in" }];
    for (const answer of answers) {
      const exec: ExecScript = (argv) => {
        if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
        if (argv[0] === "claude" && argv[1] === "auth") return answer;
        return ok();
      };
      const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
      const steps = r.action?.type === "steps" ? r.action.steps : [];
      for (const text of [r.detail, ...steps]) {
        expect(text).not.toContain("terminal");
        expect(text).not.toContain("Run: claude");
      }
    }
  });

  test("auth status unknown subcommand (stderr mentions unknown) -> needs-you, sign-in not checked — never a guessed ready (H-1)", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return { code: 1, stdout: "", stderr: "unknown command \"auth\"" };
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("sign-in could not be checked");
    expect(r.action).not.toBeNull();
  });

  test("unknown subcommand sniffed off STDOUT too, not stderr only (L13) -> needs-you, never a guessed ready (H-1)", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return { code: 1, stdout: "Unknown subcommand: auth", stderr: "" };
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("sign-in could not be checked");
  });

  test("auth status known non-zero exit, non-JSON -> needs-you, Sign in to Claude", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return { code: 1, stdout: "", stderr: "not logged in" };
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Not signed in yet");
  });

  test("auth status times out -> error", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return { code: 124, stdout: "", stderr: "" };
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("error");
  });

  test("auth status exits 0 with an unparseable, non-'unknown' response -> error (can't determine)", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return ok("garbled non-json output");
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.status).toBe("error");
  });
});

describe("toolRows — tool.fast-browser", () => {
  test("not resolvable -> missing with the link-bundled action, and this is the one state that gates", async () => {
    const r = await pickRow(toolRows(fakeProbes(), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.fast-browser");
    expect(r.status).toBe("missing");
    expect(r.required).toBe(true);
    expect(r.action).toEqual({ type: "link-bundled", label: `Use ${brand.displayName}'s`, tool: "fast-browser" });
  });

  function fastBrowserSeams(): ToolsSeams {
    return { ...NOOP_SEAMS, resolveTool: (_p, tool) => (tool === "fast-browser" ? { tool, bundled: "node", exec: ["node", "fast-browser.mjs"], userCopy: null, linked: false, chosen: "node" } : noopResolution(tool)) };
  }

  /** Feeds `report` back as doctor's JSON envelope. */
  function doctorExec(report: unknown, code = 0): ExecScript {
    return (argv) => (argv[2] === "doctor" ? { code, stdout: JSON.stringify(report), stderr: "" } : ok());
  }

  test("real fully healthy envelope -> ready, and doctor ran through the resolved exec (C2)", async () => {
    const p = fakeProbes({ exec: doctorExec(REAL_DOCTOR) });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(p.calls.exec).toContainEqual(["node", "fast-browser.mjs", "doctor", "--checks", "runtime-checksum,extension-installed,extension-loaded,pairing,data-permissions", "--json"]);
    expect(r.status).toBe("ready");
  });

  test("a fast-browser without --checks refuses it as a usage error -> rerun as a full doctor", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[2] !== "doctor") return ok();
      if (argv.includes("--checks")) return { code: 2, stdout: "", stderr: "UsageError: unsupported argument: --checks" };
      return ok(JSON.stringify(REAL_DOCTOR));
    };
    const p = fakeProbes({ exec });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(p.calls.exec).toContainEqual(["node", "fast-browser.mjs", "doctor", "--json"]);
    expect(r.status).toBe("ready");
  });

  // The runtime is created by the fastbrowser.setup Install step, so before
  // Install it cannot exist and no checklist action can create it. A required
  // row here left canInstall false forever on any Mac with Chrome.
  test("runtime-checksum check fails does not gate, even with Chrome installed", async () => {
    const p = fakeProbes({ exec: doctorExec(withCheckStatus(REAL_DOCTOR, "runtime-checksum", "fail")) });
    p.mkdirp("/Applications/Google Chrome.app");
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("needs-you");
    expect(r.required).toBe(false);
    expect(r.optionalNote).toBe("Installed by Install (fastbrowser.setup).");
    expect(r.action).toEqual({ type: "run", label: "Run setup", verb: ["tools", "setup", "fast-browser"] });
  });

  // The runtime lands before setup registers the host plugin, so a setup that
  // refuses there leaves a passing runtime and no config.json; data-permissions
  // is the check that reads that file.
  test("runtime installed but setup never finished (no config.json) -> needs-you with Run setup, not ready", async () => {
    const p = fakeProbes({ exec: doctorExec(SETUP_INCOMPLETE_DOCTOR, 1) });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("The runtime is ready, but setup needs to run again");
    expect(r.required).toBe(false);
    expect(r.action).toEqual({ type: "run", label: "Run setup", verb: ["tools", "setup", "fast-browser"] });
  });

  // `fast-browser setup` run from an rt worktree once left the launcher
  // execing a checkout that was later disposed: the bare command is broken
  // while the bundled copy rt runs is fine.
  test("launcher into a deleted checkout -> needs-you with a relink, not ready", async () => {
    const p = fakeProbes({ exec: doctorExec(REAL_DOCTOR) });
    p.writeFile(
      `${p.home}/.local/bin/fast-browser`,
      '#!/bin/sh\n# Managed by fast-browser setup; rewritten on every setup run. Do not edit.\nexec /usr/bin/env node "/worktrees/gone/bin/fast-browser.mjs" "$@"\n',
    );
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("The fast-browser command points at a copy that no longer exists");
    expect(r.required).toBe(false);
    expect(r.action).toEqual({ type: "link-bundled", label: "Relink", tool: "fast-browser" });
  });

  test("launcher that still runs -> ready, whoever wrote it", async () => {
    const p = fakeProbes({ exec: doctorExec(REAL_DOCTOR) });
    p.writeFile(`${p.home}/.local/bin/fast-browser`, "#!/bin/sh\necho someone else\n");
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("ready");
  });

  test("data-permissions check absent from the report -> error, not a guessed ready", async () => {
    const p = fakeProbes({ exec: doctorExec(withoutCheck(REAL_DOCTOR, "data-permissions")) });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("no permissions check");
    expect(r.required).toBe(false);
  });

  test("solo: a pending (needs-you) branch carries the solo note too, not just the not-resolvable branch", async () => {
    const p = fakeProbes({ exec: doctorExec(withCheckStatus(REAL_DOCTOR, "runtime-checksum", "fail")) });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS, solo: true }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("needs-you");
    expect(r.required).toBe(false);
    expect(r.optionalNote).toBe("Works without this; only the browser skills need it.");
  });

  // An id this build doesn't recognize (an older or newer fast-browser) is
  // not proof the runtime is broken: rt just couldn't determine the answer,
  // so it must never read as the same "not ready" a real fail reads as.
  test("runtime-checksum check absent from the report -> error, not a guessed needs-you", async () => {
    const p = fakeProbes({ exec: doctorExec(withoutCheck(REAL_DOCTOR, "runtime-checksum")) });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("no runtime check");
    expect(r.required).toBe(false);
  });

  test("doctor exits non-zero but prints a parseable healthy report -> ready, not error (M8)", async () => {
    const p = fakeProbes({ exec: doctorExec(REAL_DOCTOR, 1) });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("ready");
  });

  test("doctor parse failure -> error with the stderr head, and still does not gate", async () => {
    const exec: ExecScript = (argv) => (argv[2] === "doctor" ? { code: 1, stdout: "", stderr: "boom\nmore detail" } : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("boom");
    expect(r.required).toBe(false);
  });

  test("doctor times out -> error, and still does not gate", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: TIMEOUT }), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("timed out");
    expect(r.required).toBe(false);
  });

  test("one doctor run feeds both rows", async () => {
    const p = fakeProbes({ exec: doctorExec(REAL_DOCTOR) });
    p.mkdirp("/Applications/Google Chrome.app");
    const rows = await toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams());
    expect(rows.map((r) => r.id)).toContain("tool.fast-browser-extension");
    expect(p.calls.exec.filter((argv) => argv[2] === "doctor").length).toBe(1);
  });

  // RT-138: `fast-browser doctor --json` runs 22 real checks and takes ~20s on
  // a healthy machine, so the shared 5s probe bound was failing a healthy
  // doctor with a 124. Only the doctor call gets the longer bound; every
  // other probe in this module keeps 5000.
  test("doctor exec is issued with a longer timeout than every other probe (RT-138)", async () => {
    const seenTimeouts: Record<string, number | undefined> = {};
    const exec: ExecScript = (argv, execOpts) => {
      if (argv[2] === "doctor") {
        seenTimeouts.doctor = execOpts?.timeoutMs;
        return doctorExec(REAL_DOCTOR)(argv);
      }
      if (argv[0] === "herdr" && argv[1] === "--version") seenTimeouts.herdr = execOpts?.timeoutMs;
      return ok();
    };
    await toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams());
    expect(seenTimeouts.doctor).toBe(45_000);
    expect(seenTimeouts.herdr).toBe(5000);
  });

  test("solo: the binary row is optional and the extension row never gates Finish", async () => {
    const rows = await toolRows(fakeProbes(), [], { arch: "arm64", secrets: NO_SECRETS, solo: true }, NOOP_SEAMS);
    const fb = rows.find((r) => r.id === "tool.fast-browser")!;
    expect(fb.required).toBe(false);
    expect(fb.optionalNote).toBe("Works without this; only the browser skills need it.");
    const ext = rows.find((r) => r.id === "tool.fast-browser-extension")!;
    expect(ext.finishGated).toBe(false);
  });
});

describe("toolRows - tool.fast-browser-extension", () => {
  function fastBrowserSeams(): ToolsSeams {
    return { ...NOOP_SEAMS, resolveTool: (_p, tool) => (tool === "fast-browser" ? { tool, bundled: "node", exec: ["node", "fast-browser.mjs"], userCopy: null, linked: false, chosen: "node" } : noopResolution(tool)) };
  }
  function doctorExec(report: unknown): ExecScript {
    return (argv) => (argv[2] === "doctor" ? ok(JSON.stringify(report)) : ok());
  }
  function withChrome(exec: ExecScript) {
    const p = fakeProbes({ exec });
    p.mkdirp("/Applications/Google Chrome.app");
    return p;
  }

  test("no Chrome -> skipped, nothing to load it into", async () => {
    const p = fakeProbes({ exec: doctorExec(REAL_DOCTOR) });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("skipped");
    expect(r.required).toBe(false);
  });

  // doctor warns when macOS privacy keeps it out of Chrome's profile; its
  // wording addresses a terminal, and here the reader is the app.
  // The row is no longer waivable, so its copy must never offer a skip.
  test("a profile mattstack cannot read asks for Full Disk Access and never offers a skip", async () => {
    const p = withChrome(doctorExec(withCheckStatus(REAL_DOCTOR, "extension-installed", "warn")));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe(`${brand.displayName} cannot read Chrome's profile. Turn on Full Disk Access for ${brand.displayName}, then Re-check`);
    expect(r.action).toEqual({ type: "steps", label: "Show steps…", steps: [`Turn on Full Disk Access for ${brand.displayName} in System Settings, then Re-check`] });
    const steps = (r.action as { steps: string[] }).steps;
    for (const text of [r.detail ?? "", ...steps]) expect(text.toLowerCase()).not.toContain("skip");
    expect(steps.join(" ")).not.toContain("terminal");
  });

  // Install already runs Fast Browser's setup and the default connection is
  // manual, so pairing belongs only to the auto-mode "not paired yet" row.
  test("not loaded offers the same button", async () => {
    const p = withChrome(doctorExec(withCheckStatus(REAL_DOCTOR, "extension-loaded", "fail")));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(r.required).toBe(false);
    expect(r.detail).toBe("Not loaded in Chrome");
    expect(r.action).toEqual(FAST_BROWSER_ADD_ACTION);
  });

  // The extension ships on the Chrome Web Store; doctor's remedy for a missing
  // one still walks a fresh user through Developer mode and Load unpacked.
  test("a missing extension offers Add to Chrome, opening the Web Store", async () => {
    const r = await pickRow(toolRows(withChrome(doctorExec(SETUP_INCOMPLETE_DOCTOR)), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("The pinned Chrome extension is not installed.");
    expect(r.action).toEqual(FAST_BROWSER_ADD_ACTION);
    expect(FAST_BROWSER_ADD_ACTION).toEqual({ type: "open-url", label: "Add to Chrome", url: WEB_STORE_URL, primary: true, waiting: "Waiting for Chrome…", again: "Open again" });
  });

  // extension-loaded passes when no managed extension is loaded at all and
  // leaves that to extension-installed, so reading loaded alone called a Mac
  // with no extension ready.
  test("extension-installed fails while extension-loaded passes -> needs-you with doctor's message and the load steps", async () => {
    const report = withCheck(REAL_DOCTOR, "extension-installed", { status: "fail", message: "The pinned Chrome extension is not installed." });
    const p = withChrome(doctorExec(withCheck(report, "extension-loaded", { message: "No managed Chrome extension load to verify." })));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("The pinned Chrome extension is not installed.");
    expect(r.action).toEqual(FAST_BROWSER_ADD_ACTION);
  });

  // doctor distinguishes a missing extension from a store copy on another
  // version, and only its own remedy fits each; the load steps would swap a
  // store copy for one that never auto-updates.
  test("extension-installed fails with a remedy -> the row's steps are doctor's remedy", async () => {
    const remediation = "Chrome updates it once the store has 0.2.12. To check now, open chrome://extensions, turn on Developer mode, and click Update.";
    const report = withCheck(REAL_DOCTOR, "extension-installed", { status: "fail", message: "The Chrome Web Store copy is at 0.2.11; this Fast Browser pins 0.2.12.", remediation });
    const r = await pickRow(toolRows(withChrome(doctorExec(report)), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(r.action).toEqual({ type: "steps", label: "Show steps…", steps: [remediation] });
  });

  // Swift decodes steps as [String] and detail as String; one wrong-typed
  // field fails the whole plan and the checklist never loads.
  test("a non-string remedy or message from doctor falls back instead of reaching the row", async () => {
    const report = withCheck(REAL_DOCTOR, "extension-installed", { status: "fail", message: 42, remediation: { text: "x" } });
    const r = await pickRow(toolRows(withChrome(doctorExec(report)), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(typeof r.detail).toBe("string");
    expect(r.action).toEqual(FAST_BROWSER_ADD_ACTION);
  });

  // A stale unpacked load needs Chrome's reload arrow; loading unpacked again
  // wipes the reconnect token and forces a re-pair.
  test("extension-loaded fails with a remedy -> the row's steps are doctor's remedy", async () => {
    const remediation = "Open chrome://extensions and click the reload arrow on Fast Browser.";
    const report = withCheck(REAL_DOCTOR, "extension-loaded", { status: "fail", remediation });
    const r = await pickRow(toolRows(withChrome(doctorExec(report)), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(r.action).toEqual({ type: "steps", label: "Show steps…", steps: [remediation] });
  });

  test("extension-installed check absent from the report -> error naming the remedy", async () => {
    const p = withChrome(doctorExec(withoutCheck(REAL_DOCTOR, "extension-installed")));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("no extension check");
    expect(r.action).toEqual({ type: "run", label: "Re-check", verb: ["setup", "status"] });
  });

  // doctor's own "pairing" check already passes whenever the connection mode
  // isn't auto (the documented default). Manual connection is the documented
  // default, so a manually connected machine is healthy. This row reports the
  // check's status rather than inventing an additional rule.
  test("loaded but unpaired keeps the pairing steps", async () => {
    const p = withChrome(doctorExec(withCheckStatus(REAL_DOCTOR, "pairing", "fail")));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("not paired");
    const steps = (r.action as { steps: string[] }).steps;
    expect(steps).toEqual([
      "Click the Fast Browser icon in Chrome and copy its reconnect token",
      "Run: fast-browser configure --connection auto, then paste the token into the Keychain prompt",
      "Run: fast-browser doctor",
    ]);
  });

  test("real fully healthy envelope -> ready (C2: both Fast Browser rows read ready)", async () => {
    const p = withChrome(doctorExec(REAL_DOCTOR));
    const rows = await toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams());
    expect(rows.find((r) => r.id === "tool.fast-browser")?.status).toBe("ready");
    expect(rows.find((r) => r.id === "tool.fast-browser-extension")?.status).toBe("ready");
  });

  // An error row blocks Finish like any other non-ready state, so its detail
  // has to carry the way out; Skip for now must never be the only affordance.
  test("extension-loaded check absent from the report -> error naming the remedy, not a false ready or a false accusation", async () => {
    const p = withChrome(doctorExec(withoutCheck(REAL_DOCTOR, "extension-loaded")));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("extension-loaded");
    expect(r.detail).toContain("update Fast Browser, then Re-check");
    expect(r.action).toEqual({ type: "run", label: "Re-check", verb: ["setup", "status"] });
  });

  test("pairing check absent from the report -> error naming the remedy, not a false ready or a false accusation", async () => {
    const p = withChrome(doctorExec(withoutCheck(REAL_DOCTOR, "pairing")));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("pairing");
    expect(r.detail).toContain("update Fast Browser, then Re-check");
    expect(r.action).toEqual({ type: "run", label: "Re-check", verb: ["setup", "status"] });
  });

  // tool.fast-browser already reports an unreadable doctor; two rows for one
  // fact would just double the noise.
  test("doctor unreadable -> skipped, deferring to the Fast Browser row", async () => {
    const p = withChrome(() => ({ code: 1, stdout: "", stderr: "boom" }));
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
    expect(r.status).toBe("skipped");
  });

  test("the extension row is finish-gated, matching the contract's finish-gated ids", async () => {
    const p = withChrome(doctorExec(withCheckStatus(REAL_DOCTOR, "extension-loaded", "fail")));
    const rows = await toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams());
    expect(rows.filter((r) => r.finishGated).map((r) => r.id)).toEqual([...FINISH_GATED_ROW_IDS]);
  });

  test("every state the extension row can reach carries an action the app can run", async () => {
    const scenarios: ExecScript[] = [
      doctorExec(withCheckStatus(REAL_DOCTOR, "extension-loaded", "fail")),
      doctorExec(withCheckStatus(REAL_DOCTOR, "pairing", "fail")),
      doctorExec(withoutCheck(REAL_DOCTOR, "extension-loaded")),
      doctorExec(withoutCheck(REAL_DOCTOR, "pairing")),
      doctorExec(withCheckStatus(REAL_DOCTOR, "extension-installed", "fail")),
      doctorExec(withoutCheck(REAL_DOCTOR, "extension-installed")),
    ];
    for (const exec of scenarios) {
      const r = await pickRow(toolRows(withChrome(exec), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams()), "tool.fast-browser-extension");
      expect(r.action).not.toBeNull();
      expect(["open-url", "steps", "run"]).toContain(r.action!.type);
    }
  });
});

describe("toolRows — well-formed-JSON-but-wrong-shape doctor payloads: no throw, honest could-not-read path", () => {
  function fastBrowserSeams(): ToolsSeams {
    return { ...NOOP_SEAMS, resolveTool: (_p, tool) => (tool === "fast-browser" ? { tool, bundled: "node", exec: ["node", "fast-browser.mjs"], userCopy: null, linked: false, chosen: "node" } : noopResolution(tool)) };
  }
  function doctorExec(report: unknown): ExecScript {
    return (argv) => (argv[2] === "doctor" ? ok(JSON.stringify(report)) : ok());
  }
  function withChrome(exec: ExecScript) {
    const p = fakeProbes({ exec });
    p.mkdirp("/Applications/Google Chrome.app");
    return p;
  }

  async function assertCouldNotBeRead(report: unknown) {
    const rows = await toolRows(withChrome(doctorExec(report)), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams());
    const main = rows.find((r) => r.id === "tool.fast-browser")!;
    expect(main.status).toBe("error");
    const extension = rows.find((r) => r.id === "tool.fast-browser-extension")!;
    expect(extension.status).toBe("skipped");
    expect(extension.detail).toBe("Fast Browser's doctor report could not be read. See the Fast Browser row");
  }

  // `checks` present but not an array at all: {}.find is not a function is
  // the exact throw this shape used to cause.
  test("checks is an object, not an array -> could-not-read on both rows, never a thrown TypeError", async () => {
    await assertCouldNotBeRead({ checks: {} });
  });

  test("checks is an array whose element is null -> could-not-read on both rows", async () => {
    await assertCouldNotBeRead({ checks: [null] });
  });

  test("checks is an array whose element has no string id -> could-not-read on both rows", async () => {
    await assertCouldNotBeRead({ checks: [{ status: "pass" }] });
  });

  test("valid fixture is unaffected by the shape hardening (regression guard)", async () => {
    const rows = await toolRows(withChrome(doctorExec(REAL_DOCTOR)), [], { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams());
    expect(rows.find((r) => r.id === "tool.fast-browser")?.status).toBe("ready");
    expect(rows.find((r) => r.id === "tool.fast-browser-extension")?.status).toBe("ready");
  });
});

describe("toolRows - tool.plugins", () => {
  function listExec(result: ExecResult): ExecScript {
    return (argv) => (argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list" ? result : ok());
  }

  test("real plugin listing, every baseline plugin present and enabled -> ready", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec(ok(REAL_PLUGIN_LIST_JSON)) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("ready");
    expect(r.required).toBe(false);
    expect(r.optionalNote).toBe("Installed by Install (plugins.install).");
  });

  // `claude plugin list` (no flag) prints "  ❯ chat@mattstack", never the
  // bare id, so feeding that real human-format output through must never be
  // silently read as "no plugins" (missing) or "ready"; it can't be parsed as
  // JSON at all, so it reads as the one status that says rt could not tell.
  test("real human-format listing text (no --json) -> error, never a silent empty-install read (C1)", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec(ok(REAL_PLUGIN_LIST_TXT)) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("error");
    expect(r.status).not.toBe("missing");
    expect(r.status).not.toBe("ready");
  });

  test("chat missing from the real listing -> missing, naming only what is absent", async () => {
    const list = pluginListJsonWithout("chat@mattstack");
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec(ok(list)) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("missing");
    expect(r.detail).toContain("chat@mattstack");
    expect(r.detail).not.toContain("fast-browser@mattstack");
    expect(r.action).toEqual({ type: "run", label: "Install plugins", verb: ["setup", "pack"] });
  });

  describe("a second superpowers beside mattstack's", () => {
    const withExtra = (extra: RealPluginEntry & { scope?: string }) => JSON.stringify([...REAL_PLUGIN_ENTRIES, extra]);
    const rowFor = (json: string) => pickRow(toolRows(fakeProbes({ exec: listExec(ok(json)) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");

    test("the stock copy enabled too -> needs-you naming both, with the disable step in its detail and no action", async () => {
      const r = await rowFor(withExtra({ id: "superpowers@claude-plugins-official", enabled: true }));
      expect(r.status).toBe("needs-you");
      expect(r.detail).toContain("superpowers@mattstack");
      expect(r.detail).toContain("superpowers@claude-plugins-official");
      expect(r.detail).toContain("claude plugin disable superpowers@claude-plugins-official");
      expect(r.action).toBeNull();
    });

    test("the warning never blocks a finished Mac: status mode keeps it not required, so setup stays on ready", async () => {
      const r = await rowFor(withExtra({ id: "superpowers@claude-plugins-official", enabled: true }));
      const flipped = applyInstallSatisfiedFlip([{ id: "tools", title: "Tools", rows: [r] }], "status");
      expect(flipped[0]!.rows[0]!.required).toBe(false);
    });

    test("the stock copy installed but disabled -> ready", async () => {
      const r = await rowFor(withExtra({ id: "superpowers@claude-plugins-official", enabled: false }));
      expect(r.status).toBe("ready");
    });

    test("any other enabled superpowers id is named the same way", async () => {
      const r = await rowFor(withExtra({ id: "superpowers@superpowers-pinned", enabled: true }));
      expect(r.status).toBe("needs-you");
      expect(r.detail).toContain("superpowers@superpowers-pinned");
    });

    test("a second copy enabled at project scope says rt cannot change it", async () => {
      const r = await rowFor(withExtra({ id: "superpowers@claude-plugins-official", enabled: true, scope: "project" }));
      expect(r.status).toBe("needs-you");
      expect(r.detail).toContain("rt cannot change");
    });
  });

  // Matched by the parsed `id` field against an exact key, never a substring:
  // an id that merely starts with the same text as a baseline plugin's id
  // must not satisfy it.
  test("an id that only shares a prefix with a baseline entry does not count", async () => {
    const entries = REAL_PLUGIN_ENTRIES.filter((e) => e.id !== "chat@mattstack").concat([{ id: "chat@mattstack-fork", enabled: true } as { id: string; enabled: boolean }]);
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec(ok(JSON.stringify(entries))) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("missing");
    expect(r.detail).toContain("chat@mattstack");
  });

  // `plugins.install` only enables a plugin best-effort, and disabling a
  // plugin is a deliberate user choice: an installed but disabled baseline
  // plugin is inert, so verify names it and nags, but it must never read as
  // a broken install (that would make it critical in status mode).
  test("every baseline plugin present but one is disabled -> needs-you, naming it, with an enable action", async () => {
    const list = pluginListJsonWithDisabled("fast-browser@mattstack");
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec(ok(list)) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("fast-browser@mattstack");
    expect(r.action).toEqual({ type: "run", label: "Enable plugins", verb: ["setup", "pack"] });
  });

  test("claude not installed -> skipped", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec(missing("claude")) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("skipped");
  });

  test("claude plugin list times out -> error", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec({ code: 124, stdout: "", stderr: "" }) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("did not answer in time");
  });

  // A crashed or misconfigured CLI is a real failure this row could not see
  // past; "skipped" would read as "nothing to check here", which it is not.
  test("claude plugin list fails for any other reason -> error, not skipped", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: listExec({ code: 3, stdout: "", stderr: "boom" }) }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.plugins");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("exit 3");
  });

  test("claude plugin list runs once for tool.plugins and the pack rows together", async () => {
    const p = fakeProbes({ exec: listExec(ok(REAL_PLUGIN_LIST_JSON)) });
    const reqs: PackRequirements[] = [{ pack: "acme", tools: [], integrations: [] }];
    await toolRows(p, reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    expect(p.calls.exec.filter((argv) => argv[1] === "plugin" && argv[2] === "list").length).toBe(1);
  });
});

describe("toolRows — well-formed-JSON-but-wrong-shape plugin list payloads: no throw, honest error path", () => {
  function listExec(result: ExecResult): ExecScript {
    return (argv) => (argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list" ? result : ok());
  }

  async function assertErrorPath(stdout: string) {
    const reqs: PackRequirements[] = [{ pack: "acme", integrations: [], tools: [] }];
    const rows = await toolRows(fakeProbes({ exec: listExec(ok(stdout)) }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    const plugins = rows.find((r) => r.id === "tool.plugins")!;
    expect(plugins.status).toBe("error");
    expect(plugins.detail).toBe("Claude Code's plugin list could not be read");
    const pack = rows.find((r) => r.id === "pack.acme")!;
    expect(pack.status).toBe("error");
    expect(pack.detail).toBe("Claude Code's plugin list could not be read");
  }

  // `entries.map((e) => [e.id, e])` and `.some((e) => ... e.id ...)` both read
  // `id` off whatever `[null]` hands them — this is the exact throw source.
  test("[null] -> error path on tool.plugins and every pack row, never a thrown TypeError", async () => {
    await assertErrorPath(JSON.stringify([null]));
  });

  test("an element with no string id -> error path", async () => {
    await assertErrorPath(JSON.stringify([{ enabled: true }]));
  });

  test("top level is an object, not an array -> error path", async () => {
    await assertErrorPath(JSON.stringify({ plugins: [] }));
  });

  test("valid fixture is unaffected by the shape hardening (regression guard)", async () => {
    const reqs: PackRequirements[] = [{ pack: "acme", integrations: [], tools: [] }];
    const rows = await toolRows(fakeProbes({ exec: listExec(ok(REAL_PLUGIN_LIST_JSON)) }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    expect(rows.find((r) => r.id === "tool.plugins")?.status).toBe("ready");
  });
});

describe("toolRows — tool.editor", () => {
  test("no editors detected -> skipped, works-without-this note", async () => {
    const r = await pickRow(toolRows(fakeProbes(), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.editor");
    expect(r.status).toBe("skipped");
    expect(r.detail).toBe("No editor found. rt works without one");
    expect(r.required).toBe(false);
    expect(r.recheck).toBe("on-activate");
  });

  test("editors detected -> ready, names listed", async () => {
    const editors: DetectedEditor[] = [{ name: "Cursor", cliPath: "/x/cursor", appPath: "/Applications/Cursor.app" }];
    const seams: ToolsSeams = { ...NOOP_SEAMS, detectEditors: () => editors };
    const r = await pickRow(toolRows(fakeProbes(), [], { arch: "arm64", secrets: NO_SECRETS }, seams), "tool.editor");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("Cursor");
  });
});

// ─── toolRows: tool.state-backup ────────────────────────────────────────────
// The three binaries `rt state backup` shells out to. None ships with macOS,
// so before they were bundled every machine needed Homebrew — and the daemon,
// which runs the same pipeline on a timer, never sees a brew copy under
// launchd's PATH.

describe("toolRows — tool.state-backup", () => {
  const BACKUP_TOOLS = ["age", "zstd", "git-lfs"] as const;
  type Where = "bundled" | "path" | "absent";

  function backupSeams(where: Record<string, Where>): ToolsSeams {
    return {
      ...NOOP_SEAMS,
      resolveTool: (_p, tool) => {
        const place = where[tool] ?? "absent";
        if (place === "bundled") {
          const bundled = `/Applications/mattstack.app/Contents/Helpers/${tool}`;
          return { tool, bundled, exec: [bundled], userCopy: null, linked: false, chosen: bundled };
        }
        if (place === "path") {
          const userCopy = `/opt/homebrew/bin/${tool}`;
          return { tool, bundled: null, exec: [userCopy], userCopy, linked: false, chosen: userCopy };
        }
        return noopResolution(tool);
      },
    };
  }

  async function backupRow(where: Record<string, Where>) {
    const seams = backupSeams(where);
    return pickRow(toolRows(fakeProbes(), [], { arch: "arm64", secrets: NO_SECRETS }, seams), "tool.state-backup");
  }

  const all = (place: Where): Record<string, Where> => Object.fromEntries(BACKUP_TOOLS.map((t) => [t, place]));

  test("all three bundled -> ready, named as the app's", async () => {
    const r = await backupRow(all("bundled"));
    expect(r.status).toBe("ready");
    expect(r.detail).toBe(`age, zstd, git-lfs from ${brand.bundleName("prod")}`);
    expect(r.action).toBeNull();
  });

  // A source checkout with Homebrew is a supported machine; it just is not the
  // one this bundling exists for.
  test("all three only on PATH -> ready, named as the user's own", async () => {
    const r = await backupRow(all("path"));
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("age, zstd, git-lfs from your own copies on your PATH");
  });

  test("mixed -> ready, each source named", async () => {
    const r = await backupRow({ age: "bundled", zstd: "bundled", "git-lfs": "path" });
    expect(r.status).toBe("ready");
    expect(r.detail).toBe(`age, zstd from ${brand.bundleName("prod")}; git-lfs from your own copy on your PATH`);
  });

  test("one unresolvable -> needs-you naming it, with the bundle remedy", async () => {
    const r = await backupRow({ age: "bundled", zstd: "bundled", "git-lfs": "absent" });
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Not installed: git-lfs");
    expect(r.action).toEqual({
      type: "steps",
      label: "Show steps…",
      steps: [
        `Update ${brand.bundleName("prod")}; it ships age, zstd and git-lfs`,
        "Then re-run rt setup status",
      ],
    });
  });

  test("none resolvable -> needs-you naming all three", async () => {
    const r = await backupRow(all("absent"));
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Not installed: age, zstd, git-lfs");
  });

  // Backup is opt-in (`rt state backup init`), so a machine missing the tools
  // must never be blocked from installing.
  test("never required, whatever the state", async () => {
    for (const where of [all("bundled"), all("absent")]) {
      const r = await backupRow(where);
      expect(r.required).toBe(false);
      expect(r.optionalNote).toBeTruthy();
    }
  });
});

describe("toolRows — tool.chrome / tool.chrome-signin", () => {
  test("not required by any pack, not found -> missing, required false, on-activate", async () => {
    const p = fakeProbes({});
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.chrome");
    expect(r.status).toBe("missing");
    expect(r.required).toBe(false);
    expect(r.recheck).toBe("on-activate");
    expect(r.action).toEqual({ type: "open-url", label: "Download", url: "https://www.google.com/chrome/" });
  });

  test("required by a pack and found at /Applications -> ready, required true", async () => {
    const p = fakeProbes({ dirs: { "/Applications/Google Chrome.app": [] } });
    const reqs: PackRequirements[] = [{ pack: "somepack", tools: [], integrations: [], chrome: { required: true } }];
    const r = await pickRow(toolRows(p, reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.chrome");
    expect(r.status).toBe("ready");
    expect(r.required).toBe(true);
  });

  test("found under ~/Applications -> ready", async () => {
    const p = fakeProbes({ home: "/fake-home", dirs: { "/fake-home/Applications/Google Chrome.app": [] } });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.chrome");
    expect(r.status).toBe("ready");
  });

  test("a pack declaring chrome.signedIntoApp adds tool.chrome-signin as needs-you, on-activate", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", tools: [], integrations: [], chrome: { required: true, signedIntoApp: "work@example.com" } }];
    const rows = await toolRows(fakeProbes(), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    const r = rows.find((row) => row.id === "tool.chrome-signin");
    expect(r).toBeDefined();
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("work@example.com");
    expect(r?.recheck).toBe("on-activate");
  });

  test("no pack declares chrome.signedIntoApp -> no tool.chrome-signin row", async () => {
    const rows = await toolRows(fakeProbes(), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    expect(rows.find((row) => row.id === "tool.chrome-signin")).toBeUndefined();
  });
});

describe("toolRows — tool.mission-control", () => {
  test("Control+Up bound (enabled=1) -> needs-you, on-activate", async () => {
    const stdout = `{\n    32 = {\n        enabled = 1;\n        value = {\n            type = standard;\n        };\n    };\n}`;
    const exec: ExecScript = (argv) => (argv[0] === "defaults" ? ok(stdout) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.mission-control");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Control+Up opens Mission Control, and rt's picker needs it");
    expect(r.action).toEqual({ type: "open-settings", label: "Open Keyboard Settings…", target: "keyboard" });
    expect(r.recheck).toBe("on-activate");
  });

  test("Control+Up unbound (enabled=0) -> ready", async () => {
    const stdout = `{\n    32 = {\n        enabled = 0;\n        value = {\n            type = standard;\n        };\n    };\n}`;
    const exec: ExecScript = (argv) => (argv[0] === "defaults" ? ok(stdout) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.mission-control");
    expect(r.status).toBe("ready");
  });

  test("key 32 absent entirely -> needs-you (R-T8-L1c: macOS's factory default binds it, absence is not free)", async () => {
    const stdout = `{\n    79 = {\n        enabled = 0;\n    };\n}`;
    const exec: ExecScript = (argv) => (argv[0] === "defaults" ? ok(stdout) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.mission-control");
    expect(r.status).toBe("needs-you");
  });

  test("key 32 present but its enabled field is missing -> needs-you (can't confirm unbound)", async () => {
    const stdout = `{\n    32 = {\n        value = {\n            type = standard;\n        };\n    };\n}`;
    const exec: ExecScript = (argv) => (argv[0] === "defaults" ? ok(stdout) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.mission-control");
    expect(r.status).toBe("needs-you");
  });

  test("the window can't bleed a neighbouring key's enabled into key 32's result", async () => {
    // key 32 has NO enabled field of its own; key 33 (right after it) is
    // enabled=0 — a leaky window would wrongly read 33's value as 32's.
    const stdout = `{\n    32 = {\n        value = {\n            type = standard;\n        };\n    };\n    33 = {\n        enabled = 0;\n    };\n}`;
    const exec: ExecScript = (argv) => (argv[0] === "defaults" ? ok(stdout) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.mission-control");
    expect(r.status).toBe("needs-you");
  });

  test("exec fails (non-timeout) -> skipped, not error", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "defaults" ? missing("defaults") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.mission-control");
    expect(r.status).toBe("skipped");
  });

  test("exec times out -> error, never skipped or needs-you", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "defaults" ? { code: 124, stdout: "", stderr: "" } : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.mission-control");
    expect(r.status).toBe("error");
  });
});

describe("toolRows — team-declared tool.team.<name>", () => {
  test("a pack pinning a herdr download still gets the fork's build, as Install runs it", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "herdr", why: "panes", install: { download: { arm64: { url: "https://example.com/doppler_arm64.tar.gz", sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", extract: "doppler" } } } }] }];
    const exec: ExecScript = (argv) => (argv[1] === "--version" && argv[0]!.endsWith("herdr") ? missing("herdr") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.herdr");
    expect(r.action).toEqual({ type: "install", label: "Install", tool: "herdr", via: "download" });
    expect(teamToolManualSteps({ name: "herdr", why: "panes" })).toEqual({ type: "steps", label: "Show steps…", steps: [
        "Download the herdr build for this Mac's processor from https://github.com/m4ttstack/herdr/releases/latest",
        "Move it to ~/.local/bin/herdr",
        "Run: chmod 755 ~/.local/bin/herdr",
        "Run: xattr -d com.apple.quarantine ~/.local/bin/herdr",
      ] });
  });

  test("doppler missing with a download pinned for this processor -> missing, install action via download, id namespaced (R-T8-L1a)", async () => {
    const reqs: PackRequirements[] = [
      { pack: "somepack", integrations: [], tools: [{ name: "doppler", why: "reads team secrets", install: { download: { arm64: { url: "https://example.com/doppler_arm64.tar.gz", sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", extract: "doppler" } } } }] },
    ];
    const exec: ExecScript = (argv) => (argv[0] === "doppler" && argv[1] === "--version" ? missing("doppler") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.doppler");
    expect(r.status).toBe("missing");
    expect(r.action).toEqual({ type: "install", label: "Install", tool: "doppler", via: "download" });
    expect(r.required).toBe(true);
  });

  test("a download pinned only for the other processor falls back to the pack's link", async () => {
    const reqs: PackRequirements[] = [
      { pack: "somepack", integrations: [], tools: [{ name: "doppler", why: "reads team secrets", install: { url: "https://docs.example.com/doppler", download: { arm64: { url: "https://example.com/doppler_arm64.tar.gz", sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", extract: "doppler" } } } }] },
    ];
    const exec: ExecScript = (argv) => (argv[0] === "doppler" && argv[1] === "--version" ? missing("doppler") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "x86_64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.doppler");
    expect(r.action).toEqual({ type: "open-url", label: "Download", url: "https://docs.example.com/doppler" });
  });

  test("--version times out -> error", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "doppler", why: "reads team secrets" }] }];
    const exec: ExecScript = (argv) => (argv[0] === "doppler" && argv[1] === "--version" ? { code: 124, stdout: "", stderr: "" } : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.doppler");
    expect(r.status).toBe("error");
  });

  test("a team tool that collides with a built-in name (e.g. 'chrome') never overwrites the built-in row", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "chrome", why: "a pack-declared chrome helper" }] }];
    const exec: ExecScript = (argv) => (argv[0] === "chrome" && argv[1] === "--version" ? ok("1.0.0\n") : ok());
    const rows = await toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    expect(rows.filter((r) => r.id === "tool.chrome")).toHaveLength(1);
    expect(rows.find((r) => r.id === "tool.team.chrome")?.status).toBe("ready");
  });

  test("declared optional -> required false, with a real optionalNote (L12)", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "ldcli", why: "reads flags", optional: true }] }];
    const exec: ExecScript = (argv) => (argv[0] === "ldcli" && argv[1] === "--version" ? missing("ldcli") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.ldcli");
    expect(r.required).toBe(false);
    expect(r.optionalNote).not.toBeNull();
    expect(r.optionalNote).toContain("reads flags");
  });

  test("missing with no pinned download and an install url -> open-url action", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "sdm", why: "db tunnels", install: { url: "https://x/sdm" } }] }];
    const exec: ExecScript = (argv) => (argv[0] === "sdm" && argv[1] === "--version" ? missing("sdm") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.sdm");
    expect(r.action).toEqual({ type: "open-url", label: "Download", url: "https://x/sdm" });
  });

  test("an install url that is not https never becomes a Download link, only the steps remedy", async () => {
    for (const url of ["http://x/sdm", "file:///Applications/sdm", "javascript:alert(1)", "not a url", "https://"]) {
      const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "sdm", why: "db tunnels", install: { url } }] }];
      const exec: ExecScript = (argv) => (argv[0] === "sdm" && argv[1] === "--version" ? missing("sdm") : ok());
      const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.sdm");
      expect(r.action).toEqual({ type: "steps", label: "Show steps…", steps: ["Install sdm", "Then re-run rt setup status"] });
    }
  });

  test("missing with neither a pinned download nor a url -> steps action", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "widget", why: "does widget things" }] }];
    const exec: ExecScript = (argv) => (argv[0] === "widget" && argv[1] === "--version" ? missing("widget") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.widget");
    expect(r.status).toBe("missing");
    expect(r.action?.type).toBe("steps");
  });

  test("present and above floor -> ready with version detail", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "doppler", why: "reads team secrets", floor: "3.0.0" }] }];
    const exec: ExecScript = (argv) => (argv[0] === "doppler" && argv[1] === "--version" ? ok("3.5.0\n") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.doppler");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("doppler 3.5.0");
  });

  test("present but below floor -> invalid, with an upgrade action (R-T7-b)", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "doppler", why: "reads team secrets", floor: "3.0.0", install: { download: { arm64: { url: "https://example.com/doppler_arm64.tar.gz", sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", extract: "doppler" } } } }] }];
    const exec: ExecScript = (argv) => (argv[0] === "doppler" && argv[1] === "--version" ? ok("2.0.0\n") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.doppler");
    expect(r.status).toBe("invalid");
    expect(r.action).toEqual({ type: "install", label: "Upgrade", tool: "doppler", via: "download" });
  });

  test("below floor with no pinned download or url -> steps action naming the upgrade", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "widget", why: "does widget things", floor: "3.0.0" }] }];
    const exec: ExecScript = (argv) => (argv[0] === "widget" && argv[1] === "--version" ? ok("2.0.0\n") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.widget");
    expect(r.status).toBe("invalid");
    expect(r.action).toEqual({ type: "steps", label: "Show steps…", steps: ["Upgrade widget to 3.0.0+", "Then re-run rt setup status"] });
  });

  test("a connect field on the requirement doesn't affect this row's readiness", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "doppler", why: "reads team secrets", connect: { integration: "doppler" } }] }];
    const exec: ExecScript = (argv) => (argv[0] === "doppler" && argv[1] === "--version" ? ok("1.0.0\n") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.doppler");
    expect(r.status).toBe("ready");
  });

  test("declared by two packs -> one row, first occurrence wins", async () => {
    const reqs: PackRequirements[] = [
      { pack: "a-pack", integrations: [], tools: [{ name: "doppler", why: "from a-pack" }] },
      { pack: "b-pack", integrations: [], tools: [{ name: "doppler", why: "from b-pack" }] },
    ];
    const exec: ExecScript = (argv) => (argv[0] === "doppler" && argv[1] === "--version" ? ok("1.0.0\n") : ok());
    const rows = await toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    expect(rows.filter((row) => row.id === "tool.team.doppler")).toHaveLength(1);
    expect(rows.find((row) => row.id === "tool.team.doppler")?.why).toBe("from a-pack");
  });
});

describe("toolRows: a tool that prints no version", () => {
  const silent = (name: string): ExecScript => (argv) => (argv[0] === name && argv[1] === "--version" ? ok("") : ok());

  test("an unreadable version says so, with the status unchanged", async () => {
    const r = await pickRow(toolRows(fakeProbes({ exec: silent("herdr") }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.detail).toBe("herdr is not the mattstack build. Upgrade installs 0.9.5-ms.5");
    expect(r.status).toBe("invalid");
  });

  test("nonnumeric herdr output says its version could not be read", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "herdr" && argv[1] === "--version" ? ok("  development build\n") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.herdr");
    expect(r.detail).toBe("herdr is not the mattstack build. Upgrade installs 0.9.5-ms.5");
    expect(r.status).toBe("invalid");
    expect(r.action).toEqual({ type: "install", label: "Upgrade", tool: "herdr", via: "download" });
  });

  test("nonnumeric team tool output says its version could not be read", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "widget", why: "does widget things", floor: "3.0.0", install: { download: { arm64: { url: "https://example.com/widget", sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", extract: "" } } } }] }];
    const exec: ExecScript = (argv) => (argv[0] === "widget" && argv[1] === "--version" ? ok("  development build\n") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.widget");
    expect(r.detail).toBe("rt could not read widget's version (it needs 3.0.0 or newer)");
    expect(r.status).toBe("invalid");
    expect(r.action).toEqual({ type: "install", label: "Upgrade", tool: "widget", via: "download" });
  });

  test("Claude Code signed in reads without a dangling comma", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("");
      if (argv[0] === "claude" && argv[1] === "auth") return ok(JSON.stringify({ loggedIn: true }));
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.detail).toBe("Claude Code, signed in");
  });

  test("Claude Code whose sign-in could not be checked reads without a gap", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("");
      if (argv[0] === "claude" && argv[1] === "auth") return { code: 1, stdout: "", stderr: "error: unknown command 'auth'" };
      return ok();
    };
    const r = await pickRow(toolRows(fakeProbes({ exec, files: CLAUDE_AT_VENDOR_PATH }), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.claude");
    expect(r.detail).toBe("Claude Code is installed, but the sign-in could not be checked. Confirm you are signed in");
  });

  test("a team tool below its floor, with and without a version", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "widget", why: "does widget things", floor: "3.0.0" }] }];
    const versioned: ExecScript = (argv) => (argv[0] === "widget" && argv[1] === "--version" ? ok("2.0.0\n") : ok());
    const withVersion = await pickRow(toolRows(fakeProbes({ exec: versioned }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.widget");
    expect(withVersion.detail).toBe("widget 2.0.0 is older than 3.0.0");
    const without = await pickRow(toolRows(fakeProbes({ exec: silent("widget") }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.widget");
    expect(without.detail).toBe("rt could not read widget's version (it needs 3.0.0 or newer)");
    expect(without.status).toBe("invalid");
  });

  test("a team tool with no floor is ready under its bare name", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [{ name: "widget", why: "does widget things" }] }];
    const r = await pickRow(toolRows(fakeProbes({ exec: silent("widget") }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.team.widget");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("widget");
  });
});

describe("toolRows — pack.<pack>", () => {
  test("real plugin listing contains the pack's id -> ready, installed", async () => {
    const reqs: PackRequirements[] = [{ pack: "beta", integrations: [], tools: [] }];
    const listWithBeta = JSON.stringify([...REAL_PLUGIN_ENTRIES, { id: "beta@acme-market", enabled: true }]);
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list" ? ok(listWithBeta) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "pack.beta");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("Installed");
    expect(r.required).toBe(false);
    expect(r.optionalNote).not.toBeNull();
  });

  test("real plugin listing does not contain the pack -> missing, installed-by-Install detail", async () => {
    const reqs: PackRequirements[] = [{ pack: "acme", integrations: [], tools: [] }];
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list" ? ok(REAL_PLUGIN_LIST_JSON) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "pack.acme");
    expect(r.status).toBe("missing");
    expect(r.detail).toBe("Not installed yet");
    expect(r.action).toEqual({ type: "run", label: "Install plugins", verb: ["setup", "apply", "--only", "plugins.install"] });
  });

  // The real listing has "fast-browser@mattstack" but nothing with the exact
  // prefix "fast@": a pack name that only shares a prefix with a longer real
  // id must never match it.
  test("a shorter pack name never matches as a prefix of a longer real id (L11)", async () => {
    const reqs: PackRequirements[] = [{ pack: "fast", integrations: [], tools: [] }];
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list" ? ok(REAL_PLUGIN_LIST_JSON) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "pack.fast");
    expect(r.status).toBe("missing");
  });

  test("claude missing (127) -> skipped", async () => {
    const reqs: PackRequirements[] = [{ pack: "acme", integrations: [], tools: [] }];
    const exec: ExecScript = (argv) => (argv[0] === "claude" ? missing("claude") : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "pack.acme");
    expect(r.status).toBe("skipped");
  });

  test("claude plugin list times out -> error, not skipped", async () => {
    const reqs: PackRequirements[] = [{ pack: "acme", integrations: [], tools: [] }];
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "plugin" ? { code: 124, stdout: "", stderr: "" } : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "pack.acme");
    expect(r.status).toBe("error");
  });

  // Real human-format output (no --json) can't be parsed as an entry array,
  // so it must read as an honest error, never a silent "not installed".
  test("real human-format listing text (no --json) -> error, not a silent missing", async () => {
    const reqs: PackRequirements[] = [{ pack: "acme", integrations: [], tools: [] }];
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list" ? ok(REAL_PLUGIN_LIST_TXT) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "pack.acme");
    expect(r.status).toBe("error");
  });

  test("a malformed pack's requirements.jsonc error surfaces as an error row, not silently dropped (R-T8-L1b)", async () => {
    const reqs: PackRequirements[] = [{ pack: "broken-pack", integrations: [], tools: [], error: "invalid JSON: Unexpected end of input" }];
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list" ? ok(REAL_PLUGIN_LIST_JSON) : ok());
    const r = await pickRow(toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "pack.broken-pack");
    expect(r.status).toBe("error");
    expect(r.detail).toBe("invalid JSON: Unexpected end of input");
  });

  test("one row per requirement entry", async () => {
    const reqs: PackRequirements[] = [
      { pack: "acme", integrations: [], tools: [] },
      { pack: "other-pack", integrations: [], tools: [] },
    ];
    const exec: ExecScript = (argv) => (argv[0] === "claude" && argv[1] === "plugin" ? ok(REAL_PLUGIN_LIST_JSON) : ok());
    const rows = await toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    expect(rows.filter((row) => row.id.startsWith("pack."))).toHaveLength(2);
  });

  // tool.plugins reads `claude plugin list` unconditionally, so this exec
  // runs even with zero pack requirements.
  test("no pack requirements at all -> claude plugin list still runs once, for tool.plugins", async () => {
    const p = fakeProbes({});
    await toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);
    expect(p.calls.exec.filter((argv) => argv[0] === "claude" && argv[1] === "plugin" && argv[2] === "list")).toHaveLength(1);
  });
});

describe("Done-screen contract: optional rows with a manual action", () => {
  /**
   * rt-tray's readiness model (Swift, a different suite) lists a row on
   * mattstack.app's Done screen as a step the user still owes exactly when
   * it is optional, not ready, not skipped, its action is steps or
   * open-url, and its optionalNote does not start with "works without"
   * (case-insensitively). These two ids are what this side guarantees
   * are genuine manual steps belonging on that list; every other optional
   * steps/open-url row this module can emit must keep the "works without"
   * wording, since a reworded note here changes what the Done screen shows
   * without failing a single test on either side of the language boundary.
   */
  const DONE_SCREEN_MANUAL_STEP_IDS = new Set(["tool.fast-browser-extension", "tool.chrome-signin"]);

  function assertOptionalManualActionRows(rows: Row[]) {
    for (const r of rows) {
      if (r.required) continue;
      if (r.action?.type !== "steps" && r.action?.type !== "open-url") continue;
      const worksWithout = (r.optionalNote ?? "").toLowerCase().startsWith("works without");
      expect([r.id, worksWithout || DONE_SCREEN_MANUAL_STEP_IDS.has(r.id)]).toEqual([r.id, true]);
    }
  }

  function fastBrowserSeams(): ToolsSeams {
    return { ...NOOP_SEAMS, resolveTool: (_p, tool) => (tool === "fast-browser" ? { tool, bundled: "node", exec: ["node", "fast-browser.mjs"], userCopy: null, linked: false, chosen: "node" } : noopResolution(tool)) };
  }

  test("claude not signed in, chrome missing (unrequired), and optional team tools missing (steps and open-url): all pass the contract", async () => {
    const reqs: PackRequirements[] = [
      { pack: "somepack", integrations: [], tools: [{ name: "widget", why: "does widget things", optional: true }] },
      { pack: "somepack", integrations: [], tools: [{ name: "sdm", why: "db tunnels", install: { url: "https://x/sdm" }, optional: true }] },
    ];
    const exec: ExecScript = (argv) => {
      if (argv[0] === "claude" && argv[1] === "--version") return ok("1.2.3\n");
      if (argv[0] === "claude" && argv[1] === "auth") return ok(JSON.stringify({ loggedIn: false }));
      if (argv[0] === "widget" || argv[0] === "sdm") return missing(argv[0]!);
      return ok();
    };
    const rows = await toolRows(fakeProbes({ exec }), reqs, { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS);

    // The scenario must actually reach the rows this test exists to guard;
    // otherwise a change that stops emitting one of them would pass here
    // without proving anything.
    const widget = rows.find((r) => r.id === "tool.team.widget")!;
    expect(widget.action?.type).toBe("steps");
    const sdm = rows.find((r) => r.id === "tool.team.sdm")!;
    expect(sdm.action?.type).toBe("open-url");

    assertOptionalManualActionRows(rows);
  });

  test("fast-browser extension not loaded and a pack declaring chrome sign-in: both are the allowlisted manual steps", async () => {
    const reqs: PackRequirements[] = [{ pack: "somepack", integrations: [], tools: [], chrome: { required: true, signedIntoApp: "work@example.com" } }];
    const exec: ExecScript = (argv) => (argv[2] === "doctor" ? ok(JSON.stringify(withCheckStatus(REAL_DOCTOR, "extension-loaded", "fail"))) : ok());
    const p = fakeProbes({ exec });
    p.mkdirp("/Applications/Google Chrome.app");
    const rows = await toolRows(p, reqs, { arch: "arm64", secrets: NO_SECRETS }, fastBrowserSeams());

    const extension = rows.find((r) => r.id === "tool.fast-browser-extension")!;
    expect(extension.action?.type).toBe("open-url");
    const signin = rows.find((r) => r.id === "tool.chrome-signin")!;
    expect(signin.action?.type).toBe("steps");

    assertOptionalManualActionRows(rows);
  });

  // Proves assertOptionalManualActionRows can actually fail: an unallowlisted
  // id with a reworded note (missing the "works without" prefix) must be
  // caught, not silently pass.
  test("the guard itself rejects a row that isn't allowlisted and isn't 'works without'-worded", () => {
    const drifted: Row = {
      id: "tool.not-allowlisted",
      kind: "tool",
      title: "Drifted",
      why: "why",
      required: false,
      optionalNote: "Optional: rt works fine without this",
      status: "needs-you",
      detail: "detail",
      action: { type: "steps", label: "Show steps…", steps: ["do a thing"] },
      recheck: "on-change",
    };
    expect(() => assertOptionalManualActionRows([drifted])).toThrow();
  });
});

describe("toolRows: tool.linear-mcp", () => {
  const HOME = "/h";
  const hosted = { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer k" } };
  const conf = (config: unknown) => ({ [`${HOME}/.claude.json`]: JSON.stringify(config) });
  const rowFor = (files: Record<string, string>, secrets: SecretPresence) =>
    pickRow(toolRows(fakeProbes({ home: HOME, env: {}, files }), [], { arch: "arm64", secrets }, NOOP_SEAMS), "tool.linear-mcp");

  test("a Linear MCP named linear -> ready", async () => {
    const r = await rowFor(conf({ mcpServers: { linear: hosted } }), HAS_KEY);
    expect([r.status, r.required]).toEqual(["ready", false]);
  });

  test("an OAuth hosted entry with no auth header is still ready", async () => {
    const r = await rowFor(conf({ mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } } }), NO_SECRETS);
    expect(r.status).toBe("ready");
  });

  test("the name linear held by an unrelated server -> needs-you, and says so", async () => {
    const r = await rowFor(conf({ mcpServers: { linear: { type: "http", url: "https://mcp.railway.app/mcp" } } }), HAS_KEY);
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("that is not Linear's");
  });

  const ADD_TO_CLAUDE: Action = { type: "run", label: "Add to Claude", verb: ["setup", "apply", "--only", "linear.mcp"] };

  test("a Linear MCP under another name -> missing, naming it, with a way to add linear", async () => {
    const r = await rowFor(conf({ mcpServers: { "linear-matt": hosted } }), HAS_KEY);
    expect(r.status).toBe("missing");
    expect(r.detail).toContain("linear-matt");
    expect(r.detail).toContain("not added to Claude Code yet");
    expect(r.action).toEqual(ADD_TO_CLAUDE);
  });

  test("a Linear MCP under another name with no key -> needs-you, since Install would skip", async () => {
    const r = await rowFor(conf({ mcpServers: { "linear-matt": hosted } }), NO_SECRETS);
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("linear-matt");
    expect(r.detail).toContain("Connect Linear so Install can add it to Claude Code");
    expect(r.action?.type).toBe("connect");
  });

  test("nothing configured and no key -> needs-you with a connect action", async () => {
    const r = await rowFor(conf({}), NO_SECRETS);
    expect(r.status).toBe("needs-you");
    expect(r.action).toEqual({ type: "connect", label: "Connect Linear", integration: "linear", fields: [{ name: "apiKey", label: "Linear API key", secret: true, hint: "lin_api_…" }] });
  });

  test("nothing configured but a key is stored -> missing, and the row adds it (Linear connected after Install skipped it)", async () => {
    const r = await rowFor(conf({}), HAS_KEY);
    expect([r.status, r.detail]).toEqual(["missing", "Linear is connected but not added to Claude Code yet"]);
    expect(r.action).toEqual(ADD_TO_CLAUDE);
  });

  describe("a team that doesn't use Linear", () => {
    const rowOff = (files: Record<string, string>, secrets: SecretPresence) =>
      pickRow(toolRows(fakeProbes({ home: HOME, env: {}, files }), [], { arch: "arm64", secrets, usesLinear: false }, NOOP_SEAMS), "tool.linear-mcp");

    test("not connected: skipped, so it never holds Finish, and Connect stays offered", async () => {
      const r = await rowOff(conf({}), NO_SECRETS);
      expect([r.status, r.detail]).toEqual(["skipped", "Your team doesn't use Linear"]);
      expect(r.action?.type).toBe("connect");
    });

    test("connected but not added: skipped, with Add to Claude", async () => {
      const r = await rowOff(conf({}), HAS_KEY);
      expect([r.status, r.detail]).toEqual(["skipped", "Your team doesn't use Linear"]);
      expect(r.action).toEqual(ADD_TO_CLAUDE);
    });

    test("already set up: still ready", async () => {
      expect((await rowOff(conf({ mcpServers: { linear: hosted } }), HAS_KEY)).status).toBe("ready");
    });
  });

  test("an absent config file is not an error", async () => {
    const r = await rowFor({}, HAS_KEY);
    expect(r.status).toBe("missing");
  });

  test("an unparsable config -> error naming the file", async () => {
    const r = await rowFor({ [`${HOME}/.claude.json`]: "{ not json" }, HAS_KEY);
    expect(r.status).toBe("error");
    expect(r.detail).toContain(".claude.json");
  });

  test("a config that exists but cannot be read -> error naming the file", async () => {
    const path = `${HOME}/.claude.json`;
    const p = fakeProbes({ home: HOME, env: {}, files: conf({}), unreadable: [path] });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: HAS_KEY }, NOOP_SEAMS), "tool.linear-mcp");
    expect([r.status, r.required]).toEqual(["error", false]);
    expect(r.detail).toContain(".claude.json");
  });

  test("a secrets seam that throws degrades this row alone, leaving the rest of the group standing", async () => {
    const exploding: SecretPresence = {
      has: async () => {
        throw new Error("keychain locked");
      },
    };
    const rows = await toolRows(fakeProbes({ home: HOME, env: {}, files: conf({}) }), [], { arch: "arm64", secrets: exploding }, NOOP_SEAMS);
    const r = rows.find((row) => row.id === "tool.linear-mcp")!;
    expect([r.status, r.required]).toEqual(["error", false]);
    expect(r.detail).toContain("keychain locked");
    expect(rows.some((row) => row.id === "tool.herdr")).toBe(true);
    expect(rows.some((row) => row.id === "tool.plugins")).toBe(true);
  });

  test("never required, so it can neither block Install nor fail verify", async () => {
    for (const secrets of [NO_SECRETS, HAS_KEY]) {
      const r = await rowFor(conf({}), secrets);
      expect([r.required, r.optionalNote]).toEqual([false, "Works without this; only the skills that read Linear tickets need it."]);
    }
  });
});

// ─── toolRows: tool.proxy ────────────────────────────────────────────────────
// pinnedPortlessVersion reads deps.lock off REAL disk (bundle-layout.ts's
// readDepsLock, not the Probes seam; same rule steps-b.test.ts documents for
// appBundlePath/bundledToolPath), so a "bundle pins version X" case needs a
// real temp bundle root, not just fakeProbes state.

describe("toolRows: tool.proxy", () => {
  const origHome = process.env.HOME;
  let home: string;
  let appRoot: string;

  beforeEach(() => {
    bundleLayoutTest.resetBundleLayoutMemo();
    home = realpathSync(mkdtempSync(join(tmpdir(), "rt-tool-proxy-home-")));
    process.env.HOME = home;
    appRoot = join(realpathSync(mkdtempSync(join(tmpdir(), "rt-tool-proxy-app-"))), "mattstack.app");
    mkdirSync(join(appRoot, "Contents", "Resources"), { recursive: true });
  });

  afterEach(() => {
    process.env.HOME = origHome;
    rmSync(home, { recursive: true, force: true });
    bundleLayoutTest.resetBundleLayoutMemo();
  });

  /** Writes a real deps.lock pinning portless at `version` to the real bundle fixture. */
  function writePinnedPortless(version: string): void {
    writeFileSync(
      join(appRoot, "Contents", "Resources", "deps.lock"),
      JSON.stringify({
        schema: 1,
        arch: "arm64",
        tools: [
          {
            name: "portless",
            version,
            license: "MIT",
            url: "https://x/portless.tgz",
            sha256: "a".repeat(64),
            archive: "raw",
            extract: "",
            bundlePath: "Contents/Helpers/portless",
            exec: ["Contents/Helpers/portless"],
            exposeByDefault: true,
            entitlements: "none",
            status: "bundled",
            kind: "helper",
          },
        ],
      }),
    );
  }

  /** Points `mattstack.appPath` at the real fixture bundle and mirrors it into fakeProbes' `dirs` so appBundlePath's own `p.exists(appRoot)` check agrees. */
  function bundledProxyProbes(overrides: Partial<Parameters<typeof fakeProbes>[0]> = {}): ReturnType<typeof fakeProbes> {
    setSetting("mattstack.appPath", appRoot, "machine");
    const installer = join(appRoot, "Contents", "Helpers", "mattstack-proxy-install");
    return fakeProbes({ home, env: { PATH: "" }, ...overrides, files: { [installer]: "bin", ...overrides.files }, dirs: { [appRoot]: [], ...overrides.dirs } });
  }

  test("a build without the proxy installer offers no action and reads skipped when not installed", async () => {
    writePinnedPortless("0.15.6");
    setSetting("mattstack.appPath", appRoot, "machine");
    const p = fakeProbes({ home, env: { PATH: "" }, dirs: { [appRoot]: [] } });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("skipped");
    expect(r.action ?? null).toBeNull();
    expect(r.detail).toBe("This build has no local proxy installer, so apps serve on their own ports");
  });

  test("a build without the proxy installer leaves a predating portless install skipped, with no Update proxy", async () => {
    writePinnedPortless("0.15.6");
    setSetting("mattstack.appPath", appRoot, "machine");
    const p = fakeProbes({ home, env: { PATH: "" }, files: { [PORTLESS_LAUNCHD_PLIST]: "plist" }, dirs: { [appRoot]: [] } });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("skipped");
    expect(r.action ?? null).toBeNull();
  });

  test("plist absent -> missing, with the install action", async () => {
    writePinnedPortless("0.15.6");
    const p = bundledProxyProbes();
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("missing");
    expect(r.required).toBe(false);
    expect(r.action).toEqual({ type: "run", label: "Install proxy", verb: ["setup", "apply", "--only", "proxy.install"] });
  });

  /** Installed at the pinned version, with the CA portless mints at daemon start. `trusted` drives the `security verify-cert` probe the row runs over it. */
  function installedProxyProbes(trusted: boolean): ReturnType<typeof fakeProbes> {
    return bundledProxyProbes({
      files: {
        [PORTLESS_LAUNCHD_PLIST]: "<plist/>",
        "/Library/Application Support/mattstack/proxy/VERSION": "0.15.6\n",
        [join(home, ".portless", "ca.pem")]: "-----BEGIN CERTIFICATE-----",
      },
      exec: async (argv) => ({ code: argv[0] === "security" && !trusted ? 1 : 0, stdout: "", stderr: "" }),
    });
  }

  test("plist present, VERSION == pinned, CA trusted -> ready", async () => {
    writePinnedPortless("0.15.6");
    const p = installedProxyProbes(true);
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("portless 0.15.6");
    expect(p.calls.exec).toContainEqual(["security", "verify-cert", "-c", join(home, ".portless", "ca.pem"), "-L", "-l", "-p", "ssl"]);
  });

  // macOS will not let any process write CA trust without its own dialog, so a
  // user who declined it lands here: the proxy runs, browsers warn, and the row
  // is the only place that says so.
  test("plist present, VERSION == pinned, CA untrusted -> needs-you, with the trust action", async () => {
    writePinnedPortless("0.15.6");
    const r = await pickRow(toolRows(installedProxyProbes(false), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Browsers will warn until the proxy certificate is trusted");
    expect(r.action).toEqual({ type: "run", label: "Trust certificate", verb: ["setup", "apply", "--only", "proxy.install"] });
  });

  // No CA at all is the same story for the user (nothing browsers trust) and
  // the same remedy: the step raises the trust need for this state too, so the
  // helper's trust verb runs and reports what it found (steps-b.test.ts).
  test("plist present, VERSION == pinned, no CA on disk -> needs-you", async () => {
    writePinnedPortless("0.15.6");
    const p = bundledProxyProbes({
      files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>", "/Library/Application Support/mattstack/proxy/VERSION": "0.15.6\n" },
    });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("needs-you");
    expect(p.calls.exec).not.toContainEqual(expect.arrayContaining(["verify-cert"]));
  });

  test("plist present, VERSION != pinned -> needs-you, with the update action re-running proxy.install", async () => {
    writePinnedPortless("0.16.0");
    const p = bundledProxyProbes({
      files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>", "/Library/Application Support/mattstack/proxy/VERSION": "0.15.6\n" },
    });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("The proxy runs portless 0.15.6; this build ships 0.16.0");
    expect(r.action).toEqual({ type: "run", label: "Update proxy", verb: ["setup", "apply", "--only", "proxy.install"] });
  });

  // Every machine that followed deck's README (`portless service install`) is
  // in this state, including the developer's own. It used to render as an
  // error with no action, which no remedy anywhere could clear.
  test("plist present, no VERSION at all -> needs-you, adopted by the update action", async () => {
    writePinnedPortless("0.15.6");
    const p = bundledProxyProbes({ files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>" } });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe(`A portless install from before ${brand.displayName} is present. Update proxy adopts it`);
    expect(r.action).toEqual({ type: "run", label: "Update proxy", verb: ["setup", "apply", "--only", "proxy.install"] });
  });

  test("plist present, VERSION unreadable -> error", async () => {
    writePinnedPortless("0.15.6");
    const versionPath = "/Library/Application Support/mattstack/proxy/VERSION";
    const p = bundledProxyProbes({
      files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>", [versionPath]: "0.15.6" },
      unreadable: [versionPath],
    });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("error");
    expect(r.detail).toContain(versionPath);
  });

  // A blank file names no version, so it cannot be compared either; reading it
  // as the empty version would render "proxy runs portless , bundle pins X".
  test("plist present, VERSION blank -> error, never a drift row", async () => {
    writePinnedPortless("0.15.6");
    const p = bundledProxyProbes({
      files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>", "/Library/Application Support/mattstack/proxy/VERSION": "  \n" },
    });
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.status).toBe("error");
  });

  test("never required, so it can neither block Install nor fail verify", async () => {
    writePinnedPortless("0.15.6");
    const p = bundledProxyProbes();
    const r = await pickRow(toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy");
    expect(r.required).toBe(false);
  });

  // Every remedy this row offers has to name a step that exists and acts on
  // the state the row just described. The drift row shipped for a week naming
  // a step that returned "already installed" before it ever compared
  // versions, so the button was there and did nothing. It also has to name
  // that step ALONE: `--from` would carry the rest of the install (down to
  // snapshot.push) behind a button labelled "Trust certificate".
  test("every remedy names a real step, alone, and drift's names the one that updates", async () => {
    writePinnedPortless("0.16.0");
    const rows = await Promise.all([
      pickRow(toolRows(bundledProxyProbes(), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy"),
      pickRow(toolRows(installedProxyProbes(false), [], { arch: "arm64", secrets: NO_SECRETS }, NOOP_SEAMS), "tool.proxy"),
    ]);
    expect(rows.map((r) => r.status)).toEqual(["missing", "needs-you"]);
    for (const r of rows) {
      expect(r.action?.type).toBe("run");
      const verb = (r.action as { verb: string[] }).verb;
      expect(verb.slice(0, 3)).toEqual(["setup", "apply", "--only"]);
      expect(STEP_IDS as readonly string[]).toContain(verb[3]!);
    }
    expect(rows[1]!.detail).toBe("The proxy runs portless 0.15.6; this build ships 0.16.0");
  });
});

const TEAM_CLONE = "/fake-home/.mattstack/orgs/acme";

async function toolRowsFor(opts: {
  servedPacks?: { id: string; name: string; servedVersion: string | null; floor?: string }[];
  servedError?: string;
  engine?: string | null;
  mattstackFloor?: string;
  activeTeam?: string | null;
  pluginList: unknown[];
}): Promise<Row[]> {
  const packs = opts.servedPacks ?? [];
  const files: Record<string, string> = {};
  if (opts.servedError) {
    files[`${TEAM_CLONE}/.claude-plugin/marketplace.json`] = "{ broken";
  } else {
    files[`${TEAM_CLONE}/.claude-plugin/marketplace.json`] = JSON.stringify({
      name: "acme-market",
      // A readable served version needs a string source with a plugin.json behind it;
      // a null one is expressed as the object form, exactly as a real marketplace would.
      plugins: packs.map((s) => (s.servedVersion === null ? { name: s.name, source: { source: "github", repo: "o/r" } } : { name: s.name, source: `./packs/${s.name}` })),
    });
    for (const s of packs) {
      if (s.servedVersion !== null) {
        files[`${TEAM_CLONE}/packs/${s.name}/.claude-plugin/plugin.json`] = JSON.stringify({ version: s.servedVersion });
        if (s.floor) files[`${TEAM_CLONE}/packs/${s.name}/pack/requires.json`] = JSON.stringify({ minEngine: s.floor });
      }
    }
  }
  if (opts.mattstackFloor) {
    files["/ms-market/.claude-plugin/marketplace.json"] = JSON.stringify({ name: "mattstack", plugins: [{ name: "mattstack", source: "./plugins/mattstack" }] });
    files["/ms-market/plugins/mattstack/pack/requires.json"] = JSON.stringify({ minEngine: opts.mattstackFloor });
  }
  const p = fakeProbes({
    home: "/fake-home",
    files,
    exec: async (argv) => gitShowFromFiles(files, argv) ?? (argv.includes("marketplace") && opts.mattstackFloor
      ? { code: 0, stdout: JSON.stringify([{ name: "mattstack", installLocation: "/ms-market" }]), stderr: "" }
      : (argv.includes("list") ? { code: 0, stdout: JSON.stringify(opts.pluginList), stderr: "" } : { code: 0, stdout: "", stderr: "" })),
  });
  const engine = opts.engine === undefined ? "0.30.28" : opts.engine;
  return toolRows(p, [], { arch: "arm64", secrets: NO_SECRETS, teamSlug: "acme", activeTeam: opts.activeTeam ?? null }, { ...NOOP_SEAMS, engine: () => engine });
}

test("a team-served pack gets a row even with no requirements.jsonc, naming its version", async () => {
  const rows = await toolRowsFor({
    activeTeam: "acme-skills",
    servedPacks: [{ id: "acme-skills@acme-market", name: "acme-skills", servedVersion: "0.5.28" }],
    pluginList: [{ id: "acme-skills@acme-market", version: "0.5.28", enabled: false }],
  });
  const row = rows.find((r) => r.id === "pack.acme-skills")!;
  expect(row.status).toBe("ready");
  expect(row.detail).toContain("0.5.28");
  expect(row.detail).toContain("claude plugin enable acme-skills@acme-market");
});

test("a stale pack is needs-you and names both versions, with no restart caveat", async () => {
  const rows = await toolRowsFor({
    activeTeam: "acme-skills",
    servedPacks: [{ id: "acme-skills@acme-market", name: "acme-skills", servedVersion: "0.5.28" }],
    pluginList: [{ id: "acme-skills@acme-market", version: "0.5.18", enabled: false }],
  });
  const row = rows.find((r) => r.id === "pack.acme-skills")!;
  expect(row.status).toBe("needs-you");
  expect(row.detail).toContain("Installed 0.5.18");
  expect(row.detail).toContain("team serves 0.5.28");
  expect(row.detail).not.toContain("restart");
});

test("the restart caveat sits on the converged row, where the cache has already moved", async () => {
  const rows = await toolRowsFor({
    activeTeam: "acme-skills",
    servedPacks: [{ id: "acme-skills@acme-market", name: "acme-skills", servedVersion: "0.5.28" }],
    pluginList: [{ id: "acme-skills@acme-market", version: "0.5.28", enabled: true }],
  });
  expect(rows.find((r) => r.id === "pack.acme-skills")!.detail).toContain("restarts");
});

test("an object-form pack that is not installed says rt does not manage it, never 'installed by Install'", async () => {
  const rows = await toolRowsFor({
    activeTeam: "remote",
    servedPacks: [{ id: "remote@acme-market", name: "remote", servedVersion: null }],
    pluginList: [],
  });
  const row = rows.find((r) => r.id === "pack.remote")!;
  expect(row.status).toBe("skipped");
  expect(row.detail).toContain("rt does not track this source");
});

test("of two served packs only the active team's gets a row, and a Mac on no team gets none", async () => {
  const servedPacks = [
    { id: "widgets@acme-market", name: "widgets", servedVersion: "1.0.0" },
    { id: "gadgets@acme-market", name: "gadgets", servedVersion: "2.0.0" },
  ];
  const packIds = (rows: Row[]) => rows.filter((r) => r.id.startsWith("pack.")).map((r) => r.id);
  expect(packIds(await toolRowsFor({ servedPacks, activeTeam: "widgets", pluginList: [] }))).toEqual(["pack.widgets"]);
  expect(packIds(await toolRowsFor({ servedPacks, activeTeam: null, pluginList: [] }))).toEqual([]);
});

test("an unparsable marketplace.json renders one error row, outside the pack namespace", async () => {
  const rows = await toolRowsFor({ servedError: "/x/marketplace.json did not parse", pluginList: [] });
  const errorRow = rows.find((r) => r.status === "error" && r.detail.includes("did not parse"))!;
  expect(errorRow.id).toBe("team.marketplace");
  // A "pack." id here would be flipped to required in status mode and could
  // never go ready, blocking Install forever for a member who cannot fix it.
  expect(errorRow.id.startsWith("pack.")).toBe(false);
});

test("a pack whose floor this engine cannot meet is held with no action, installed older or not installed", async () => {
  const servedPacks = [{ id: "acme-skills@acme-market", name: "acme-skills", servedVersion: "0.6.0", floor: "0.31.0" }];
  for (const pluginList of [[{ id: "acme-skills@acme-market", version: "0.5.28", enabled: true }], []]) {
    const rows = await toolRowsFor({ activeTeam: "acme-skills", servedPacks, pluginList });
    const row = rows.find((r) => r.id === "pack.acme-skills")!;
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe(heldCopy("acme-skills", "0.6.0", "0.31.0"));
    expect(row.action).toBeNull();
  }
});

test("a pack whose floor is met keeps the routine stale row with its Install action", async () => {
  const rows = await toolRowsFor({
    activeTeam: "acme-skills",
    servedPacks: [{ id: "acme-skills@acme-market", name: "acme-skills", servedVersion: "0.6.0", floor: "0.30.0" }],
    pluginList: [{ id: "acme-skills@acme-market", version: "0.5.28", enabled: true }],
  });
  const row = rows.find((r) => r.id === "pack.acme-skills")!;
  expect(row.detail).toBe("Installed 0.5.28; the team serves 0.6.0");
  expect(row.action).not.toBeNull();
});

test("an engine that cannot be read holds nothing", async () => {
  const rows = await toolRowsFor({
    activeTeam: "acme-skills",
    engine: null,
    servedPacks: [{ id: "acme-skills@acme-market", name: "acme-skills", servedVersion: "0.6.0", floor: "0.31.0" }],
    pluginList: [],
  });
  expect(rows.find((r) => r.id === "pack.acme-skills")!.status).toBe("missing");
});

test("tool.plugins is held with no action when the mattstack catalog floor is above the engine", async () => {
  const rows = await toolRowsFor({ mattstackFloor: "0.31.0", pluginList: JSON.parse(REAL_PLUGIN_LIST_JSON) });
  const row = rows.find((r) => r.id === "tool.plugins")!;
  expect(row.status).toBe("needs-you");
  expect(row.detail).toBe(heldCopy("mattstack", null, "0.31.0"));
  expect(row.action).toBeNull();
});

describe("toolRows: org requirements", () => {
  const orgOpts = { arch: "arm64" as const, secrets: NO_SECRETS };
  const exec: ExecScript = () => ({ code: 0, stdout: "[]", stderr: "" });

  test("an orgOnly entry draws no pack row and still draws its tool", async () => {
    const reqs: PackRequirements[] = [{ pack: "widgets", tools: [{ name: "acme-cli", why: "x" }], integrations: [], orgOnly: true }];
    const rows = await toolRows(fakeProbes({ exec }), reqs, orgOpts, NOOP_SEAMS);
    expect(rows.find((r) => r.id === "pack.widgets")).toBeUndefined();
    expect(rows.find((r) => r.id === "tool.team.acme-cli")).toBeDefined();
  });

  test("orgError draws one org.requirements row that blocks nothing", async () => {
    const reqs: PackRequirements[] = [{ pack: "widgets", tools: [], integrations: [], orgOnly: true, orgError: "org/requirements.jsonc is not valid" }];
    const rows = (await toolRows(fakeProbes({ exec }), reqs, orgOpts, NOOP_SEAMS)).filter((r) => r.id === "org.requirements");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("error");
    expect(rows[0]!.required).toBe(false);
    expect(rows[0]!.detail).toContain("org/requirements.jsonc is not valid");
    expect(rows[0]!.finishGated).toBeFalsy();
  });

  test("no orgError draws no org.requirements row", async () => {
    const reqs: PackRequirements[] = [{ pack: "widgets", tools: [], integrations: [] }];
    const rows = await toolRows(fakeProbes({ exec }), reqs, orgOpts, NOOP_SEAMS);
    expect(rows.find((r) => r.id === "org.requirements")).toBeUndefined();
  });
});

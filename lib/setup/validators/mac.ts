/**
 * mac-group validators — macOS floor, Apple command line tools, and PATH
 * precedence. perm.* rows (Full Disk Access, Login Items, Notifications)
 * live in permissions.ts instead: plan.ts concatenates both into the "mac"
 * group.
 */

import type { Action, Row } from "../contract.ts";
import { row } from "../contract.ts";
import { GIT_FLOOR, gitBelowFloor, parseGitVersion } from "../git-floor.ts";
import { readMacosVersion } from "../macos-version.ts";
import { memberPath } from "../member-path.ts";
import type { Probes } from "../probes.ts";
import { brand } from "../../../packages/brand/src/index.ts";

const CLT_INSTALL_ACTION: Action = { type: "install", label: "Install…", tool: "apple-clt", via: "apple-clt" };
const CLT_UPDATE_ACTION: Action = { ...CLT_INSTALL_ACTION, label: "Update…" };
/** Byte-for-byte the marker T24's installZshenvPrecedence step writes into ~/.zshenv. */
const PATH_PRECEDENCE_MARKER = "# mattstack — PATH precedence";
/** `--only` runs the one step and leaves the rest of setup intent untouched (lib/setup/apply.ts). Per-branch label: the row means "set this up" when nothing is set up and "hand it to rt" when precedence already holds. */
function pathLinkAction(label: string): Action {
  return { type: "run", label, verb: ["setup", "apply", "--only", "path.link"] };
}
const RC_FILE_DISPLAY = "~/.zshenv";
const RECHECK_ACTION: Action = { type: "run", label: "Re-check", verb: ["setup", "status"] };

async function macosVersionRow(p: Probes): Promise<Row> {
  const base = { id: "tool.macos", kind: "tool" as const, title: "macOS version", why: `rt and ${brand.bundleName("prod")} require macOS 14 or newer.`, required: true };
  const macos = await readMacosVersion(p);

  // A failed/unreachable sw_vers means "couldn't determine", not "determined
  // to be too old" — RULING (honesty): never report "invalid" for a probe
  // that couldn't run.
  if (!macos) {
    return row({ ...base, status: "error", detail: "Could not read your macOS version" });
  }
  const { version, major } = macos;
  if (major >= 14) return row({ ...base, status: "ready", detail: `macOS ${version}` });
  return row({ ...base, status: "invalid", detail: "rt needs macOS 14 or newer" });
}

async function cltRow(p: Probes): Promise<Row> {
  const base = { id: "tool.clt", kind: "tool" as const, title: "Git tools", why: "Provides git and the other command-line build tools rt depends on.", required: true };
  // xcode-select gates the git probe: on a CLT-less Mac, /usr/bin/git is
  // Apple's stub, and invoking it from a GUI process (the app runs this
  // validator at first launch) pops the system "install the developer
  // tools?" dialog. The stub must never run until CLT is actually selected.
  const xcodeSelect = await p.exec(["xcode-select", "-p"]);
  if (xcodeSelect.code !== 0) {
    return row({ ...base, status: "missing", detail: "Apple's Command Line Tools are not installed", action: CLT_INSTALL_ACTION });
  }
  const gitVersion = await p.exec(["git", "--version"]);
  if (gitVersion.code === 0 && gitBelowFloor(gitVersion.stdout)) {
    return row({
      ...base,
      status: "invalid",
      detail: `Git ${parseGitVersion(gitVersion.stdout)} is too old; rt needs ${GIT_FLOOR} or newer`,
      action: CLT_UPDATE_ACTION,
    });
  }
  if (gitVersion.code === 0) {
    return row({ ...base, status: "ready", detail: gitVersion.stdout.trim() || "Git is installed" });
  }
  return row({ ...base, status: "missing", detail: "Apple's Command Line Tools are not installed", action: CLT_INSTALL_ACTION });
}

async function archRow(p: Probes): Promise<Row> {
  const base = {
    id: "tool.arch",
    kind: "tool" as const,
    title: "Processor",
    why: `${brand.displayName} runs on Apple silicon and Intel Macs.`,
    required: true,
  };
  const res = await p.exec(["uname", "-m"]);
  const arch = res.stdout.trim();

  // Same honesty ruling as macosVersionRow: a probe that couldn't run reports
  // "error", not "invalid": only a definite unsupported result is invalid.
  if (res.code !== 0 || !arch) {
    return row({ ...base, status: "error", detail: "Could not read your processor type" });
  }
  if (arch === "arm64") return row({ ...base, status: "ready", detail: "Apple silicon (arm64)" });
  if (arch === "x86_64") return row({ ...base, status: "ready", detail: "Intel (x86_64)" });
  return row({ ...base, status: "invalid", detail: `This Mac is ${arch}; rt needs Apple silicon or Intel` });
}

async function pathRow(p: Probes): Promise<Row> {
  const base = { id: "tool.path", kind: "info" as const, title: "PATH precedence", why: "Makes sure your shell finds rt's shims and team intercepts before any conflicting binary.", required: false };
  const localBin = `${p.home}/.local/bin`;
  const rc = p.readFile(`${p.home}/.zshenv`) ?? "";
  const hasMarker = rc.includes(PATH_PRECEDENCE_MARKER);
  const entries = await memberPath(p);
  if (!entries) {
    if (hasMarker) return row({ ...base, status: "error", detail: "Could not read your shell's PATH to check its order", action: RECHECK_ACTION });
    return row({ ...base, status: "missing", detail: `Install adds ~/.local/bin to your PATH in ${RC_FILE_DISPLAY}`, action: pathLinkAction("Set up PATH") });
  }
  const firstExisting = entries.find((entry) => p.exists(entry));

  if (firstExisting === localBin && hasMarker) {
    return row({ ...base, status: "ready", detail: `~/.local/bin is first on your PATH, set in ${RC_FILE_DISPLAY}` });
  }
  if (hasMarker && !entries.includes(localBin)) {
    return row({ ...base, status: "needs-you", detail: `~/.local/bin is not on your shell's PATH, so team intercepts will not fire. Check ${RC_FILE_DISPLAY}` });
  }
  if (hasMarker) {
    return row({ ...base, status: "needs-you", detail: `~/.local/bin is on your PATH but not first, so team intercepts may not fire. Check ${RC_FILE_DISPLAY}` });
  }
  // Precedence holds without rt's marker. The detail names no owner (an
  // unmarked block is unattributable) and predicts no failure; it also claims
  // only that rt's own entry is absent, never that some other block exists in
  // this file — the probe never establishes where the precedence came from.
  if (firstExisting === localBin) {
    return row({ ...base, status: "needs-you", detail: `~/.local/bin is first on your PATH, but not through rt's own entry in ${RC_FILE_DISPLAY}`, action: pathLinkAction("Add rt's PATH entry") });
  }
  return row({ ...base, status: "missing", detail: `Install adds ~/.local/bin to your PATH in ${RC_FILE_DISPLAY}`, action: pathLinkAction("Set up PATH") });
}

export async function macRows(p: Probes): Promise<Row[]> {
  return Promise.all([macosVersionRow(p), cltRow(p), archRow(p), pathRow(p)]);
}

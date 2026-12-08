/**
 * `home.init` / `home.restore` — the two steps that get the home repo
 * (~/.mattstack/user, A1: user/ IS the repo) and its age key onto this
 * machine. `home.restore` never runs the real restore itself: `rt home
 * restore` cloned the repo and imported the key before it recorded the
 * restore intent, so this only confirms the clone and the key landed.
 */

import { join } from "path";
import { readAgeKey } from "../../home/age-key.ts";
import { originNames } from "../../home/home-repo.ts";
import { INIT_OUTPUT_CAPTION, INIT_STEP_FAILED } from "../../home/init-exec.ts";
import { UserActionableError } from "../../errors.ts";
import type { ApplyContext } from "../apply.ts";
import { homeGitDir } from "../home-paths.ts";
import { homeBackupOrigin, markHomeRemoteApplied, pendingHomeRemote, setHomeRemote, stageHomeRemote } from "../home-remote.ts";
import type { StepDef, StepOutcome } from "../apply.ts";
import { toFailedOutcome } from "./step-utils.ts";
import { brand } from "../../../packages/brand/src/index.ts";

/** `rt home init` itself, self-invoked as a subprocess, does a lot (clone, then its own materialize phase) — generous but bounded so a stalled clone/network call surfaces as a real failure instead of hanging the whole Install button. */
const HOME_INIT_TIMEOUT_MS = 180_000;

export { homeGitDir };

type KeyStatus = { status: "present" } | { status: "absent" } | { status: "unreachable"; message: string };

/**
 * `readAgeKey` throws (rather than reporting "absent") specifically so a
 * caller can never mint/act on a false negative when the keychain is merely
 * locked or unreachable — collapsing that back into "no key" is the one
 * thing its own doc warns against, so this keeps the three outcomes
 * distinct instead of swallowing the throw.
 */
async function checkLocalKey(ctx: ApplyContext): Promise<KeyStatus> {
  try {
    const result = await readAgeKey(ctx.secrets.ageKeySeam);
    return { status: "key" in result ? "present" : "absent" };
  } catch (err) {
    return { status: "unreachable", message: err instanceof Error ? err.message : String(err) };
  }
}

const ERROR_WORDS = /\b(error|Error|EACCES|ENOENT|denied|failed|fatal)\b/;
const INIT_FAILURE_TITLES = new Set<string>(Object.values(INIT_STEP_FAILED));

/** Off a terminal a status is a plain `[failed] ` style tag, which the app's one-line detail has no use for. */
function untagged(line: string): string {
  return line.replace(/^\[[a-z ]+\] /, "");
}

/**
 * The most informative line of a subprocess's stderr, for a step whose only
 * report to the app is one `detail` string.
 *
 * Taking line 0 is wrong when the child CRASHES rather than failing cleanly:
 * bun prints the offending source line and a stack first, so the "error" the
 * app showed was a numbered source frame from the compiled binary's own
 * logging call, with the actual exception discarded. Prefer a line that names an
 * error, fall back to the first non-frame line, and only then to line 0.
 * rt home init's own failures lead with a title from INIT_STEP_FAILED, and the
 * cause sits under it.
 */
export function failureDetail(stderr: string): string {
  const lines = stderr
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return "";

  // `79828 |  code`, `      ^`, `    at fn (file:1:2)`: bun's crash frames.
  const isFrame = (l: string) => /^\d+\s*\|/.test(l) || /^\^+$/.test(l) || /^at\s/.test(l);

  // out.fail tags the title `[failed] ` and it may follow other stderr lines
  // when anything reached stderr earlier in the same run.
  const titleAt = lines.findIndex((l) => INIT_FAILURE_TITLES.has(untagged(l)));
  if (titleAt !== -1) {
    const title = untagged(lines[titleAt]!);
    const said = lines.slice(titleAt + 1).filter((l) => l !== `${INIT_OUTPUT_CAPTION}:` && !isFrame(l));
    const cause = said.find((l) => ERROR_WORDS.test(l)) ?? said[0];
    return cause === undefined ? title : `${title}: ${cause}`;
  }

  // rt's own why, next, fix and note lines are guidance under a title, never the error.
  const isCallout = (l: string) => /^(why|next|fix|note):/.test(l);
  const named = lines.find((l) => ERROR_WORDS.test(l) && !isFrame(l) && !isCallout(l));
  const chosen = named ?? lines.find((l) => !isFrame(l)) ?? lines[0]!;
  if (chosen.endsWith(":")) {
    const next = lines[lines.indexOf(chosen) + 1];
    if (next !== undefined && !isFrame(next)) return `${chosen} ${next}`;
  }
  return untagged(chosen);
}

/** `rt home init`'s last stdout line is its ending (`[ok] This Mac is set up  <home>` off a terminal); the app shows it without the tag, title and hint joined by a colon. */
export function homeInitDoneDetail(stdout: string): string {
  const last = stdout.trim().split("\n").pop() ?? "";
  return untagged(last).replace(/ {2,}/, ": ");
}

async function homeInitRun(ctx: ApplyContext): Promise<StepOutcome> {
  const created = await createHomeRepo(ctx);
  if (created.state !== "done") return created;
  return pushToStagedRemote(ctx, created);
}

/** The staged choice stays on a failure, so the next run tries the push again. */
async function pushToStagedRemote(ctx: ApplyContext, created: StepOutcome & { state: "done" }): Promise<StepOutcome> {
  let staged = pendingHomeRemote(ctx.p);
  if (staged === null) return created;
  // A create staged before the home repo had an origin pushes to that origin instead, and is recorded only once the push lands.
  if (staged.url === undefined) {
    const origin = await homeBackupOrigin(ctx.p);
    if (origin !== null) staged = { url: origin };
  }
  try {
    // A created repo is restaged by its url first, so a Retry after a failed push never creates a second one.
    const result = await setHomeRemote(ctx.p, staged, { onCreated: (url) => stageHomeRemote(ctx.p, { url }) });
    markHomeRemoteApplied(ctx.p, result);
    return created;
  } catch (err) {
    if (!(err instanceof UserActionableError)) throw err;
    return { state: "partial", detail: err.message, remedy: "Check the remote, then Retry" };
  }
}

async function createHomeRepo(ctx: ApplyContext): Promise<StepOutcome> {
  const { p } = ctx;
  const alreadyCloned = p.exists(homeGitDir(p.home));
  const keyStatus = await checkLocalKey(ctx);

  if (alreadyCloned && keyStatus.status === "present") {
    return { state: "done", detail: "Already set up" };
  }

  // A locked/unreachable keychain must fail loudly here rather than fall
  // through to a full `rt home init` re-run, which would hit the exact same
  // keychain call (and, on an already-cloned repo, redo materialize for no
  // reason) — see checkLocalKey's doc.
  if (keyStatus.status === "unreachable") {
    return { state: "failed", detail: `Could not check your local age key: ${keyStatus.message}`, remedy: "Unlock your keychain, then Retry" };
  }

  const result = await p.runRt(["home", "init"], { timeoutMs: HOME_INIT_TIMEOUT_MS });
  if (result.code === 0) {
    return { state: "done", detail: homeInitDoneDetail(result.stdout) };
  }

  return { state: "failed", detail: failureDetail(result.stderr), remedy: homeInitRemedy(result.stderr) };
}

/**
 * Bun's message for an argv[0] it cannot resolve. The tool name is the only
 * actionable part, and a raw `$PATH` error is not something a user of a signed
 * .app can act on — they did not choose the PATH and should not have to.
 */
const MISSING_EXECUTABLE_STDERR = /Executable not found in \$PATH: "([^"]+)"/;

/**
 * Names the missing tool rather than echoing the PATH error.
 *
 * Reachable on an installed machine only if the bundle is damaged: age-keygen
 * and sops ship inside mattstack.app and resolve from there before PATH. It
 * stays because running rt from source is a supported path, and because a
 * remedy that names the tool is useful in either case.
 */
function missingToolRemedy(stderr: string): string | null {
  const tool = MISSING_EXECUTABLE_STDERR.exec(stderr)?.[1];
  if (tool === undefined) return null;
  return `${tool} is missing. Reinstall ${brand.bundleName("prod")}, then Retry`;
}

/** Stderr that names a remote/auth failure on its own terms, with no ambiguity about which end of the wire failed. */
const REMOTE_AUTH_STDERR = /authenticat|could not read username|access denied|repository not found|403 forbidden|invalid username or (?:password|token)|gh auth login|permission denied \(publickey/i;
/** ssh writes "Permission denied (publickey)", but so does a plain local `fatal: cannot mkdir user: Permission denied` — on its own this says nothing about a remote. */
const AMBIGUOUS_PERMISSION_STDERR = /permission denied/i;
/** homeInitRemedy's fallback, for a failure whose cause is the detail shown above it. */
export const CHECK_ABOVE_REMEDY = "Check the error above, then Retry";
/** homeInitRemedy's answer to a clone the remote refused. */
export const REMOTE_AUTH_REMEDY = "Run gh auth login, then Retry";
/** `rt home init` leads a failed clone with this title; only the clone step ever contacts a host. */
const CLONE_FAILED_TITLE = INIT_STEP_FAILED.cloneUserRepo;

/**
 * `rt home init` reaches a remote only when a url was resolved; the local-only
 * path (`git init`/`add`/`commit`) contacts no host at all, so `gh auth login`
 * is reserved for stderr that actually names an auth/clone failure. A bare
 * "permission denied" qualifies only alongside the clone step — otherwise a
 * local filesystem permission error, the very class the local-only path
 * introduced, would be sent to `gh auth login`.
 */
export function homeInitRemedy(stderr: string): string {
  // Checked first: a missing binary is a more specific fact than anything the
  // auth heuristics below infer, and its stderr can otherwise match them.
  const missing = missingToolRemedy(stderr);
  if (missing !== null) return missing;

  const remoteShaped =
    REMOTE_AUTH_STDERR.test(stderr) ||
    (AMBIGUOUS_PERMISSION_STDERR.test(stderr) && stderr.split("\n").some((l) => untagged(l.trim()) === CLONE_FAILED_TITLE));
  return remoteShaped ? REMOTE_AUTH_REMEDY : CHECK_ABOVE_REMEDY;
}

async function homeRestoreRun(ctx: ApplyContext): Promise<StepOutcome> {
  const { p } = ctx;
  const homeRepo = ctx.intent?.restore?.homeRepo;
  const cloned = p.exists(homeGitDir(p.home));
  const gitConfig = cloned ? p.readFile(join(homeGitDir(p.home), "config")) : null;
  const originMatches = homeRepo !== undefined && originNames(gitConfig, homeRepo);
  const keyStatus = await checkLocalKey(ctx);

  if (cloned && originMatches && keyStatus.status === "present") {
    return { state: "done", detail: "Restored" };
  }

  if (keyStatus.status === "unreachable") {
    // The clone/origin may be perfectly fine here — an unlock, not a fresh
    // restore, is the actual fix, and pointing at `rt home restore` would be
    // actively wrong (it would ask for the recovery key again, when the real
    // problem is this machine can't read the one it already has).
    return {
      state: "failed",
      detail: `Could not check your local age key: ${keyStatus.message}`,
      remedy: "Unlock your keychain, then Retry",
    };
  }

  return {
    state: "failed",
    detail: `Could not confirm the home repo or its age key at ${join(p.home, ".mattstack", "user")}`,
    remedy: `Bring your settings over with your recovery key, then Retry: rt home restore ${homeRepo ?? "<owner>/<repo>"}`,
  };
}

/** The same pair homeInitRun reports as already initialized. */
async function homeRepoReady(ctx: ApplyContext): Promise<boolean> {
  return ctx.p.exists(homeGitDir(ctx.p.home)) && (await checkLocalKey(ctx)).status === "present";
}

async function homeInitSatisfied(ctx: ApplyContext): Promise<boolean> {
  return (await homeRepoReady(ctx)) && pendingHomeRemote(ctx.p) === null;
}

async function homeInitRunSafe(ctx: ApplyContext): Promise<StepOutcome> {
  try {
    return await homeInitRun(ctx);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

async function homeRestoreRunSafe(ctx: ApplyContext): Promise<StepOutcome> {
  try {
    return await homeRestoreRun(ctx);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

export const homeInitStep: StepDef = {
  id: "home.init",
  title: "Create your settings home repo",
  kind: "rt",
  applies: (ctx) => ctx.intent?.mode !== "restore",
  satisfied: homeInitSatisfied,
  run: homeInitRunSafe,
};

export const homeRestoreStep: StepDef = {
  id: "home.restore",
  feedsIntercepts: true,
  title: "Restore your settings home repo",
  kind: "rt",
  applies: (ctx) => ctx.intent?.mode === "restore",
  satisfied: homeRepoReady,
  run: homeRestoreRunSafe,
};

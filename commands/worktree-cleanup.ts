/**
 * rt worktree cleanup: the Worktrees panel's actions from a terminal. Each verb
 * is one daemon call the panel also makes, and the guards are the daemon's,
 * except that dropping an only copy checks for uncommitted files here first.
 * None is agentSafe or an MCP tool, because those run without a permission
 * prompt and these discard work.
 */

import {
  copyForCode,
  daemonUnavailable,
  disposeReason,
  failText,
  queryDaemon,
  refusalBlocks,
  resolveRepo,
  takeBoolFlag,
  takeFlag,
  type CodeCopy,
} from "./worktree.ts";
import { shellQuote } from "../lib/herdr-launch.ts";
import { repoLabelFull } from "../lib/repo-label.ts";
import * as out from "../lib/ui/out.ts";
import type { Block } from "../lib/ui/protocol.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { runningRunDetail } from "../lib/worktree/running-run.ts";
import type {
  Commands,
  TriageFingerprint,
  WorktreeTriageDiffFile,
  WorktreeTriageDisposeData,
} from "../packages/rt-client/src/commands.ts";

type CleanupVerb = "diff" | "dispose" | "keep" | "push" | "remove";

type CleanupCommand =
  | "worktree:triage-diff" | "worktree:triage-dispose" | "worktree:keep"
  | "worktree:push-branch" | "worktree:triage-remove";

const CLEANUP_TIMEOUT_MS = 120_000;
/** A commit and a push, five minutes each in the daemon. Parity: TriageTimeouts in rt-tray/Sources-core/Worktree/Triage.swift. */
const PUSH_TIMEOUT_MS = 660_000;

interface CleanupArgs {
  tree: string;
  repoArg: string;
  /** Set for every verb in NEEDS_FINGERPRINT. */
  fingerprint?: TriageFingerprint;
  discardFiles: boolean;
  dropOnlyCopy: boolean;
  commitFiles: boolean;
  message?: string;
  json: boolean;
}

type UsageError =
  | "tree-required" | "repo-required" | "fingerprint-required" | "fingerprint-invalid"
  | "message-required" | "message-needs-commit-files" | "unknown-argument";

const NEEDS_FINGERPRINT: ReadonlySet<CleanupVerb> = new Set(["dispose", "keep", "push"]);

function parseFingerprint(text: string): TriageFingerprint | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { headSha, dirtHash, mrState } = value as Record<string, unknown>;
  if (typeof headSha !== "string" || typeof dirtHash !== "string") return null;
  if (mrState !== null && typeof mrState !== "string") return null;
  return value as TriageFingerprint;
}

/**
 * Strict on purpose, unlike the other worktree verbs: an argument this verb
 * does not know is refused rather than skipped, because `--discard-files false`
 * or `--message=x` read loosely would drop or push more than the caller agreed to.
 */
export function parseCleanupArgs(
  verb: CleanupVerb,
  args: string[],
): ({ ok: true } & CleanupArgs) | { ok: false; error: UsageError; json: boolean } {
  let rest = args;
  const bool = (flag: string, accepted: boolean): boolean => {
    if (!accepted) return false;
    const taken = takeBoolFlag(rest, flag);
    rest = taken.rest;
    return taken.present;
  };
  const value = (flag: string, accepted: boolean): string | undefined => {
    if (!accepted) return undefined;
    const taken = takeFlag(rest, flag);
    rest = taken.rest;
    return taken.value;
  };
  const json = bool("--json", true);
  const discardFiles = bool("--discard-files", verb === "dispose");
  const dropOnlyCopy = bool("--drop-only-copy", verb === "dispose");
  const commitFiles = bool("--commit-files", verb === "push");
  const repoArg = value("--repo", true);
  const fingerprintText = value("--fingerprint", NEEDS_FINGERPRINT.has(verb));
  const message = value("--message", verb === "push");
  const tree = rest.find((a) => !a.startsWith("-"));

  const bad = (error: UsageError) => ({ ok: false as const, error, json });
  if (!tree) return bad("tree-required");
  if (!repoArg) return bad("repo-required");
  let fingerprint: TriageFingerprint | null = null;
  if (NEEDS_FINGERPRINT.has(verb)) {
    if (!fingerprintText) return bad("fingerprint-required");
    fingerprint = parseFingerprint(fingerprintText);
    if (!fingerprint) return bad("fingerprint-invalid");
  }
  if (verb === "push" && args.includes("--message")) {
    if (!message?.trim()) return bad("message-required");
    if (!commitFiles) return bad("message-needs-commit-files");
  }
  if (rest.length !== 1) return bad("unknown-argument");
  return {
    ok: true,
    tree,
    repoArg,
    ...(fingerprint ? { fingerprint } : {}),
    discardFiles,
    dropOnlyCopy,
    commitFiles,
    ...(message ? { message } : {}),
    json,
  };
}

function usageCopy(verb: CleanupVerb, error: UsageError): out.FailureInput {
  const usage = `rt worktree cleanup ${verb} <tree> --repo <repo>${NEEDS_FINGERPRINT.has(verb) ? " --fingerprint <json>" : ""}`;
  switch (error) {
    case "tree-required": return usageFailure("Which worktree?", usage);
    case "repo-required": return usageFailure("Which repo?", usage, "Two repos can have a worktree of the same name, so name the one you mean.");
    case "fingerprint-required":
      return usageFailure("Which reading of the worktree is this about?", usage, "Each one on the cleanup list has a fingerprint, so rt can tell if it changed since you looked.");
    case "fingerprint-invalid":
      return usageFailure("That is not a fingerprint rt can read", usage, "Use the one from the cleanup list, exactly as rt printed it.");
    case "message-required": return usageFailure("What should the commit say?", `${usage} --commit-files --message <text>`);
    case "message-needs-commit-files":
      return usageFailure("There is nothing for that message to go on", `${usage} --commit-files --message <text>`, "A message is only used when the uncommitted files are committed too.");
    case "unknown-argument": return usageFailure("rt does not understand part of that", `rt worktree cleanup ${verb} --help`, "Nothing was done, in case it meant something else.");
  }
}

/** The codes lib/worktree/dispose.ts and the tree lock refuse with; disposeReason has their words. */
const LEFT_ALONE: ReadonlySet<string> = new Set([
  "dirty", "unpushed", "staged-unsaved", "running-run", "runs-unreadable", "attended", "no-trash", "remove-failed", "busy",
]);

function copyForRefusal(tree: string, error: string): CodeCopy & { gitSaid?: string } {
  const at = error.indexOf(":");
  const code = at === -1 ? error : error.slice(0, at);
  const detail = at === -1 ? undefined : error.slice(at + 1);

  switch (code) {
    case "changed": return { refused: true, title: `${tree} changed since you looked at it`, next: out.cmd("rt worktree triage") };
    case "review-first": return { refused: true, title: `${tree} has uncommitted files you have not agreed to drop` };
    case "only-copy": return { refused: true, title: `${tree} holds the only copy of its commits` };
    case "in-use": return { refused: true, title: `Something is still running in ${tree}` };
    case "cwds-unreadable": return { refused: true, title: `rt could not check whether ${tree} is in use` };
    case "detached": return { refused: true, title: `${tree} is not on a branch, so there is nothing to push` };
    case "mount-unavailable": return { refused: true, title: `The disk ${tree} lives on is not available` };
    case "not-disposable": case "not-keepable": case "not-pushable": case "not-broken": case "discard-not-allowed":
      return { refused: true, title: `rt does not offer that for ${tree}` };
    case "push-failed": return { title: "The branch could not be pushed", gitSaid: detail };
    case "commit-failed": return { title: "The files could not be committed", gitSaid: detail };
    case "diff-failed": return { title: `rt could not read what changed in ${tree}` };
    case "tree-unknown": return { title: "rt has no worktree by that name", next: out.cmd("rt worktree triage") };
  }
  if (LEFT_ALONE.has(code)) {
    // A forced dispose names the run as "<id> at <stage>"; disposeTree writes the longer sentence.
    const run = code === "running-run" && detail ? /^(\S+) at (\S+)$/.exec(detail) : null;
    const why = disposeReason(code, run ? runningRunDetail(run[1]!, run[2]!) : detail);
    const title = `rt left ${tree} alone`;
    const next = why.next ? { next: why.next } : {};
    return why.failed ? { title, why: why.words, ...next } : { refused: true, title, hint: why.words, ...next };
  }
  return copyForCode(error);
}

function failRefusal(parsed: CleanupArgs, error: string): never {
  const { refused, gitSaid, ...copy } = copyForRefusal(parsed.tree, error);
  if (parsed.json) out.json({ error });
  else {
    const lines = gitSaid?.trim() ? gitSaid.trim().split("\n") : [];
    if (refused) out.note(...refusalBlocks(copy));
    else out.fail(copy, ...(lines.length > 0 ? [out.verbatim(lines, "what git said")] : []));
  }
  process.exit(refused ? 1 : 2);
}

/**
 * The daemon drops an only copy's uncommitted files along with its commits
 * and never says so. A file appearing after this read changes the
 * fingerprint, which the daemon then refuses.
 */
async function filesNotAgreedTo(parsed: CleanupArgs, repoName: string): Promise<string | null> {
  if (!parsed.dropOnlyCopy || parsed.discardFiles) return null;
  const res = await queryDaemon("worktree:triage-diff", { repoName, tree: parsed.tree }, CLEANUP_TIMEOUT_MS);
  if (res === null) daemonUnavailable();
  if (!res.ok) return res.error ?? "diff-failed";
  return (res.data as Commands["worktree:triage-diff"]["data"]).files.length > 0 ? "review-first" : null;
}

async function runCleanup<C extends CleanupCommand>(
  verb: CleanupVerb,
  cmd: C,
  args: string[],
  extra: (parsed: CleanupArgs) => Omit<Commands[C]["payload"], "repoName" | "tree">,
  show: (tree: string, data: Commands[C]["data"], repoLabel: string) => Block[],
  /** A refusal code to stop on before the command is sent. */
  precheck?: (parsed: CleanupArgs, repoName: string) => Promise<string | null>,
): Promise<void> {
  const parsed = parseCleanupArgs(verb, args);
  if (!parsed.ok) failText(parsed.json, parsed.error, usageCopy(verb, parsed.error));
  const repoName = await resolveRepo(parsed.json, parsed.repoArg);

  const stopped = await precheck?.(parsed, repoName);
  if (stopped) failRefusal(parsed, stopped);
  const res = await queryDaemon(cmd, { repoName, tree: parsed.tree, ...extra(parsed) }, verb === "push" ? PUSH_TIMEOUT_MS : CLEANUP_TIMEOUT_MS);
  if (res === null) daemonUnavailable();
  if (!res.ok) failRefusal(parsed, res.error ?? "unknown error");

  if (parsed.json) { out.json(res.data, 2); return; }
  out.print(...show(parsed.tree, res.data as Commands[C]["data"], repoLabelFull(repoName)));
}

/** A file rt could not show as text carries a one-line note in place of its diff, marked truncated with one line in total. */
function diffCaption(f: WorktreeTriageDiffFile): string {
  const shown = f.diff.split("\n").length;
  return f.truncated && f.totalLines > shown ? `${f.path} (the first ${shown} of ${f.totalLines} lines)` : f.path;
}

export function diffBlocks(tree: string, data: Commands["worktree:triage-diff"]["data"]): Block[] {
  if (data.files.length === 0) return [out.line("skipped", `${tree} has no uncommitted files`)];
  return [
    out.table(data.files.map((f) => [f.path, out.dim(f.status), `+${f.added} -${f.removed}`])),
    ...(data.truncatedFiles ? [out.line("warn", `${tree} has more changed files than these`)] : []),
    ...data.files.filter((f) => f.diff !== "").map((f) => out.verbatim(f.diff.split("\n"), diffCaption(f))),
  ];
}

export function disposedBlocks(tree: string, repoLabel: string, trash: WorktreeTriageDisposeData["trash"]): Block[] {
  if (!trash) return [out.line("done", `${tree} cleaned up`)];
  if (!trash.keptUntil) return [out.line("done", `${tree} cleaned up`, `restore cannot bring it back, but its files are in the trash at ${trash.path}`)];
  return [
    out.line("done", `${tree} cleaned up`, `you can bring it back until ${trash.keptUntil.slice(0, 10)}`),
    out.callout("next", out.cmd(`rt worktree restore ${shellQuote(tree)} --repo ${shellQuote(repoLabel)}`)),
  ];
}

export async function cleanupDiff(args: string[], _ctx: unknown): Promise<void> {
  await runCleanup("diff", "worktree:triage-diff", args, () => ({}), diffBlocks);
}

export async function cleanupDispose(args: string[], _ctx: unknown): Promise<void> {
  await runCleanup(
    "dispose",
    "worktree:triage-dispose",
    args,
    (p) => ({
      fingerprint: p.fingerprint!,
      discard: p.discardFiles ? "all" as const : "classified" as const,
      ...(p.dropOnlyCopy ? { confirmOnlyCopy: true } : {}),
    }),
    (tree, data, repoLabel) => disposedBlocks(tree, repoLabel, data.trash),
    filesNotAgreedTo,
  );
}

export async function cleanupKeep(args: string[], _ctx: unknown): Promise<void> {
  await runCleanup("keep", "worktree:keep", args, (p) => ({ fingerprint: p.fingerprint! }), (tree) => [
    out.line("done", `${tree} kept`, "it comes back to the list if it changes"),
  ]);
}

export async function cleanupPush(args: string[], _ctx: unknown): Promise<void> {
  await runCleanup(
    "push",
    "worktree:push-branch",
    args,
    (p) => ({
      fingerprint: p.fingerprint!,
      ...(p.commitFiles ? { commitDirty: true } : {}),
      ...(p.message ? { message: p.message } : {}),
    }),
    (tree, data) => [out.line("done", `${tree} pushed`, data.row.dirt.files.length > 0 ? "its uncommitted files are still only here" : undefined)],
  );
}

export async function cleanupRemove(args: string[], _ctx: unknown): Promise<void> {
  await runCleanup("remove", "worktree:triage-remove", args, () => ({}), (tree, data) => [
    out.line("done", `${tree} removed`, !data.trash ? undefined
      : data.trash.keptUntil ? `its files stay in the trash until ${data.trash.keptUntil.slice(0, 10)}` : `its files are in the trash at ${data.trash.path}`),
  ]);
}

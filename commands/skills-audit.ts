import { randomUUID } from "crypto";
import { relative } from "path";
import { buildClaudeArgv } from "../lib/agent-argv/claude.ts";
import { resolveClaudeBin } from "../lib/claude-bin.ts";
import type { AgentInvocation } from "../lib/agent-argv/types.ts";
import { mcpToolsPayload } from "./mcp.ts";
import { checkPack, refuseLayoutWaiting, SkillsUsageError, skillsFailure, type CheckPayload } from "./skills.ts";
import { UserActionableError } from "../lib/errors.ts";
import { lintedMarkdownFiles } from "../lib/skills/mcp-lint.ts";
import { runCapture } from "../lib/subprocess.ts";
import * as out from "../lib/ui/out.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { brand } from "../packages/brand/src/index.ts";

const AUDIT_TIMEOUT_MS = 600_000;

// Paths only: a pack runs to tens of thousands of lines, and the prompt is
// fed on stdin, but inlining tens of thousands of lines would still swamp the
// run's context. The run reads the files itself (Read is the one tool it is allowed).
export function buildAuditPrompt(paths: string[], tools: Array<{ name: string; description: string }>): string {
  const toolList = tools.map((t) => `- ${t.name}: ${t.description}`).join("\n");
  const fileList = paths.map((p) => `- ${p}`).join("\n");
  return [
    `You are auditing a ${brand.displayName} skill pack. Agents that load these skills run in Claude Code auto mode, where every shell command a tool could have covered costs a classifier round trip or is blocked outright.`,
    "The mattstack MCP server publishes these tools:",
    toolList,
    "Read each file listed under Files with the Read tool (they are relative to your working directory), then report, as a Markdown list with one file:line per finding, three kinds of instruction that no pattern lint can catch:",
    "1. an instruction in plain words (\"push the branch\", \"open the MR or PR\", \"rebase onto main\") that an agent will turn into a shell command a tool covers; name the tool;",
    "2. values carried between code blocks through shell variables ($IID, $RT_RUN_DB, read_token) instead of a tool result passed on explicitly;",
    "3. wrapped commands (cd x && ..., VAR=$(...), pipes, -C <tree>) around an rt, glab, gh or git call.",
    "Anything on this kept list is fine and must not be reported: rt gate answer --by shepherd, rt gate wait, rt events wait, git commit, git add, git fetch, git merge-base, git rebase --continue, git rebase --skip, project tooling such as pnpm. A line carrying <!-- mcp-lint: allow --> is a deliberate don't and must not be reported either.",
    "End with one line: `findings: <n>`.",
    "## Files",
    fileList,
  ].join("\n\n");
}

// The prompt is untrusted skill text. --strict-mcp-config loads no MCP server and
// --tools=Read removes Bash, Write and Edit; --setting-sources=user still loads the
// user allow list. Each flag is one token: a variadic option would swallow the prompt.
const AUDIT_LOCKDOWN = "--tools=Read --allowedTools=Read --strict-mcp-config --permission-mode=dontAsk --setting-sources=user --no-session-persistence";

export function buildAuditInvocation(prompt: string, sessionId: string): AgentInvocation {
  return { headless: true, prompt, session: { kind: "start", sessionId }, yolo: false, extraArgs: AUDIT_LOCKDOWN };
}

export function buildAuditRun(prompt: string, sessionId: string, claude: string, packDir: string) {
  const argv = buildClaudeArgv(buildAuditInvocation(prompt, sessionId), { claude }) as [string, ...string[]];
  return { argv, opts: { cwd: packDir, timeoutMs: AUDIT_TIMEOUT_MS, stderr: "pipe" as const, stdin: prompt } };
}

export function auditJsonPayload(
  resolved: { pack: string; packDir: string },
  files: string[],
  report: string,
  claudeExit: number,
): { pack: string; packDir: string; files: string[]; report: string; advisory: true; claudeExit: number } {
  return { pack: resolved.pack, packDir: resolved.packDir, files, report, advisory: true, claudeExit };
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export type AuditInputsResult =
  | { ok: true; resolved: CheckPayload; claude: string }
  | { ok: false; failure: out.FailureInput };

/**
 * Everything skillsAudit needs before it spawns claude, as data rather than
 * thrown errors: checkPack's SkillsUsageError (unknown --pack, a --pack-dir
 * that does not exist, an ambiguous non-TTY pick) is exactly as much a
 * "no pack resolves" outcome as the no-flags case, so it is caught here
 * rather than left to crash the process with a stack trace. Anything else
 * checkPack throws is a real bug and propagates.
 */
export async function resolveAuditInputs(
  args: string[],
  resolveClaude: () => string | null = resolveClaudeBin,
): Promise<AuditInputsResult> {
  const pack = flag(args, "--pack");
  const packDir = flag(args, "--pack-dir");
  if (!pack && !packDir) return { ok: false, failure: usageFailure("Which pack?", "rt skills audit --pack <name>") };
  let resolved: CheckPayload;
  try {
    resolved = await checkPack({ ...(pack ? { pack } : {}), ...(packDir ? { packDir } : {}) });
  } catch (err) {
    if (err instanceof SkillsUsageError) return { ok: false, failure: skillsFailure(err) };
    throw err;
  }
  const claude = resolveClaude();
  if (!claude) {
    return {
      ok: false,
      failure: { title: "The audit needs Claude Code, and rt could not find it", why: "The audit runs as a Claude session, so Claude has to be installed and signed in." },
    };
  }
  return { ok: true, resolved, claude };
}

export async function skillsAudit(args: string[]): Promise<void> {
  const json = args.includes("--json");
  let inputs: AuditInputsResult;
  try {
    inputs = await resolveAuditInputs(args);
  } catch (err) {
    if (err instanceof UserActionableError && err.code === "org-layout-waiting") refuseLayoutWaiting(err, json);
    throw err;
  }
  if (!inputs.ok) {
    out.fail(inputs.failure);
    process.exit(2);
  }
  const { resolved, claude } = inputs;
  const files = lintedMarkdownFiles(resolved.packDir).map((p) => relative(resolved.packDir, p));
  const prompt = buildAuditPrompt(files, mcpToolsPayload().tools.map((t) => ({ name: t.name, description: t.description })));
  const run = buildAuditRun(prompt, randomUUID(), claude, resolved.packDir);
  const r = await runCapture(run.argv, run.opts);
  let text = r.stdout;
  try {
    const parsed = JSON.parse(r.stdout) as { result?: string };
    if (typeof parsed.result === "string") text = parsed.result;
  } catch {
    // claude printed plain text, not the -p --output-format json envelope
  }
  if (r.exitCode !== 0) out.note(out.line("warn", `Claude exited with code ${r.exitCode}`, r.stderr.trim().split("\n").slice(-3).join(" ")));
  if (json) {
    out.json(auditJsonPayload(resolved, files, text, r.exitCode));
    return;
  }
  out.print(out.section(`Audit of ${resolved.pack}`, "advisory, never a gate", out.paragraph(text)));
}

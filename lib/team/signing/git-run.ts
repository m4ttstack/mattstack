import type { ExecResult, Probes } from "../../setup/probes.ts";

/** A git command in an org clone that writes: no hooks, no commit signing, and an optional scratch index. */
export type GitRunner = (args: string[], input?: string) => Promise<ExecResult>;

export function gitRunner(p: Probes, dir: string, index?: string): GitRunner {
  return (args, input) =>
    p.exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: dir, ...(index === undefined ? {} : { env: { GIT_INDEX_FILE: index } }), ...(input === undefined ? {} : { input }) });
}

/** A git step failed; `result` is the step's own output, so a caller can report it as it did before signing existed. */
export class GitStepError extends Error {
  constructor(readonly step: string, readonly result: ExecResult) {
    super(`git ${step} failed (exit ${result.code})${result.stderr.trim() === "" ? "" : `: ${result.stderr.trim()}`}`);
  }
}

export async function mustRun(run: GitRunner, args: string[], input?: string): Promise<string> {
  const r = await run(args, input);
  if (r.code !== 0) throw new GitStepError(args[0]!, r);
  return r.stdout;
}

export function zList(out: string): string[] {
  return out.split("\0").filter((p) => p !== "");
}

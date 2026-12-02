/**
 * rt settings code convert: writes a team's old board ready and turn
 * settings (board.ready, board.readyActions, board.turn) as team code. The
 * old keys stay in the team store, and code a team already has is never
 * overwritten.
 */

import type { CommandContext } from "../lib/command-tree.ts";
import { exitUserError, UserActionableError } from "../lib/errors.ts";
import { rtSelfArgv } from "../lib/rt-self.ts";
import { envelope } from "../lib/setup/contract.ts";
import { childEnv } from "../lib/subprocess.ts";
import * as out from "../lib/ui/out.ts";
import type { Block } from "../lib/ui/protocol.ts";
import { compileGenerated, CONVERSIONS } from "../packages/code-settings/src/convert.ts";
import { activeTeam } from "../packages/rt-client/src/settings/active-team.ts";
import { codeInClone, codeWriteRefusal, readCode, teamBoardSettings, writeCode, type CodeRead } from "../packages/rt-client/src/settings/code.ts";
import { currentOrg, TEAM_NAME_RE } from "../packages/rt-client/src/settings/stores.ts";

export type PushResult = { pushed: true; committed: boolean } | { pushed: false; code: string; error: string };

export interface ConvertDeps {
  /** Pushes the org repo; `rt team push` by default. */
  push?: (org: string) => Promise<PushResult>;
  /** Carries the --json envelope line. */
  print?: (line: string) => void;
}

type Outcome =
  | { key: string; from: string[]; outcome: "written" }
  | { key: string; from: string[]; outcome: "skipped"; state: CodeRead["kind"] | "unpushed" }
  | { key: string; from: string[]; outcome: "default" };

/** Past `rt team push`'s own 180 s daemon wait, so its answer comes first. */
const PUSH_TIMEOUT_MS = 200_000;
const UNSIGNED = "Team code needs signed org data, and this org is not signed yet";

/** What `rt team push --json` answered: its envelope, or its error with the words and code it chose. */
type PushEnvelope = { pushed?: unknown; committed?: unknown; error?: { code?: unknown; message?: unknown } | null };

export function pushResultFrom(exitCode: number | null, stdout: string): PushResult {
  let body: PushEnvelope | null;
  try {
    body = JSON.parse(stdout.trim().split("\n").pop() ?? "") as PushEnvelope | null;
  } catch {
    body = null;
  }
  if (exitCode === 0 && body?.pushed === true) return { pushed: true, committed: body.committed === true };
  const error = body?.error;
  if (error && typeof error.message === "string") return { pushed: false, code: typeof error.code === "string" ? error.code : "team-push-failed", error: error.message };
  return { pushed: false, code: "team-push-failed", error: "rt team push did not answer" };
}

/** A stopped push gets this long to exit on SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 1_000;
/** After the push exits, how long its last output may take to arrive. */
const DRAIN_MS = 500;

/** Runs a push command and reads its answer; one that runs past `timeoutMs` is stopped, by SIGKILL if SIGTERM does not end it. */
export async function runPush(argv: string[], timeoutMs: number): Promise<PushResult> {
  const child = Bun.spawn(argv, { env: childEnv(), stdout: "pipe", stderr: "ignore" });
  let timedOut = false;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    killer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
  }, timeoutMs);
  // Read as it arrives: a process the push left behind can hold the pipe open
  // after the push itself exits, so its end never comes.
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let stdout = "";
  const drained = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      stdout += decoder.decode(value, { stream: true });
    }
  })().catch(() => {});
  try {
    const code = await child.exited;
    if (timedOut) return { pushed: false, code: "team-push-timeout", error: "rt team push did not finish in time" };
    await Promise.race([drained, Bun.sleep(DRAIN_MS)]);
    return pushResultFrom(code, stdout);
  } finally {
    reader.cancel().catch(() => {});
    clearTimeout(timer);
    if (killer) clearTimeout(killer);
  }
}

/** Runs `rt team push`, so every push guard and its copy apply here unchanged. */
const rtTeamPush = (org: string): Promise<PushResult> => runPush([...rtSelfArgv(), "team", "push", "--team", org, "--json"], PUSH_TIMEOUT_MS);

/** The flag's value; null when the flag is given with none. */
function flagValue(args: string[], flag: string): string | undefined | null {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const value = args[i + 1];
  return value === undefined || value.startsWith("--") ? null : value;
}

function outcomeBlock(o: Outcome): Block {
  const from = o.from.join(" and ");
  if (o.outcome === "written") return out.line("done", `Wrote ${o.key}`, `from ${from}`);
  if (o.outcome === "default") return out.line("skipped", `${o.key} needs no code`, `${from} ${o.from.length > 1 ? "work" : "works"} as the built-in function`);
  if (o.state === "held") return out.line("skipped", `${o.key} is held by signed org data, so rt left it alone`);
  if (o.state === "unpushed") return out.line("skipped", `${o.key} has code on this Mac that is not pushed yet, so rt left it alone`);
  return out.line("skipped", `${o.key} already has team code, so rt left it alone`);
}

export async function settingsCodeConvert(args: string[], _ctx: CommandContext = {}, deps: ConvertDeps = {}): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const print = deps.print ?? out.payload;
  try {
    const named = flagValue(args, "--team");
    if (named === null) throw new UserActionableError("no-team", "Name the team after --team", {}, { next: "rt settings code convert --team <team>" });
    if (named !== undefined && !TEAM_NAME_RE.test(named)) throw new UserActionableError("bad-team", `"${named}" is not a team name`);
    const org = currentOrg();
    if (org === null) throw new UserActionableError("no-org", "This Mac has no org, so there is no team code to write", {}, { next: "rt team join" });
    const team = named ?? activeTeam().team;
    if (team === null) throw new UserActionableError("no-team", "Name the team to convert", {}, { next: "rt settings code convert --team <team>" });
    // Both are refusals by policy, not failures: team code never runs on an
    // unsigned org, and a role decides who writes it.
    const refusal =
      readCode(CONVERSIONS[0]!.key, { team }).kind === "unsigned"
        ? { kind: "unsigned", message: UNSIGNED }
        : codeWriteRefusal(CONVERSIONS[0]!.key, team, { org });
    if (refusal) {
      if (json) print(JSON.stringify(envelope({ error: { code: `refused-${refusal.kind}`, message: refusal.message } })));
      else out.note(out.line("refused", refusal.message));
      process.exit(2);
    }

    const values = teamBoardSettings({ team });
    const outcomes: Outcome[] = [];
    for (const c of CONVERSIONS) {
      const state = readCode(c.key, { team }).kind;
      if (state !== "none") {
        outcomes.push({ key: c.key, from: c.from, outcome: "skipped", state });
        continue;
      }
      // The served copy can lag the clone: a pair saved here and not yet
      // pushed is never replaced.
      if (codeInClone(c.key, team, { org })) {
        outcomes.push({ key: c.key, from: c.from, outcome: "skipped", state: "unpushed" });
        continue;
      }
      const ts = c.generate(values);
      if (ts === null) {
        outcomes.push({ key: c.key, from: c.from, outcome: "default" });
        continue;
      }
      writeCode(c.key, team, ts, compileGenerated(ts), { org });
      outcomes.push({ key: c.key, from: c.from, outcome: "written" });
    }

    const wrote = outcomes.some((o) => o.outcome === "written");
    const push = wrote ? await (deps.push ?? rtTeamPush)(org) : null;
    if (push && !push.pushed) process.exitCode = 1;

    if (json) {
      print(JSON.stringify(envelope({ team, keys: outcomes, push })));
      return;
    }
    if (outcomes.every((o) => o.outcome === "default")) {
      out.print(out.line("skipped", "Nothing to convert", `the ${team} team's ready and turn settings work as the built-in functions`));
      return;
    }
    const blocks = outcomes.map(outcomeBlock);
    if (wrote) blocks.push(out.callout("note", `The old settings stay in the ${team} team's store. The board uses team code wherever the team has it.`));
    if (push?.pushed) blocks.push(out.line("done", `Pushed the ${org} org`));
    else if (push) blocks.push(out.line("warn", "The code is saved on this Mac, but the push did not run", push.error), out.callout("next", out.cmd("rt team push")));
    out.print(...blocks);
  } catch (err) {
    if (err instanceof UserActionableError) exitUserError(err, json, json ? print : undefined);
    throw err;
  }
}

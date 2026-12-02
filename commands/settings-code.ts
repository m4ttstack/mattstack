/**
 * rt settings code convert: writes a team's old board ready and turn
 * settings (board.ready, board.readyActions, board.turn) as team code. The
 * old keys stay in the team store, and code a team already has is never
 * overwritten.
 */

import type { CommandContext } from "../lib/command-tree.ts";
import { daemonQuery } from "../lib/daemon-client.ts";
import { exitUserError, UserActionableError } from "../lib/errors.ts";
import { envelope } from "../lib/setup/contract.ts";
import * as out from "../lib/ui/out.ts";
import type { Block } from "../lib/ui/protocol.ts";
import { compileCode } from "../packages/code-settings/src/check.ts";
import { generateAuthorTurn, generateReady, generateReadyActions, generateReviewerTurn } from "../packages/code-settings/src/convert.ts";
import { activeTeam } from "../packages/rt-client/src/settings/active-team.ts";
import { codeWriteRefusal, readCode, teamBoardSettings, writeCode, type CodeRead, type TeamBoardSettings } from "../packages/rt-client/src/settings/code.ts";
import { currentOrg, TEAM_NAME_RE } from "../packages/rt-client/src/settings/stores.ts";

export type PushResult = { pushed: true; committed: boolean } | { pushed: false; error: string };

export interface ConvertDeps {
  /** Pushes the org repo; the daemon's team push by default. */
  push?: (org: string) => Promise<PushResult>;
  /** Carries the --json envelope line. */
  print?: (line: string) => void;
}

type Outcome =
  | { key: string; from: string; outcome: "written" }
  | { key: string; from: string; outcome: "skipped"; state: CodeRead["kind"] }
  | { key: string; from: string; outcome: "default" };

const PUSH_TIMEOUT_MS = 180_000;
const UNSIGNED = "Team code needs signed org data, and this org is not signed yet";

const CONVERSIONS: { key: string; from: string; generate: (v: TeamBoardSettings) => string | null }[] = [
  { key: "board.code.ready", from: "board.ready", generate: (v) => generateReady(v.ready, v.readyActions) },
  { key: "board.code.readyActions", from: "board.readyActions", generate: (v) => generateReadyActions(v.readyActions) },
  { key: "board.code.authorTurn", from: "board.turn", generate: (v) => generateAuthorTurn(v.turn) },
  { key: "board.code.reviewerTurn", from: "board.turn", generate: (v) => generateReviewerTurn(v.turn) },
];

async function daemonPush(org: string): Promise<PushResult> {
  const res = (await daemonQuery("team:snapshot-run", { slug: org }, PUSH_TIMEOUT_MS)) as
    | { ok: boolean; data?: { committed: boolean; pushed: boolean; error: string | null; skipped: string | null }; error?: string; failure?: { message: string } }
    | null;
  if (!res) return { pushed: false, error: "the rt daemon is not running" };
  if (!res.ok || !res.data) return { pushed: false, error: res.failure?.message ?? res.error ?? "the push failed" };
  if (!res.data.pushed) return { pushed: false, error: res.data.error ?? `the push was skipped (${res.data.skipped ?? "unknown"})` };
  return { pushed: true, committed: res.data.committed };
}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function outcomeBlock(o: Outcome): Block {
  if (o.outcome === "written") return out.line("done", `Wrote ${o.key}`, `from ${o.from}`);
  if (o.outcome === "default") return out.line("skipped", `${o.key} needs no code`, `${o.from} works as the built-in function`);
  return o.state === "held"
    ? out.line("skipped", `${o.key} is held by signed org data, so rt left it alone`)
    : out.line("skipped", `${o.key} already has team code, so rt left it alone`);
}

export async function settingsCodeConvert(args: string[], _ctx: CommandContext = {}, deps: ConvertDeps = {}): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const print = deps.print ?? out.payload;
  try {
    const named = flagValue(args, "--team");
    if (named !== undefined && !TEAM_NAME_RE.test(named)) throw new UserActionableError("bad-team", `"${named}" is not a team name`);
    const org = currentOrg();
    if (org === null) throw new UserActionableError("no-org", "This Mac has no org, so there is no team code to write", {}, { next: "rt team join" });
    const team = named ?? activeTeam().team;
    if (team === null) throw new UserActionableError("no-team", "Name the team to convert", {}, { next: "rt settings code convert --team <team>" });
    if (readCode(CONVERSIONS[0]!.key, { team }).kind === "unsigned") throw new UserActionableError("unsigned", UNSIGNED);
    const refusal = codeWriteRefusal(CONVERSIONS[0]!.key, team);
    if (refusal) {
      if (json) print(JSON.stringify({ ok: false, error: { code: `refused-${refusal.kind}`, message: refusal.message } }));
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
      const ts = c.generate(values);
      if (ts === null) {
        outcomes.push({ key: c.key, from: c.from, outcome: "default" });
        continue;
      }
      const compiled = compileCode(ts);
      if (!compiled.ok) throw new Error(`generated ${c.key} does not compile: ${compiled.diagnostics[0]?.message ?? "unknown"}`);
      writeCode(c.key, team, ts, compiled.js);
      outcomes.push({ key: c.key, from: c.from, outcome: "written" });
    }

    const wrote = outcomes.some((o) => o.outcome === "written");
    const push = wrote ? await (deps.push ?? daemonPush)(org) : null;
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

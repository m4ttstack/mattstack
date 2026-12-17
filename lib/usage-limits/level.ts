/**
 * How much Claude usage is left on the account the board's agents run on, as
 * a level teammates may see, and whether they may see it at all. A percentage,
 * an amount or an account name never leaves this module.
 */

import { homedir } from "os";
import { basename } from "path";
import { cswapConfigDirs } from "../cswap.ts";
import { getSetting } from "../settings/resolve.ts";
import { createRealProbes } from "../setup/probes.ts";
import { readAccount } from "../usage/accounts.ts";
import { readKnownAccounts, realReadDeps, type KnownAccount, type ReadDeps, type UsageLimit } from "./read.ts";

export type UsageLevel = 1 | 2 | 3 | 4;
/** `company` shares company plans only; `any` covers a personal plan too. */
export type Sharing = "off" | "company" | "any";

const REREAD_MS = 15 * 60_000;
const FORGET_MS = 60 * 60_000;

export function sharingOf(r: { value: boolean; provenance: { scope: string }[] }): Sharing {
  if (r.value !== true) return "off";
  return r.provenance.length === 1 && r.provenance[0]!.scope === "user" ? "any" : "company";
}

export function isCompanyPlan(orgType: string | null): boolean {
  return orgType === "claude_team" || orgType === "claude_enterprise";
}

export function levelForPct(pct: number): UsageLevel {
  if (pct >= 90) return 1;
  if (pct >= 75) return 2;
  return pct >= 50 ? 3 : 4;
}

export function levelOf(limits: UsageLimit[]): UsageLevel | null {
  const pcts = limits.filter((l) => ["spend", "five_hour", "seven_day"].includes(l.kind)).map((l) => l.pct);
  return pcts.length ? levelForPct(Math.max(...pcts)) : null;
}

/** The cswap account the board's agents launch on, undefined for the default
 *  sign-in. An empty board setting stops the fallback, as it does at launch. */
export function configuredAccount(board: string | undefined, everyAgent: string | undefined): string | undefined {
  return (board ?? everyAgent) || undefined;
}

/** The account the agents run on, or null when it cannot be told for certain. */
export function pickAccount(
  known: KnownAccount[],
  want: { configured?: string; signedIn: { email: string; orgUuid?: string } | null },
): KnownAccount | null {
  const { configured, signedIn } = want;
  const matches = known.filter((a) => {
    if (!configured) return signedIn !== null && a.account === signedIn.email && (a.orgUuid ?? "") === (signedIn.orgUuid ?? "");
    if (a.slot === undefined) return false;
    return a.account === configured || String(a.slot) === configured || a.alias?.toLowerCase() === configured.toLowerCase();
  });
  return matches.length === 1 ? matches[0]! : null;
}

/** The account's plan, from a Claude folder signed in to that same account.
 *  One email can hold a work and a personal account, so the org must match too. */
export function planOf(account: KnownAccount, from: { home: string; configDirs: string[] }): string | null {
  if (!account.orgUuid) return null;
  const own = from.configDirs.find((dir) => basename(dir).startsWith(`${account.slot}-`));
  for (const configDir of own === undefined ? [null] : [own, null]) {
    const record = readAccount({ configDir, home: from.home, env: {} });
    if (record?.label === account.account && record.org === account.orgUuid) return record.orgType;
  }
  return null;
}

export interface AgentLevel { level: UsageLevel; company: boolean }

export async function readAgentLevel(
  /** `account` is the `accountKey` the level will be kept under. */
  deps: ReadDeps & { configured: () => string | undefined; home: string; configDirs: () => string[]; account: string },
): Promise<AgentLevel | null> {
  const configured = deps.configured();
  // Only cswap's accounts can match a configured one, so the signed-in account's
  // token is not used for it.
  const readClaudeAccount = configured ? async () => null : deps.readClaudeAccount;
  const { known, problems } = await readKnownAccounts({ ...deps, readClaudeAccount });
  const signedIn = await readClaudeAccount();
  if (signedIn && signInKey(signedIn.email, signedIn.orgUuid) !== deps.account)
    throw new Error("the sign-in changed during the read");
  const account = pickAccount(known, { configured, signedIn });
  if (!account?.limits) {
    if (problems.length) throw new Error("a usage source did not answer");
    return null;
  }
  const level = levelOf(account.limits);
  if (level === null) return null;
  const { tokenPlan } = account;
  const company = isCompanyPlan(planOf(account, { home: deps.home, configDirs: deps.configDirs() }))
    && (tokenPlan === undefined || isCompanyPlan(tokenPlan && `claude_${tokenPlan.replace(/^claude_/, "")}`));
  return { level, company };
}

function signInKey(email?: string | null, org?: string | null): string {
  return `signed in:${email ?? ""}:${org ?? ""}`;
}

/** Names the account a held level belongs to, so a new sign-in starts over. */
export function accountKey(configured: string | undefined, home: string): string {
  if (configured) return `configured:${configured}`;
  const signedIn = readAccount({ configDir: null, home, env: {} });
  return signInKey(signedIn?.label, signedIn?.org);
}

export interface UsageAnswer {
  level: UsageLevel | null;
  /** The first read has not finished, so a null level may yet become one. */
  reading: boolean;
}

/**
 * Answers at once from the last read and reads again behind it, because
 * `cswap list` can take two minutes and the board asks on its peer tick.
 */
export function createUsageLevel(deps: {
  read: (account: string) => Promise<AgentLevel | null>;
  sharing: () => Sharing;
  account: () => string;
  now: () => number;
  warn: (message: string) => void;
}): () => UsageAnswer {
  interface Held { account: string; reading: boolean; settled: boolean; nextReadAt: number; value: (AgentLevel & { at: number }) | null }
  let held: Held | null = null;

  const start = (h: Held) => {
    h.reading = true;
    deps.read(h.account).then(
      (got) => { h.value = got && { ...got, at: deps.now() }; },
      () => deps.warn("could not read Claude usage for the room status; trying again in 15 minutes"),
    ).finally(() => {
      h.reading = false;
      h.settled = true;
      h.nextReadAt = deps.now() + REREAD_MS;
    });
  };

  return () => {
    const sharing = deps.sharing();
    if (sharing === "off") return { level: null, reading: false };
    const account = deps.account();
    if (held === null || held.account !== account) held = { account, reading: false, settled: false, nextReadAt: 0, value: null };
    if (!held.reading && deps.now() >= held.nextReadAt) start(held);
    const { value, settled } = held;
    const known = value !== null && deps.now() - value.at <= FORGET_MS && (sharing === "any" || value.company);
    return { level: known ? value.level : null, reading: !settled };
  };
}

export function realUsageLevel(warn: (message: string) => void): () => UsageAnswer {
  const setting = (key: string) => getSetting<string | undefined>(key).value ?? undefined;
  const configured = () => configuredAccount(setting("board.agent.account"), setting("agent.claude.account"));
  const home = process.env.HOME || homedir();
  const configDirs = () => cswapConfigDirs(createRealProbes());
  return createUsageLevel({
    read: (account) => readAgentLevel({ ...realReadDeps, configured, home, configDirs, account }),
    sharing: () => sharingOf(getSetting<boolean>("board.shareClaudeUsage")),
    account: () => accountKey(configured(), home),
    now: Date.now,
    warn,
  });
}

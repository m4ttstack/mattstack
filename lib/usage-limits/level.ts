/**
 * How much Claude usage is left on the account the board's agents run on, as
 * a level teammates may see, and whether they may see it at all. A percentage,
 * an amount or an account name never leaves this module.
 */

import { homedir } from "os";
import { basename } from "path";
import type { PaneAccount } from "../../packages/rt-client/src/commands.ts";
import { cswapConfigDirs, listCswapAccounts } from "../cswap.ts";
import { getSetting } from "../settings/resolve.ts";
import { createRealProbes } from "../setup/probes.ts";
import { readAccount } from "../usage/accounts.ts";
import { readAccountUsage, realReadDeps, type AccountUsage } from "./read.ts";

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

export function levelOf(usage: AccountUsage): UsageLevel | null {
  const pcts = usage.limits.filter((l) => ["spend", "five_hour", "seven_day"].includes(l.kind)).map((l) => l.pct);
  return pcts.length ? levelForPct(Math.max(...pcts)) : null;
}

/** The account the agents run on, or null when it cannot be told for certain. */
export function pickAccount(
  accounts: AccountUsage[],
  want: { configured?: string; aliases: PaneAccount[]; signedIn: { email: string; orgUuid?: string } | null },
): AccountUsage | null {
  const { configured, aliases, signedIn } = want;
  const matches = accounts.filter((a) => {
    if (!configured) return signedIn !== null && a.account === signedIn.email && (!a.orgUuid || !signedIn.orgUuid || a.orgUuid === signedIn.orgUuid);
    if (a.account === configured) return true;
    return a.slot !== undefined && (String(a.slot) === configured || aliases.some((p) => p.slot === a.slot && p.alias === configured));
  });
  return matches.length === 1 ? matches[0]! : null;
}

/** The account's plan from the Claude folder its agents sign in with, null when that folder is someone else's or unreadable. */
export function planOf(usage: AccountUsage, from: { configured: boolean; home: string; configDirs: string[] }): string | null {
  const configDir = from.configured ? from.configDirs.find((dir) => basename(dir).startsWith(`${usage.slot}-`)) : null;
  if (configDir === undefined) return null;
  const record = readAccount({ configDir, home: from.home, env: {} });
  return record?.label === usage.account ? record.orgType : null;
}

/**
 * Answers at once from the last read and reads again behind it, because
 * `cswap list` can take two minutes and the board asks on its peer tick.
 */
export function createUsageLevel(deps: {
  read: () => Promise<{ level: UsageLevel; company: boolean } | null>;
  sharing: () => Sharing;
  account: () => string | undefined;
  now: () => number;
  warn: (message: string) => void;
}): () => UsageLevel | null {
  interface Held { account: string | undefined; reading: boolean; nextReadAt: number; value: { level: UsageLevel; company: boolean; at: number } | null }
  let held: Held | null = null;

  const start = (h: Held) => {
    h.reading = true;
    deps.read().then(
      (got) => { h.value = got && { ...got, at: deps.now() }; },
      () => deps.warn("could not read Claude usage for the room status; trying again in 15 minutes"),
    ).finally(() => {
      h.reading = false;
      h.nextReadAt = deps.now() + REREAD_MS;
    });
  };

  return () => {
    const sharing = deps.sharing();
    if (sharing === "off") return null;
    const account = deps.account();
    if (held === null || held.account !== account) held = { account, reading: false, nextReadAt: 0, value: null };
    if (!held.reading && deps.now() >= held.nextReadAt) start(held);
    const { value } = held;
    if (value === null || deps.now() - value.at > FORGET_MS) return null;
    return sharing === "any" || value.company ? value.level : null;
  };
}

const agentAccount = () => getSetting<string | undefined>("board.agent.account").value || undefined;

async function readLevel(): Promise<{ level: UsageLevel; company: boolean } | null> {
  const configured = agentAccount();
  const { accounts, problems } = await readAccountUsage(realReadDeps);
  const usage = pickAccount(accounts, {
    configured,
    aliases: configured ? await listCswapAccounts() : [],
    signedIn: await realReadDeps.readClaudeAccount(),
  });
  if (!usage) {
    if (problems.length) throw new Error("a usage source did not answer");
    return null;
  }
  const level = levelOf(usage);
  if (level === null) return null;
  const home = process.env.HOME || homedir();
  const configDirs = cswapConfigDirs(createRealProbes());
  return { level, company: isCompanyPlan(planOf(usage, { configured: configured !== undefined, home, configDirs })) };
}

export function realUsageLevel(warn: (message: string) => void): () => UsageLevel | null {
  return createUsageLevel({
    read: readLevel,
    sharing: () => sharingOf(getSetting<boolean>("board.shareClaudeUsage")),
    account: agentAccount,
    now: Date.now,
    warn,
  });
}

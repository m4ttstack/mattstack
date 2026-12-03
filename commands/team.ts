import { activeTeam, decideActiveTeam, readOrgRoster, type RosterEntry } from "../packages/rt-client/src/settings/active-team.ts";
import { servedTeamDir, servedTeamNames } from "../lib/team/served.ts";
import { useTeam, type UseTeamSeams } from "../lib/team/use.ts";
import type { SecretsSeams } from "../lib/secrets/store.ts";
import type { SecretPresence } from "../lib/setup/validators/accounts.ts";
import { orgStoreFile } from "../lib/team/org-store.ts";
import { rosterFrom } from "../packages/rt-client/src/settings/active-team.ts";
import { activeTeamFor } from "../lib/team/active-team.ts";
import { roleFor, rolesFor } from "../lib/team/roles.ts";
import { applyForgeAccess, readForgeAccess, realForgeAccessSeams, sharedBranchSentence, type ForgeAccessApplied, type ForgeAccessReport, type ForgeAccessSeams } from "../lib/team/forge-access-apply.ts";
import { diffLines, hasChanges, limitSentence } from "../lib/team/forge-access-plan.ts";
import { restoreDataBranch, type RestorePlan, type RestoreResult } from "../lib/team/data-branch-guard.ts";
import { isOrgAdmin, roleOf } from "../packages/rt-client/src/settings/org-roles.ts";
/**
 * rt team create|publish|rename|invite|join|members|status: the team-repo
 * lifecycle verbs.
 *
 *   rt team create <name> [--first-team <name>] (--remote <url> | --create-repo <owner> | --forge <github|gitlab> --group <namespace> [--host <host>]) [--others] [--json]
 *   rt team publish [--team <slug>] --remote <url> [--json]
 *   rt team rename <name> [--team <org>] [--json]
 *   rt team branch use <branch> [--team <org>] [--json]
 *   rt team restore-data-branch [--yes] [--team <org>] [--json]
 *   rt team invite --handle <h> [--teams <team>[,<team>]] [--team <org>] [--require-peering] [--json]
 *   rt team join [--dry-run] [--json]   (code on stdin as {"code":"..."}, or a prompt on a TTY)
 *   rt team members sync [--team <slug>] [--json]
 *   rt team members remove <handle> [--key <age1...>] [--team <slug>] [--json]
 *   rt team keys register|reset [--all]|status [--team <slug>] [--json] (commands/team-keys.ts)
 *   rt team anchor issue <username> [--team <slug>] [--json] | accept [--team <slug>] (commands/team-anchor.ts)
 *   rt team review <scope> [--keep | --put-back] [--team <slug>] [--json] (commands/team-review.ts)
 *   rt team recover --owners <u1,u2> [--team <slug>] [--json] (commands/team-recover.ts)
 *   rt team pin-root [--team <slug>] [--json] (commands/team-pin-root.ts)
 *   rt team adopt [<scope>] [--team <slug>] (commands/team-adopt.ts)
 *   rt team status [--team <slug>] [--json]
 *   rt team peer [--team <slug>] [--rotate] [--json]
 *   rt team support on [--host <username>]|off|status [--team <slug>] [--json]
 *
 * Every mutating path funnels through one `UserActionableError` → exit-2
 * envelope, via `exitUserError` (lib/errors.ts), including a locked
 * keychain or a `members sync`/`members remove` re-encryption rollback: the
 * user can act on either (unlock, retry), so both get a distinct `code` and
 * exit 2 rather than an envelope-shaped body at exit 1, which the app's
 * decoder (envelope only at exit 2) could never have used.
 */

import { join } from "path";
import type { AgeKeySeam } from "../lib/home/age-key.ts";
import { createRealAgeKeySeam } from "../lib/home/age-key.ts";
import { promptSecret } from "../lib/prompt-secret.ts";
import { orgDirUnder, orgSettingsPath } from "../lib/rt-paths.ts";
import { createRealTeamSecretsSeams } from "../lib/secrets/team-store.ts";
import { getSetting } from "../lib/settings/resolve.ts";
import { storedValue } from "../lib/settings/presence.ts";
import { listOrgs, parseStoreText, readStore, TEAM_NAME_RE } from "../lib/settings/stores.ts";
import type { ApplyContext } from "../lib/setup/apply.ts";
import { envelope } from "../lib/setup/contract.ts";
import * as out from "../lib/ui/out.ts";
import type { Block, RenderStatus } from "../lib/ui/protocol.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { warn } from "../lib/ui/warn.ts";
import { UserActionableError, exitUserError, logFailureDetail } from "../lib/errors.ts";
import { scopeHeldSentence } from "../lib/team/signing/org-writes.ts";
import { scopeName } from "../lib/team/signing/commit-signed.ts";
import { signingStatus, type Clears, type HeldReason, type SigningStatus } from "../lib/team/signing/status.ts";
import type { Outcome as SigningOutcome, ScopeId } from "../lib/team/signing/types.ts";
import { createRealProbes, readStdinJson, type Probes } from "../lib/setup/probes.ts";
import { discoverOrgs, readTeamSnapshot, stripUserinfo, type SettingsReader } from "../lib/setup/team-settings.ts";
import { forgeLogin } from "../lib/team/forge.ts";
import { addTeam, type AddTeamSeams } from "../lib/team/add.ts";
import { setSetting } from "../lib/settings/write.ts";
import { loadStepSource, resolvePluginRoots } from "../lib/skills/sources.ts";
import { createTeam, type CreateTeamOpts } from "../lib/team/create.ts";
import { extractInviteCode } from "../lib/team/invite-crypto.ts";
import { mintInvite, realMintInviteSeams, type InviteResult, type MintInviteSeams } from "../lib/team/invite.ts";
import { readTeamLocal, updateTeamLocal } from "../lib/team/team-local.ts";
import { approvedBranches } from "../lib/team/approved-branch.ts";
import { JoinKeyExchangeError, JoinPeeringStoreError, joinDryRun, joinRedeem, realJoinRedeemSeams, type JoinRedeemSeams, type JoinResult } from "../lib/team/join.ts";
import { adminSecretsRowSafe, ADMIN_SECRETS_SYNC_STEPS } from "../lib/setup/validators/admin-secrets.ts";
import type { Row } from "../lib/setup/contract.ts";
import { syncAdminSecrets, type AdminSecretsResult, type TokenOutcome } from "../lib/team/admin-secrets.ts";
import { canonicalHandle, readPeeredBoards, realReadAdminSecret, realReadLocalSecret, type ReadAdminSecret, type ReadLocalSecret } from "../lib/team/board-peers.ts";
import { boardEnvValue } from "../lib/team/board-token.ts";
import { MembersKeyError, MembersSyncAbortedError, membersAddToTeam, membersDropFromTeam, membersRemove, membersSetTeams, membersSync, realMembersSeams, teamRemote, type BoardPeeringOutcome, type MembersSeams, type MembersRemoveResult, type MembersSyncResult } from "../lib/team/members.ts";
import { sendAnnouncement } from "../lib/team/announce.ts";
import { realSealedText } from "../lib/team/sealed-text.ts";
import { peerOwnBoard, realPeerSeams, type PeerResult, type PeerSeams } from "../lib/team/peer.ts";
import { publishTeam } from "../lib/team/publish.ts";
import { disableSupport, enableSupport, type EnableDeps } from "../lib/support/enable.ts";
import { ensureSupportKey, readSupportKeys } from "../lib/support/org-key.ts";
import { renameOrg, type ConvergeOutcome, type RenameResult, type RenameSeams } from "../lib/team/rename.ts";
import { writeGeneratedMarketplace } from "../lib/setup/generated-marketplace.ts";
import { commitPendingPackShares, droppedShareBlocks, droppedShares, packShareBlocks, rememberPackShare, sharePack } from "../lib/team/share-pack.ts";
import { storedForgeToken } from "../lib/team/stored-forge-token.ts";
import { createRelayClient } from "../lib/team/relay-client.ts";
import { readInviteStatuses, type InviteStatusResult } from "../lib/team/invite-status.ts";
import { withoutUrls } from "../lib/team/redact.ts";
import { logCliEvent } from "../lib/cli-logger.ts";
import { checkedOutBranch } from "../lib/team/org-branch.ts";
import { useBranch, type BranchUse } from "../lib/team/trial-branch.ts";
import { isOrgToken, switchboardUrl } from "../packages/rt-client/src/switchboard.ts";
import type { CommandContext } from "../lib/command-tree.ts";
import { daemonQuery } from "../lib/daemon-client.ts";
import type { TeamSnapshotEntry } from "../lib/daemon/team-snapshots.ts";
import type { PendingEntry } from "../lib/daemon/team-pending.ts";
import { clampPullIntervalSec } from "../lib/daemon/snapshot-interval.ts";
import type { PullHold } from "../lib/team/org-layout.ts";

export { teamKeysRegister, teamKeysReset, teamKeysStatus } from "./team-keys.ts";
export { teamReview } from "./team-review.ts";
export { teamAnchorAccept, teamAnchorIssue } from "./team-anchor.ts";
export { teamRecover } from "./team-recover.ts";
export { teamPinRoot } from "./team-pin-root.ts";
export { teamAdopt } from "./team-adopt.ts";

export interface TeamDeps {
  useTeamSeams?: UseTeamSeams;
  /** Re-links the shared Claude rules after a team switch; the real deps run reconcileClaudeRules. */
  claudeRules?: (p: Probes) => Promise<unknown>;
  secrets?: SecretsSeams;
  secretPresence?: SecretPresence;
  /** Tests must resolve a fixture executable instead of the installed app. */
  deckPath?: (p: Probes) => string | null;
  selectTeam?: (choices: string[]) => Promise<string | null>;
  mintInvite?: typeof mintInvite;
  addTeamSeams?: AddTeamSeams;
  membersSeams?: MembersSeams;
  probes: Probes;
  /** The --json envelope line only; human text goes through lib/ui/out.ts. */
  print: (s: string) => void;
  exit?: (code: number) => never;
  ageKeySeam?: AgeKeySeam;
  /** `json` gates the interactive TTY prompt: a machine caller must never block waiting on a terminal that isn't there. */
  readCode?: (json: boolean) => Promise<string>;
  /** Overrides `joinRedeem`'s `read`/`readAdminSecret`/`forgeLogin`/`warn` seams, real by default, so a test never has to rely on the isolated test HOME happening to lack an org switchboard token. */
  joinRedeemSeams?: Partial<JoinRedeemSeams>;
  /** Overrides `mintInvite`'s seams; real by default. */
  mintInviteSeams?: Partial<MintInviteSeams>;
  /** Overrides `teamStatus`'s `board.title`/`mattstack.roster` reads; real by default, so a test never has to seed a real settings store just to check envelope shape. */
  statusRead?: SettingsReader;
  /** The forge token rt holds for a remote's host, the real store by default. */
  forgeToken?: typeof storedForgeToken;
  /** The org layout `rt team create` writes; ORG_LAYOUT, so signed, by default. A test of an unsigned org sets it. */
  createLayout?: number;
  /** The daemon round trip `teamPull`/`teamStatus` use for the team-snapshot verbs (`team:pull`, `team:snapshot-status`); real `daemonQuery` by default. */
  daemon?: (cmd: string, payload: unknown, timeoutMs?: number) => Promise<unknown>;
  /** The rt-ui confirm, seamed so a test never spawns the helper. */
  confirm?: (message: string) => Promise<boolean>;
  /** The TTY gate, seamed for the same reason. */
  interactive?: () => boolean;
  /** An rt-scope secret (the switchboard tokens `teamStatus`, `teamPeer` and `members remove` read); real store by default. */
  readLocalSecret?: ReadLocalSecret;
  /** The org's admin-only secrets reader (`teamStatus`, `teamPeer`, `members remove`); real by default. */
  readAdminSecret?: ReadAdminSecret;
  /** All of stdin, for `rt team admin-secrets --token-stdin`; real stdin by default. */
  readStdin?: () => Promise<string>;
  /** Overrides `peerOwnBoard`'s seams; real by default, with `readLocalSecret` above as its secret reader. */
  peerSeams?: Partial<PeerSeams>;
  /** Overrides `renameOrg`'s seams; real by default. */
  renameSeams?: Partial<RenameSeams>;
  /** The forge reads and writes `rt team forge-access` makes; real by default. */
  forgeAccessSeams?: ForgeAccessSeams;
  /** The org support key `rt team support` makes and reads; real by default. */
  supportKeys?: { ensure: typeof ensureSupportKey; read: typeof readSupportKeys };
  /** The announcement send, seamed so a test never reaches the switchboard; real by default. */
  announce?: typeof sendAnnouncement;
  /** The open invites and their states for `teamStatus`; real relay and clock by default. */
  inviteStatuses?: (slug: string, roster: { username: string; teams?: string[] }[]) => Promise<InviteStatusResult>;
  /** The `org.admin-secrets` setup row for `teamStatus`; real by default, read only for an org owner or admin. */
  adminSecretsState?: (slug: string) => Promise<Row | null>;
  /** How long `teamStatus` waits on `adminSecretsState` before reading unknown. */
  adminSecretsTimeoutMs?: number;
}

export type AdminSecretsState = "current" | "needs-sync" | "needs-you" | "not-this-mac" | "unknown";

export interface AdminSecretsStatus {
  state: AdminSecretsState;
  detail: string | null;
}

function isPlainSync(action: Row["action"]): boolean {
  return JSON.stringify(action) === JSON.stringify(ADMIN_SECRETS_SYNC_STEPS);
}

export function adminSecretsStatusFrom(r: Row | null): AdminSecretsStatus {
  if (r === null) return { state: "current", detail: null };
  if (r.status === "needs-you") return { state: isPlainSync(r.action) ? "needs-sync" : "needs-you", detail: r.detail };
  if (r.status === "skipped") return { state: "not-this-mac", detail: r.detail };
  if (r.status === "error") return { state: "unknown", detail: r.detail };
  return { state: "current", detail: null };
}

async function realAdminSecretsRow(deps: TeamDeps, slug: string, deadlineAt: number): Promise<Row | null> {
  const { realSecretPresence } = await import("../lib/setup/plan.ts");
  return adminSecretsRowSafe(deps.probes, slug, deps.secretPresence ?? realSecretPresence({ deadlineAt }));
}

const ADMIN_SECRETS_TIMEOUT_MS = 5_000;

/** Bounded so a slow keychain or sops read never stalls a status read the console polls: the real check's children are killed at the same deadline, so none outlives it. */
async function readAdminSecretsStatus(deps: TeamDeps, slug: string): Promise<AdminSecretsStatus> {
  const timeoutMs = deps.adminSecretsTimeoutMs ?? ADMIN_SECRETS_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<AdminSecretsStatus>((resolve) => {
    timer = setTimeout(() => resolve({ state: "unknown", detail: "The admin secrets check took too long" }), timeoutMs);
  });
  const check = (async (): Promise<AdminSecretsStatus> => {
    try {
      return adminSecretsStatusFrom(await (deps.adminSecretsState ?? ((s: string) => realAdminSecretsRow(deps, s, deadlineAt)))(slug));
    } catch (err) {
      return { state: "unknown", detail: err instanceof Error ? err.message : String(err) };
    }
  })();
  try {
    return await Promise.race([check, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const ADMIN_SECRETS_KV: Record<Exclude<AdminSecretsState, "current">, { value: string; hint: (detail: string | null, slug: string) => string | undefined }> = {
  "needs-sync": { value: "needs updating", hint: (_detail, slug) => `rt team admin-secrets --team ${slug} locks them to the current owners and admins` },
  "needs-you": { value: "needs you", hint: (detail) => detail ?? undefined },
  "not-this-mac": { value: "not this Mac", hint: (detail) => detail ?? undefined },
  unknown: { value: "unknown", hint: (detail) => detail ?? undefined },
};

async function defaultReadCode(json: boolean): Promise<string> {
  if (!json && process.stdin.isTTY) {
    const raw = await promptSecret("Invite code");
    return extractInviteCode(raw) ?? raw;
  }
  const parsed = await readStdinJson<{ code?: string }>();
  if (!parsed?.code) {
    throw new UserActionableError("usage", 'pass the invite code on stdin as {"code": "..."}');
  }
  const raw = parsed.code;
  return extractInviteCode(raw) ?? raw;
}

export function realTeamDeps(): TeamDeps {
  return {
    probes: createRealProbes(),
    print: (s) => out.payload(`${s}\n`),
    exit: process.exit,
    ageKeySeam: createRealAgeKeySeam(),
    readCode: defaultReadCode,
    claudeRules: async (p) => (await import("../lib/claude-rules/reconcile.ts")).reconcileClaudeRules(p),
  };
}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * `--key`-only: also accepts `--key=age1...`, unlike every other flag in
 * this file (a repo-wide `flagValue` gap, out of scope to fix generally
 * here). `--key` is the one flag whose wrong fallback has security
 * consequences: an unrecognized `--key=...` token would otherwise vanish
 * silently and `membersRemove` would fall back to whatever key the roster
 * happens to record, which is exactly the substitution an operator typing
 * `--key=` to be explicit is trying to rule out.
 */
function keyFlagValue(args: string[]): string | undefined {
  const inline = args.find((a) => a.startsWith("--key="));
  return inline ? inline.slice("--key=".length) : flagValue(args, "--key");
}

/** Strips every recognized flag (and its value) so what's left is positional, and an unrecognized token stays visible instead of silently vanishing. */
function positional(args: string[], valueFlags: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valueFlags.includes(a)) {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    result.push(a);
  }
  return result;
}

/** `--json` gets the same exit-2 envelope a real failure gets; a person gets the question and the command. */
function usageError(deps: TeamDeps, json: boolean, title: string, usage: string): never {
  if (json) exitUserError(new UserActionableError("usage", `usage: ${usage}`), true, deps.print);
  out.fail(usageFailure(title, usage));
  process.exit(2);
}

/** rt declining by policy rather than failing: a person reads a refused line, never a failure block. */
const REFUSAL_CODES = new Set([
  "members-remove-owner",
  "team-push-skipped",
  "not-on-team",
  "team-pull-only",
  "not-rt-created",
  "team-already-set-up",
  "code-on-argv",
  "own-key-removal-refused",
  "team-exists",
  "team-remote-mismatch",
  "org-first-team-set",
  "invite-off-main",
  "org-detached",
  "peer-needs-admin",
  "not-org-token",
  "announce-not-admin",
  "board-registered-elsewhere",
  "bad-org-name",
  "rename-not-admin",
  "rename-same-name",
  "rename-name-taken",
  "org-not-converged",
  "org-uncommitted",
  "org-behind",
  "invite-stale",
  "invite-no-data-branch",
  "org-store-malformed",
  "trial-branch-admin-only",
  "trial-branch-not-moved",
  "trial-branch-held",
  "trial-branch-no-org-data",
  "forge-access-off",
  "restore-not-admin",
  "restore-no-data-branch",
  "restore-not-needed",
  "restore-no-copy",
  "restore-behind",
]);

/** The checked-out branch, shown unless it is the org's own; a recorded trial reads as one, anything else as off the org's branch. */
function branchRow(branch: string | null, homeBranch: string, trialBranch: string | undefined): Block[] {
  if (branch === null || branch === homeBranch) return [];
  if (branch === trialBranch) return [out.kv("branch", branch, `a trial; the org's data is on ${homeBranch}`)];
  return [out.kv("branch", branch, `this Mac reads and publishes this branch, not ${homeBranch}`)];
}

/** `--json` and every non-refusal take exitUserError's route, so the envelope and the exit code never depend on the code. */
function exitTeamError(err: UserActionableError, json: boolean, deps: TeamDeps): never {
  if (json || !REFUSAL_CODES.has(err.code)) exitUserError(err, json, deps.print);
  logFailureDetail(err);
  out.note(
    out.line("refused", err.message),
    ...(err.why ? [out.callout("why", err.why)] : []),
    ...(err.next ? [out.callout("next", err.thenRun ? ["Run ", out.cmd(err.next), ", then ", out.cmd(err.thenRun)] : out.cmd(err.next))] : []),
  );
  process.exit(2);
}

/**
 * A pushed pack installs only once this Mac's generated marketplace lists it,
 * and a plain `rt setup update` stops at "already current" on a release Mac,
 * so a throw or a skip names the forced update.
 */
async function rewriteGeneratedMarketplace(p: Probes, org: string, title: string): Promise<void> {
  let reason: string;
  try {
    const written = await writeGeneratedMarketplace(p, org);
    // A held org scope is the org.trust row's to report; rewriting cannot clear it.
    if (!written.skipped || written.held) return;
    reason = written.skipped;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  warn("team", `generated marketplace for ${org}: ${reason}`, {
    context: { org },
    show: { title, hint: "rt setup update --force writes it", next: out.cmd("rt setup update --force") },
  });
}

export async function teamAdd(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const team = positional(args, ["--owner", "--team"])[0];
  const owners = (flagValue(args, "--owner") ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (!team || owners.length === 0) {
    usageError(deps, json, "Name the new team and who owns it", "rt team add <team> --owner <username>[,<username>] [--json]");
  }
  try {
    const org = resolveTeamSlug(args, "team add");
    const result = addTeam(deps.probes, { org, team, owners }, deps.addTeamSeams ?? realAddTeamSeams());
    const sharePaths = [`mattstack/teams/${team}`, ".claude-plugin/marketplace.json"];
    rememberPackShare(deps.probes, org, team, sharePaths);
    const published = await sharePack(deps.probes, org, team, sharePaths, deps.forgeToken ?? storedForgeToken);
    if (published.pushed) await rewriteGeneratedMarketplace(deps.probes, org, `The ${team} team is added, but rt could not update this Mac's team marketplace`);
    if (json) {
      deps.print(JSON.stringify(envelope({ ...result, published })));
      return;
    }
    out.print(
      out.line("done", `Added the ${team} team`, `owned by ${owners.join(", ")}`),
      ...packShareBlocks(team, published),
      out.callout("next", [`Put people on it with `, out.cmd(`rt team members set <username> --teams ${team}`)]),
    );
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

function realAddTeamSeams(): AddTeamSeams {
  return {
    writeOrgSetting: (key, value) => setSetting(key, value, "org"),
    engineDescription: (engine) => {
      try { return loadStepSource(engine, resolvePluginRoots()).description; }
      catch { return null; }
    },
  };
}

const CREATE_USAGE = "rt team create <name> [--first-team <name>] (--remote <url> | --create-repo <owner> | --forge <github|gitlab> --group <namespace> [--host <host>]) [--others] [--json]";
const FORGE_CREATE_USAGE = "rt team create <name> --forge <github|gitlab> --group <namespace> [--host <host>] [--others] [--json]";
const DEFAULT_FORGE_HOST = { github: "github.com", gitlab: "gitlab.com" } as const;

function forgeRepoArgs(args: string[], json: boolean, deps: TeamDeps): CreateTeamOpts["forgeRepo"] {
  if (!args.includes("--forge")) return undefined;
  const provider = flagValue(args, "--forge");
  if (provider !== "github" && provider !== "gitlab") usageError(deps, json, "Pick where the team's repo goes: github or gitlab", FORGE_CREATE_USAGE);
  const host = flagValue(args, "--host");
  if (provider === "github" && host !== undefined && host !== DEFAULT_FORGE_HOST.github) usageError(deps, json, "A GitHub team repo lives on github.com, so leave out --host", FORGE_CREATE_USAGE);
  const namespace = flagValue(args, "--group");
  if (!namespace || namespace.startsWith("--")) usageError(deps, json, "Which group or account should the team repo go in?", FORGE_CREATE_USAGE);
  return { provider, host: host ?? DEFAULT_FORGE_HOST[provider], namespace };
}

export async function teamCreate(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const others = args.includes("--others");
  const remote = flagValue(args, "--remote") ?? null;
  const createRepoOwner = flagValue(args, "--create-repo");
  const firstTeam = flagValue(args, "--first-team");
  let name = positional(args, ["--remote", "--create-repo", "--first-team", "--forge", "--group", "--host"])[0];
  const forgeRepo = forgeRepoArgs(args, json, deps);

  if (!name) {
    if (process.stdin.isTTY && !json && !process.env.RT_BATCH) {
      const { textInput } = await import("../lib/rt-render.ts");
      name = await textInput({ message: "Team name", placeholder: "Platform Team" });
      if (!name) process.exit(0);
    } else {
      usageError(deps, json, "What should the team be called?", CREATE_USAGE);
    }
  }

  try {
    const result = await createTeam(deps.probes, { name, remote, createRepoOwner, others, firstTeam, ...(forgeRepo ? { forgeRepo } : {}) }, deps.ageKeySeam, { forgeLogin, forgeToken: deps.forgeToken ?? storedForgeToken, ...(deps.createLayout === undefined ? {} : { layout: deps.createLayout }) });
    const peered = result.created ? await autoPeer(deps, result.slug) : null;
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(
      result.created
        ? out.line("done", `Created the ${result.slug} org`, result.remote)
        : out.line("skipped", `The ${result.slug} org is already set up`, result.remote),
      ...(result.rolesDeferred ? [out.callout("next", "Connect your forge account in Setup so rt can make you this org's admin")] : []),
      ...(result.keyUnregistered === undefined ? [] : keyNotOnForgeBlocks(result.keyUnregistered)),
      ...(peered === "needs-org-token" ? NEEDS_ORG_TOKEN_BLOCKS() : peered ? peerBlocks(peered) : []),
    );
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/** Every Mac checks the org's signatures against the keys the forge lists, the creator's own Macs included. */
export function keyNotOnForgeBlocks(why: string): Block[] {
  return [
    out.callout("why", `Your signing key is not on your forge account yet: ${why}. Until it is, your own Macs hold the changes it signs.`),
    out.callout("next", ["Add it with ", out.cmd("rt team keys register")]),
  ];
}

function peerSeamsFor(deps: TeamDeps): PeerSeams {
  return {
    ...realPeerSeams(),
    ...(deps.readLocalSecret ? { readLocalSecret: deps.readLocalSecret } : {}),
    ...(deps.readAdminSecret ? { readAdminSecret: deps.readAdminSecret } : {}),
    ...deps.peerSeams,
  };
}

const NEEDS_ORG_TOKEN_BLOCKS = (): Block[] => [
  out.line("pending", "Your board connects once the relay operator gives this org its switchboard token"),
  out.callout("next", out.cmd("rt team admin-secrets --token-stdin")),
  out.callout("next", out.cmd("rt team peer")),
];

/** A creator holding the org's switchboard token gets their board connected with the org; anything that goes wrong is a warning, never a failed create. */
async function autoPeer(deps: TeamDeps, slug: string): Promise<PeerResult | "needs-org-token" | null> {
  try {
    return await peerOwnBoard(deps.probes, slug, { rotate: false }, peerSeamsFor(deps));
  } catch (err) {
    if (err instanceof UserActionableError && err.code === "peer-needs-admin") return "needs-org-token";
    const message = err instanceof Error ? err.message : String(err);
    const title = "The org is ready, but rt could not connect your board";
    // rt team peer would hit the same 409, so only the relay operator can clear it.
    if (err instanceof UserActionableError && err.code === "username-taken") {
      warn("team", `board peering after create: ${message}`, { show: { title, hint: err.why ? `${message}. ${err.why}` : message } });
      return null;
    }
    const why = err instanceof UserActionableError ? err.why : undefined;
    const next = err instanceof UserActionableError && err.next ? err.next : "rt team peer";
    warn("team", `board peering after create: ${message}`, { show: { title, hint: why, next: out.cmd(next) } });
    return null;
  }
}

export function peerBlocks(result: PeerResult): Block[] {
  return [
    result.outcome === "connected"
      ? out.line("done", "Connected your board to the switchboard", result.username)
      : out.line("skipped", "Your board is already connected to the switchboard", result.username),
    ...(result.outcome === "connected" && result.boardEnvOverrides
      ? [out.callout("fix", "Your board's .env sets its own SWITCHBOARD_TOKEN, which the board reads first. Remove that line so the board uses this one.")]
      : []),
  ];
}

export async function teamPeer(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const slug = resolveTeamSlug(args, "team peer");
    const result = await peerOwnBoard(deps.probes, slug, { rotate: args.includes("--rotate") }, peerSeamsFor(deps));
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(...peerBlocks(result));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

const ANNOUNCE_USAGE = 'rt team announce "<title>" --message "<text>" [--team <org>] [--json]';

/** A send reaches the whole org with no recall, so the title must come first, and any token that is not the title, `--message`, `--team` or `--json` is refused rather than dropped. */
function announceArgsAreClean(args: string[]): boolean {
  let positionals = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--message" || a === "--team") {
      const value = args[++i];
      if (a === "--message" && (value === "--team" || value === "--json")) return false;
      continue;
    }
    if (a === "--json") continue;
    if (a.startsWith("--")) return false;
    positionals++;
  }
  return positionals === 0 || (positionals === 1 && !args[0]!.startsWith("--"));
}

export async function teamAnnounce(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  if (!announceArgsAreClean(args)) usageError(deps, json, "Put the title first, quote the title and the message, and use only the flags below.", ANNOUNCE_USAGE);
  const title = positional(args, ["--message", "--team"])[0];
  const message = flagValue(args, "--message");
  if (!title) usageError(deps, json, "What should the announcement's title be?", ANNOUNCE_USAGE);
  if (!message) usageError(deps, json, "What should the announcement say?", ANNOUNCE_USAGE);
  try {
    const slug = resolveTeamSlug(args, "team announce");
    const result = await (deps.announce ?? sendAnnouncement)(deps.probes, slug, { title, message }, {
      readLocalSecret: deps.readLocalSecret ?? realReadLocalSecret,
      sealedText: realSealedText(slug),
    });
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(
      result.delivered > 0
        ? out.line("done", `Queued for ${result.delivered} ${result.delivered === 1 ? "board" : "boards"}`, "people see it within a minute if their board is running")
        : out.line("needs-you", "Nobody will get this", "no other boards are connected"),
    );
    if (result.delivered > 0 && result.unreadable > 0) {
      out.print(out.line("pending", `${result.unreadable} ${result.unreadable === 1 ? "person" : "people"} cannot read it yet`, "they have no key on the org's roster"));
    }
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

const TOKEN_BLOCKS: Record<TokenOutcome, (fromStdin: boolean) => Block[]> = {
  seeded: () => [out.line("done", "Shared the org's switchboard token with them")],
  replaced: () => [out.line("done", "Replaced the org's switchboard token they share")],
  differs: (fromStdin) => [
    out.line("needs-you", "The org already shares a different switchboard token", "keep theirs unless yours is the newer one"),
    out.callout("next", out.cmd(fromStdin ? "rt team admin-secrets --token-stdin --replace-token" : "rt team admin-secrets --replace-token")),
  ],
  operator: () => [
    out.line("refused", "This Mac's switchboard token is the relay operator's, so rt did not share it"),
    out.callout("next", ["Ask the relay operator for your org's token, then run ", out.cmd("rt team admin-secrets --token-stdin")]),
  ],
  kept: () => [],
  none: () => [],
};

export function adminSecretsBlocks(result: AdminSecretsResult, opts: { fromStdin?: boolean } = {}): Block[] {
  const tokenBlocks = TOKEN_BLOCKS[result.token](opts.fromStdin === true);
  if (result.state === "unused") {
    return [out.line("skipped", "This org keeps no admin-only secrets yet", "this Mac holds no org switchboard token to share"), ...tokenBlocks];
  }
  const who = result.holders.join(", ");
  const relocked = result.added.length > 0 || result.removed.length > 0;
  return [
    relocked
      ? out.line("done", "Locked the admin-only secrets to the org's owners and admins", who)
      : out.line("skipped", "The admin-only secrets already open for exactly the org's owners and admins", who),
    ...tokenBlocks,
    ...(result.withoutKey.length > 0 ? [out.callout("note", `${result.withoutKey.join(", ")} cannot open them yet: the roster has no age key for them.`)] : []),
    ...(result.removed.length > 0
      ? [out.callout("note", ["Anyone taken off keeps any value they already opened. Ask the relay operator to change the org's switchboard token, then share the new one with ", out.cmd("rt team admin-secrets --token-stdin --replace-token")])]
      : []),
  ];
}

/** Trimmed, since a paste carries a newline. A token the relay does not accept never reaches the file, so a typo cannot replace a working token. */
async function orgTokenFromStdin(deps: TeamDeps): Promise<string> {
  const token = (await (deps.readStdin ?? (() => new Response(Bun.stdin.stream()).text()))()).trim();
  if (!isOrgToken(token)) {
    throw new UserActionableError("not-org-token", "That is not an org switchboard token", {}, {
      why: "Org tokens start with sbo_. The relay operator's own token is never shared.",
    });
  }
  const res = await deps.probes.fetch(`${switchboardUrl(deps.probes.env)}/boards`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 0) throw new UserActionableError("switchboard-unreachable", "rt could not reach the switchboard", {}, { why: "Nothing was changed." });
  if (res.status !== 200) {
    throw new UserActionableError("org-token-rejected", "The switchboard did not accept that token", {}, { why: "Nothing was changed. Check the token with the relay operator." });
  }
  return token;
}

/** Read raw, so an operator token is seen and named rather than skipped. On a Mac with two org clones a token kept here could be either org's, so none is read. */
async function tokenKeptOnThisMac(deps: TeamDeps): Promise<string | null> {
  const p = deps.probes;
  if (discoverOrgs(p).length !== 1) return null;
  return (
    p.env.SWITCHBOARD_ADMIN_TOKEN ||
    boardEnvValue(p, "SWITCHBOARD_ADMIN_TOKEN") ||
    (await (deps.readLocalSecret ?? realReadLocalSecret)("switchboardAdminToken").catch(() => null))
  );
}

export async function teamAdminSecrets(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const fromStdin = args.includes("--token-stdin");
  try {
    const slug = resolveTeamSlug(args, "team admin-secrets");
    const token = fromStdin ? await orgTokenFromStdin(deps) : await tokenKeptOnThisMac(deps);
    const orgStore = (deps.membersSeams ?? realMembersSeams()).readTeamStore(slug);
    const result = await syncAdminSecrets(deps.probes, slug, orgStore, deps.secrets ?? createRealTeamSecretsSeams(slug), {
      token,
      replaceToken: args.includes("--replace-token"),
    });
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(...adminSecretsBlocks(result, { fromStdin }));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/** `--team` omitted falls back to the one org clone on this Mac. */
function resolveTeamSlug(args: string[], verb: string): string {
  const explicit = flagValue(args, "--team");
  if (explicit) return explicit;

  const orgs = listOrgs();
  if (orgs.length === 0) {
    throw new UserActionableError("no-team", "This Mac has no team yet", {}, { next: "rt team create" });
  }
  if (orgs.length > 1) {
    throw new UserActionableError("ambiguous-team", `This Mac has more than one team: ${orgs.join(", ")}`, {}, { next: `rt ${verb} --team <slug>` });
  }
  return orgs[0]!;
}

const PULL_TIMEOUT_MS = 180_000;

const PULL_COPY: Record<string, { status: RenderStatus; title: (slug: string) => string }> = {
  "up-to-date": { status: "done", title: (slug) => `The ${slug} team is already up to date` },
  "fast-forwarded": { status: "done", title: (slug) => `Pulled the ${slug} team` },
  rebased: { status: "done", title: (slug) => `Pulled the ${slug} team` },
  reset: { status: "done", title: (slug) => `Pulled the ${slug} team, replacing commits its history rewrite left behind` },
  conflict: { status: "needs-you", title: (slug) => `The ${slug} team has changes that clash with yours` },
  skipped: { status: "skipped", title: (slug) => `Skipped pulling the ${slug} team` },
  moved: { status: "done", title: (slug) => `Moved the ${slug} team to its new branch` },
};

const HELD_COPY = { status: "needs-you" as RenderStatus, title: (slug: string) => `The ${slug} team pull is waiting on you` };
const SIGNING_HELD_COPY = { status: "needs-you" as RenderStatus, title: (slug: string) => `The ${slug} team pull is waiting` };

export async function teamPull(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const slug = resolveTeamSlug(args, "team pull");
    const call = deps.daemon ?? daemonQuery;
    // A pull is a network fetch plus a rebase; the client default (2s, sized
    // for status reads) aborts mid-pull and reports an unreachable daemon for
    // a pull that then succeeds.
    const res = (await call("team:pull", { slug }, PULL_TIMEOUT_MS)) as
      | { ok: boolean; data?: { outcome: string; detail: string | null; hold?: PullHold; needsYou?: true; signingHeld?: true; scopesHeld?: { scope: ScopeId; kind: SigningOutcome["kind"] }[] }; error?: string; failure?: { code: string; message: string } }
      | null;
    if (!res) {
      throw new UserActionableError("daemon-unreachable", "The rt daemon is not running", {}, {
        why: "It pulls team changes for you. You can also pull with git in the team's folder.",
        next: "rt daemon start",
      });
    }
    if (!res.ok || !res.data) {
      throw new UserActionableError(res.failure?.code ?? "team-pull-failed", res.failure?.message ?? res.error ?? "team pull failed");
    }
    if (json) {
      const { outcome, detail, hold, scopesHeld } = res.data;
      deps.print(JSON.stringify(envelope({ slug, outcome, detail, ...(hold ? { hold } : {}), ...(scopesHeld && scopesHeld.length > 0 ? { scopesHeld } : {}) })));
      return;
    }
    const { outcome, hold } = res.data;
    // A newer layout waits on an app update, a held move on the person's own changes; a move rt makes itself stays a skip.
    const copy = res.data.signingHeld === true ? SIGNING_HELD_COPY : res.data.needsYou === true || (hold !== undefined && "layout" in hold) ? HELD_COPY : PULL_COPY[outcome];
    const heldLines = (res.data.scopesHeld ?? []).map((s) => out.line("pending", scopeHeldSentence(s.scope, s.kind)));
    if (copy) {
      out.print(out.line(copy.status, copy.title(slug), res.data.detail ?? undefined), ...heldLines);
    } else {
      const hint = res.data.detail ? `outcome: ${outcome}, ${res.data.detail}` : `outcome: ${outcome}`;
      out.print(out.line("warn", `The ${slug} team pull ended in a way rt does not recognize`, hint));
    }
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

const PUSH_SKIPPED_COPY: Record<string, (slug: string) => string> = {
  conflict: (slug) => `Your copy of the ${slug} org has changes that clash with origin, so rt is not pushing until they are sorted out`,
  "layout-hold": (slug) => `Your copy of the ${slug} org is waiting on an app update, so rt is not pushing yet`,
  deferred: () => "git did not answer, so rt will try the push again at its next round",
  disabled: () => "Team snapshots are turned off on this Mac",
  "no-remote": (slug) => `Your copy of the ${slug} org has no origin remote, so there is nowhere to push`,
};

export async function teamPush(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const slug = resolveTeamSlug(args, "team push");
    const call = deps.daemon ?? daemonQuery;
    const res = (await call("team:snapshot-run", { slug }, PULL_TIMEOUT_MS)) as
      | { ok: boolean; data?: { committed: boolean; pushed: boolean; error: string | null; skipped: string | null }; error?: string; failure?: { code: string; message: string } }
      | null;
    if (!res) {
      throw new UserActionableError("daemon-unreachable", "The rt daemon is not running", {}, {
        why: "It pushes your org and team settings changes. You can also push with git in the org's folder.",
        next: "rt daemon start",
      });
    }
    if (!res.ok || !res.data) {
      throw new UserActionableError(res.failure?.code ?? "team-push-failed", res.failure?.message ?? res.error ?? "team push failed");
    }
    const { committed, pushed, error, skipped } = res.data;
    if (!pushed) {
      if (error !== null) throw new UserActionableError("team-push-failed", `The push to the ${slug} org repo failed`, { slug, detail: error }, { log: error });
      const reason = skipped ?? "unknown";
      throw new UserActionableError("team-push-skipped", PUSH_SKIPPED_COPY[reason]?.(slug) ?? `rt did not push your ${slug} settings changes (${reason})`, { slug, skipped: reason });
    }
    if (json) {
      deps.print(JSON.stringify(envelope({ slug, committed, pushed, error, skipped })));
      return;
    }
    out.print(out.line("done", `Pushed your ${slug} settings changes`));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/** A step's log lines go to the CLI log under `module`; every other event is the step engine's, which these callers do not run. */
async function applyContextFor(deps: TeamDeps, module: string): Promise<ApplyContext> {
  const { createApplyContext } = await import("../lib/setup/apply.ts");
  const { createRealSecretsExecSeam } = await import("../lib/secrets/store.ts");
  const { realSecretPresence } = await import("../lib/setup/plan.ts");
  return createApplyContext({
    probes: deps.probes,
    emit: (ev) => {
      if (ev.event === "log") logCliEvent("debug", module, withoutUrls(ev.line));
    },
    secrets: deps.secrets ?? { ageKeySeam: deps.ageKeySeam ?? createRealAgeKeySeam(), execSeam: createRealSecretsExecSeam() },
    relay: createRelayClient(deps.probes.fetch, switchboardUrl(deps.probes.env)),
    secretPresence: deps.secretPresence ?? realSecretPresence(),
    flags: { nonInteractive: true, teamOfOne: false, ci: false, update: true },
  });
}

async function convergeHere(deps: TeamDeps): Promise<ConvergeOutcome> {
  const { convergeOrgFolder } = await import("../lib/setup/steps/org-folder.ts");
  return convergeOrgFolder(await applyContextFor(deps, "team.rename"));
}

export function renameBlocks(result: RenameResult): Block[] {
  const here = result.converged
    ? [out.line("done", `This Mac's org folder is now ${result.to}`)]
    : [
        result.convergeState === "partial"
          ? out.line("needs-you", "This Mac's org folder moved, with one step left for you", result.convergeDetail)
          : out.line("needs-you", "This Mac's org folder has not moved yet", result.convergeDetail),
        (result.convergeRemedy ? out.callout("fix", result.convergeRemedy) : out.callout("next", out.cmd("rt setup update --force"))),
      ];
  return [
    out.line("done", `Renamed your org to ${result.to}`, `was ${result.from}`),
    ...here,
    out.callout("note", ["Your teammates' Macs follow at their next update, or now with ", out.cmd("rt setup update --force")]),
  ];
}

function realRenameSeams(deps: TeamDeps): RenameSeams {
  return { forgeToken: deps.forgeToken ?? storedForgeToken, converge: () => convergeHere(deps), ...deps.renameSeams };
}

export async function teamRename(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const to = positional(args, ["--team"])[0];
  if (!to) usageError(deps, json, "What should your org be called?", "rt team rename <name> [--team <org>] [--json]");
  try {
    const from = resolveTeamSlug(args, "team rename");
    const result = await renameOrg(deps.probes, from, to, realRenameSeams(deps));
    if (json) {
      const converge = result.converged
        ? {}
        : {
            converge: {
              state: result.convergeState,
              ...(result.convergeDetail ? { detail: result.convergeDetail } : {}),
              ...(result.convergeRemedy ? { remedy: result.convergeRemedy } : {}),
            },
          };
      deps.print(JSON.stringify(envelope({ ok: true, from: result.from, to: result.to, converged: result.converged, ...converge })));
      return;
    }
    out.print(...renameBlocks(result));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export function branchUseBlocks(result: BranchUse, slug?: string): Block[] {
  const done = out.line("done", `Your copy of the org is on ${result.branch}`, result.trial ? "auto-commit runs here on this Mac only" : undefined);
  if (!result.left) return [done];
  const { branch, commits } = result.left;
  const team = slug ? ` --team ${slug}` : "";
  return [
    done,
    out.callout("note", `${commits === 1 ? "1 commit stays" : `${commits} commits stay`} on ${branch} on this Mac only. They were never pushed, so no one else has them.`),
    out.callout("next", ["To pick them up again, run ", out.cmd(`rt team branch use ${branch}${team}`)]),
  ];
}

export async function teamBranchUse(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const name = positional(args, ["--team"])[0];
  if (!name) usageError(deps, json, "Which branch should your copy of the org be on?", "rt team branch use <branch> [--team <org>] [--json]");
  try {
    const slug = resolveTeamSlug(args, "team branch use");
    const result = await useBranch(deps.probes, slug, name, { readToken: deps.forgeToken ?? storedForgeToken });
    if (json) {
      deps.print(JSON.stringify(envelope({ ok: true, slug, ...result })));
      return;
    }
    out.print(...branchUseBlocks(result, slug));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export async function teamPublish(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const remote = flagValue(args, "--remote") ?? null;

  try {
    const slug = resolveTeamSlug(args, "team publish");
    const target = remote ?? teamRemote(deps.probes, slug);
    const pending = await commitPendingPackShares(deps.probes, slug);
    if (!json && pending.skipped.length > 0) out.note(...droppedShareBlocks(pending.skipped));
    const token = target ? await (deps.forgeToken ?? storedForgeToken)(deps.probes, target) : null;
    const result = await publishTeam(deps.probes, slug, remote, { token, tokenRemote: target });
    if (result.pushed) await rewriteGeneratedMarketplace(deps.probes, slug, `Pushed the ${slug} team, but rt could not update this Mac's team marketplace`);
    if (json) {
      deps.print(JSON.stringify(envelope({ ...result, ...droppedShares(pending.skipped) })));
      return;
    }
    out.print(
      out.line("done", `Pushed the ${slug} team`, result.remote),
      ...pending.committed.map((pack) => out.line("done", `Shared the ${pack} pack with your org`)),
    );
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/**
 * The link and the message are copy blocks: a person pastes them, so they are
 * never wrapped or indented. The paste block is built by rt from the team's
 * own title; nothing an invitee controls reaches it.
 */
export function inviteBlocks(handle: string, result: InviteResult): Block[] {
  const blocks: Block[] = [out.copy(result.link, "invite link"), out.copy(result.pasteBlock, "message to send")];
  if (result.forgeAccess !== "granted") {
    blocks.push(out.line("needs-you", `${handle} cannot see the team repo yet`, `forge access: ${result.forgeAccess}`));
    if (result.manualSteps.length > 0) blocks.push(out.callout("fix", ...result.manualSteps));
  }
  return blocks;
}

function joinStatus(result: JoinResult): RenderStatus {
  if (result.access === "denied" || result.access === "no-account") return "needs-you";
  if (result.access === "deferred") return "pending";
  if (result.access !== "ok" || result.peering === "unavailable") return "warn";
  return "done";
}

export function joinBlocks(result: JoinResult): Block[] {
  return [out.line(joinStatus(result), result.message), ...(result.teams.length > 0 ? [out.kv("teams", result.teams.join(", "))] : [])];
}

export function membersSyncBlocks(result: MembersSyncResult): Block[] {
  const added = result.added.length;
  return [
    added > 0 ? out.line("done", `Added ${added} ${added === 1 ? "key" : "keys"}`) : out.line("skipped", "No new keys to add"),
    ...(result.pending.length > 0 ? [out.line("pending", "Still waiting on a reply", result.pending.join(", "))] : []),
    ...(result.reencrypted.length > 0 ? [out.line("done", "Locked the team's secrets to the new keys", result.reencrypted.join(", "))] : []),
  ];
}

const BOARD_LINES: Record<BoardPeeringOutcome, [RenderStatus, string]> = {
  revoked: ["done", "Disconnected their board"],
  "not-peered": ["skipped", "Their board was not connected"],
  "left-peered": ["needs-you", "Their board is still connected"],
  failed: ["failed", "Could not disconnect their board"],
};

function boardLine(handle: string, outcome: BoardPeeringOutcome): Block {
  const [status, title] = BOARD_LINES[outcome];
  return out.line(status, title, handle);
}

export function membersRemoveBlocks(handle: string, slug: string, result: MembersRemoveResult): Block[] {
  return [
    result.rosterRemoved
      ? out.line("done", `Removed ${handle} from the team`, `forge access: ${result.forgeAccess}`)
      : out.line("skipped", `${handle} was not on the team list`, `forge access: ${result.forgeAccess}`),
    boardLine(handle, result.boardPeering),
    ...(result.manualSteps.length > 0 ? [out.callout("fix", ...result.manualSteps)] : []),
    out.callout("note", result.residueNote),
    out.callout("next", out.cmd(`rt secrets rotate --team ${slug} <domain> <key>`)),
  ];
}

export async function teamInvite(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const handle = flagValue(args, "--handle");

  if (!handle) {
    usageError(deps, json, "Who is the invite for?", "rt team invite --handle <h> [--teams <team>[,<team>]] [--team <org>] [--require-peering] [--json]");
  }

  try {
    const slug = resolveTeamSlug(args, "team invite");

    const local = readTeamLocal(deps.probes, slug);
    if (!isOrgAdmin(roleFor(deps.probes, slug))) {
      const roles = rolesFor(deps.probes, slug);
      const ask = roles.admins.length > 0 ? roles.admins : roles.owners;
      throw new UserActionableError("team-pull-only", "Only an org admin invites", {}, {
        why: ask.length > 0 ? `Ask ${ask.join(" or ")} to invite ${handle}.` : "This org names no admins yet.",
      });
    }
    const named = (flagValue(args, "--teams") ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
    const own = activeTeamFor(deps.probes, slug).team;
    const teams = named.length > 0 ? named : own ? [own] : [];

    const gate = deps.interactive ?? (await import("../lib/ui/gate.ts")).interactive;
    if (!json && !local.rtMayManageMembership && gate()) {
      const ask = deps.confirm ?? (async (message: string) => (await import("../lib/ui/prompts.ts")).confirm({ message }));
      if (await ask(`Let mattstack manage who can reach this org's repo on the forge? It gives ${handle} read access now and follows the org's roles from then on.`)) {
        updateTeamLocal(deps.probes, slug, { rtMayManageMembership: true });
      }
    }

    const relay = createRelayClient(deps.probes.fetch, switchboardUrl(deps.probes.env));
    const result = await (deps.mintInvite ?? mintInvite)(
      deps.probes,
      relay,
      { slug, handle, teams, now: deps.probes.now(), requirePeering: args.includes("--require-peering") },
      { ...realMintInviteSeams(), ...deps.mintInviteSeams },
    );

    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }

    out.print(...inviteBlocks(handle, result));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/**
 * The permission is machine-local and never synced, so this is the only
 * non-interactive door to it. Only a Mac whose role runs the org may turn it
 * on: the forge would refuse anyone else's changes anyway.
 */
export async function teamManageMembership(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const state = positional(args, ["--team"])[0];
  if (state !== undefined && state !== "on" && state !== "off") {
    usageError(deps, json, "Choose on or off", "rt team manage-membership [on|off] [--team <slug>] [--json]");
  }

  try {
    const slug = resolveTeamSlug(args, "team manage-membership");
    const runsOrg = isOrgAdmin(roleFor(deps.probes, slug));
    if (state === "on" && !runsOrg) {
      const admins = rolesFor(deps.probes, slug).admins;
      throw new UserActionableError("team-pull-only", "Only an org admin can let mattstack manage forge access", {}, {
        why: admins.length > 0 ? `Ask ${admins.join(" or ")} to turn it on from their Mac.` : "This org names no admins yet.",
      });
    }
    const record = state === undefined ? readTeamLocal(deps.probes, slug) : updateTeamLocal(deps.probes, slug, { rtMayManageMembership: state === "on" });

    if (json) {
      deps.print(JSON.stringify(envelope({ slug, mayManage: record.rtMayManageMembership, offerable: runsOrg })));
      return;
    }
    out.print(...manageMembershipBlocks(slug, record.rtMayManageMembership, runsOrg));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export function manageMembershipBlocks(slug: string, on: boolean, runsOrg: boolean): Block[] {
  if (on) {
    return [
      out.line("done", `mattstack manages who can reach ${slug} on the forge`, "membership management is on"),
      out.callout("note", "It follows the org's roles within a few minutes, and again at each app update."),
      out.callout("next", out.cmd(`rt team forge-access --team ${slug}`)),
    ];
  }
  return [
    out.line("off", `You manage who can reach ${slug} on the forge`, "membership management is off"),
    runsOrg ? out.callout("next", out.cmd(`rt team manage-membership on --team ${slug}`)) : out.callout("note", "Only an org admin can turn this on"),
  ];
}

export interface SupportStatus {
  slug: string;
  enabled: boolean;
  host: string | null;
  hostOnRoster: boolean;
  key: "ready" | "missing" | "unreadable";
}

const SUPPORT_USAGE = "rt team support on --host <username> [--team <slug>] [--json]";

function supportEnableDeps(deps: TeamDeps): EnableDeps {
  return {
    probes: deps.probes,
    seams: deps.membersSeams ?? realMembersSeams(),
    ensureKey: (slug) => (deps.supportKeys?.ensure ?? ensureSupportKey)(slug, deps.secrets ?? createRealTeamSecretsSeams(slug)),
  };
}

export async function teamSupportOn(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const slug = resolveTeamSlug(args, "team support on");
    const given = args.find((a) => a === "--host" || a.startsWith("--host="));
    const flag = given?.startsWith("--host=") ? given.slice("--host=".length) : flagValue(args, "--host");
    const named = given === undefined ? undefined : flag === undefined || flag.startsWith("--") ? "" : flag;
    const { host } = await enableSupport(supportEnableDeps(deps), slug, "team support on", named);
    if (json) return deps.print(JSON.stringify(envelope({ slug, enabled: true, host })));
    out.print(
      out.line("done", `${host} answers support requests for ${slug}`),
      out.callout("note", `Nothing opens until ${host} turns on accepting requests on their Mac.`),
    );
  } catch (err) {
    if (err instanceof UserActionableError && err.code === "no-host") return usageError(deps, json, "Say whose Mac answers", SUPPORT_USAGE);
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export async function teamSupportOff(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const slug = resolveTeamSlug(args, "team support off");
    const { host } = disableSupport(supportEnableDeps(deps), slug, "team support off");
    if (json) return deps.print(JSON.stringify(envelope({ slug, enabled: false, host })));
    out.print(out.line("off", `Support requests are off for ${slug}`, "open chats carry on"));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export async function teamSupportStatus(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const slug = resolveTeamSlug(args, "team support status");
    const store = (deps.membersSeams ?? realMembersSeams()).readTeamStore(slug);
    const host = typeof store["support.host"] === "string" ? store["support.host"] : null;
    const status: SupportStatus = {
      slug,
      enabled: store["support.enabled"] === true,
      host,
      hostOnRoster: host !== null && readOrgRoster(slug).some((e) => canonicalHandle(e.username) === canonicalHandle(host)),
      key: await (deps.supportKeys?.read ?? readSupportKeys)(slug, deps.secrets ?? createRealTeamSecretsSeams(slug)).then(
        (keys) => (keys === null ? ("missing" as const) : ("ready" as const)),
        (err) => {
          logCliEvent("warn", "team.support", withoutUrls(err instanceof Error ? err.message : String(err)));
          return "unreadable" as const;
        },
      ),
    };
    if (json) return deps.print(JSON.stringify(envelope({ ...status })));
    out.print(...supportStatusBlocks(status));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export function supportStatusBlocks(s: SupportStatus): Block[] {
  const turnOn = out.cmd(`rt team support on --host ${s.host ?? "<username>"}`);
  if (!s.enabled) return [out.line("off", `Support requests are off for ${s.slug}`), out.callout("next", turnOn)];
  if (s.host === null) return [out.line("needs-you", `No one answers support requests for ${s.slug}`), out.callout("next", turnOn)];
  if (!s.hostOnRoster) {
    return [out.line("needs-you", `${s.host} is not in this org, so no one answers support requests`), out.callout("next", out.cmd("rt team support on --host <username>"))];
  }
  if (s.key === "missing") return [out.line("needs-you", "Support has no key yet, so no request can be sent"), out.callout("next", turnOn)];
  return [
    out.line("done", `${s.host} answers support requests for ${s.slug}`),
    ...(s.key === "unreadable" ? [out.callout("note", "This Mac cannot open the org's secrets, so it cannot send or answer one.")] : []),
  ];
}

export async function teamJoin(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const dryRun = args.includes("--dry-run");
  const extra = positional(args, ["--dry-run", "--json"]);

  try {
    if (extra.length > 0) {
      throw new UserActionableError("code-on-argv", "rt never takes an invite code as an argument", {}, {
        why: "It would land in your shell history. Run the join on its own and paste the code when it asks.",
        next: "rt team join",
      });
    }

    const code = await (deps.readCode ?? defaultReadCode)(json);
    const relay = createRelayClient(deps.probes.fetch, switchboardUrl(deps.probes.env));

    let result: JoinResult;
    if (dryRun) {
      result = await joinDryRun(deps.probes, relay, code);
    } else {
      // ageKeySeam is resolved LAST and always from TeamDeps.ageKeySeam first (the field teamCreate also uses), never
      // from realJoinRedeemSeams' own default, so a test-injected fake never lets a real redeem touch the actual keychain,
      // and never silently loses to a joinRedeemSeams override that didn't set one.
      const seams: JoinRedeemSeams = {
        ...realJoinRedeemSeams(),
        ...deps.joinRedeemSeams,
        ageKeySeam: deps.ageKeySeam ?? deps.joinRedeemSeams?.ageKeySeam ?? createRealAgeKeySeam(),
      };
      result = await joinRedeem(deps.probes, relay, createRealTeamSecretsSeams, { code }, seams);
    }

    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(...joinBlocks(result));
  } catch (err) {
    // The exit code must stay 2: the app's envelope decoder reads no other
    // code, so a different one would hide this message.
    if (err instanceof JoinKeyExchangeError) {
      const failure = new UserActionableError("age-key-unavailable", err.message, {}, {
        why: "Check that your keychain is unlocked.",
        next: "rt team join",
        ...(err.detail ? { log: err.detail } : {}),
      });
      return exitUserError(failure, json, deps.print);
    }
    if (err instanceof JoinPeeringStoreError) {
      const failure = new UserActionableError("peering-store-failed", err.message, {}, {
        why: "Set up this Mac's secrets if they are not, then join again.",
        next: "rt home init",
        ...(err.detail ? { log: err.detail } : {}),
      });
      return exitUserError(failure, json, deps.print);
    }
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/** A non-UserActionableError from the members path (a rollback error from addTeamRecipient/removeTeamRecipient, a keychain failure) already carries a complete, human-readable explanation in its own message: the user can act on it (retry, unlock), so it gets its own code and the same exit-2 envelope every other actionable failure uses, rather than falling through to a raw stack trace or an envelope the app's decoder can't reach at exit 1. */
export function membersSyncAbortedFailure(err: MembersSyncAbortedError, slug: string | null): UserActionableError {
  return new UserActionableError("members-error", err.message, {}, { why: "The keys it already added stay. Run the sync again.", next: slug ? `rt team members sync --team ${slug}` : "rt team members sync", log: err.detail });
}

function reportMembersError(err: unknown, deps: TeamDeps, json: boolean, slug: string | null): never {
  if (err instanceof UserActionableError) exitTeamError(err, json, deps);
  if (err instanceof MembersSyncAbortedError) {
    return exitUserError(membersSyncAbortedFailure(err, slug), json, deps.print);
  }
  if (err instanceof MembersKeyError) {
    return exitUserError(new UserActionableError("members-error", err.message, {}, { why: "Check that your keychain is unlocked, then try again.", log: err.detail }), json, deps.print);
  }
  const message = err instanceof Error ? err.message : String(err);
  return exitUserError(new UserActionableError("members-error", message), json, deps.print);
}

export async function teamMembersSync(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");

  let slug: string | null = null;
  try {
    slug = resolveTeamSlug(args, "team members sync");
    const relay = createRelayClient(deps.probes.fetch, switchboardUrl(deps.probes.env));
    const secrets = createRealTeamSecretsSeams(slug);
    const result = await membersSync(deps.probes, relay, secrets, slug);

    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(...membersSyncBlocks(result));
  } catch (err) {
    reportMembersError(err, deps, json, slug);
  }
}

/** Removable roster handles for the resolved team, from the same org roster `membersRemove` reads. Empty on an unresolved or ambiguous team or any read failure, so the picker falls through to the usage error an omitted handle always got. */
function rosterHandles(args: string[]): string[] {
  try {
    const members = readStore(orgSettingsPath(resolveTeamSlug(args, "team members remove"))).global["mattstack.roster"];
    if (!Array.isArray(members)) return [];
    return members
      .filter((m): m is { username: string } => m !== null && typeof m === "object" && typeof (m as { username?: unknown }).username === "string")
      .map((m) => m.username);
  } catch {
    return [];
  }
}

function readOrgRosterNames(p: Probes, slug: string): string[] {
  const file = orgStoreFile(p.home, slug);
  const raw = p.readFile(file);
  return raw === null ? [] : rosterFrom(parseStoreText(file, raw)).map((member) => member.username);
}

export async function teamMembersSet(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  let handle = positional(args, ["--teams", "--team"])[0];
  const teamsFlag = flagValue(args, "--teams");
  try {
    const slug = resolveTeamSlug(args, "team members set");
    if (!handle && process.stdin.isTTY && !json && !process.env.RT_BATCH) {
      const candidates = readOrgRosterNames(deps.probes, slug);
      if (candidates.length > 0) {
        const { filterableSelect } = await import("../lib/pick-wrappers.ts");
        const picked = await filterableSelect({ message: "Whose teams?", options: candidates.map((name) => ({ value: name, label: name })), stderr: true });
        if (!picked) process.exit(0);
        handle = picked;
      }
    }
    if (!handle || teamsFlag === undefined) {
      usageError(deps, json, "Say whose teams, and which", "rt team members set <username> --teams <team>[,<team>] [--team <org>] [--json]");
    }
    const teams = teamsFlag.split(",").map((team) => team.trim()).filter((team) => team !== "");
    const result = membersSetTeams(deps.probes, deps.membersSeams ?? realMembersSeams(), slug, handle, teams);
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(out.line("done", `${result.username} is on ${result.teams.length > 0 ? result.teams.join(", ") : "no team"}`, result.previous.length > 0 ? `was on ${result.previous.join(", ")}` : undefined));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export async function teamMembersAdd(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  let handle = positional(args, ["--to", "--team"])[0];
  const teamFlag = flagValue(args, "--to")?.trim();
  try {
    const slug = resolveTeamSlug(args, "team members add");
    if (!handle && process.stdin.isTTY && !json && !process.env.RT_BATCH) {
      const candidates = readOrgRosterNames(deps.probes, slug);
      if (candidates.length > 0) {
        const { filterableSelect } = await import("../lib/pick-wrappers.ts");
        const picked = await filterableSelect({ message: "Add which member?", options: candidates.map((name) => ({ value: name, label: name })), stderr: true });
        if (!picked) process.exit(0);
        handle = picked;
      }
    }
    if (!handle || !teamFlag) {
      usageError(deps, json, "Say who, and which team to put them on", "rt team members add <username> --to <team> [--team <org>] [--json]");
    }
    const result = membersAddToTeam(deps.probes, deps.membersSeams ?? realMembersSeams(), slug, handle, teamFlag);
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(out.line("done", `${result.username} is on ${result.teams.length > 0 ? result.teams.join(", ") : "no team"}`, result.previous.length > 0 ? `was on ${result.previous.join(", ")}` : undefined));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export async function teamMembersDrop(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  let handle = positional(args, ["--from", "--team"])[0];
  const teamFlag = flagValue(args, "--from")?.trim();
  try {
    const slug = resolveTeamSlug(args, "team members drop");
    if (!handle && process.stdin.isTTY && !json && !process.env.RT_BATCH) {
      const candidates = readOrgRosterNames(deps.probes, slug);
      if (candidates.length > 0) {
        const { filterableSelect } = await import("../lib/pick-wrappers.ts");
        const picked = await filterableSelect({ message: "Take which member off?", options: candidates.map((name) => ({ value: name, label: name })), stderr: true });
        if (!picked) process.exit(0);
        handle = picked;
      }
    }
    if (!handle || !teamFlag) {
      usageError(deps, json, "Say who, and which team to take them off", "rt team members drop <username> --from <team> [--team <org>] [--json]");
    }
    const result = membersDropFromTeam(deps.probes, deps.membersSeams ?? realMembersSeams(), slug, handle, teamFlag);
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(out.line("done", `${result.username} is on ${result.teams.length > 0 ? result.teams.join(", ") : "no team"}`, result.previous.length > 0 ? `was on ${result.previous.join(", ")}` : undefined));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export async function teamMembersRemove(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  let handle = positional(args, ["--team", "--key"])[0];
  const key = keyFlagValue(args);

  if (!handle) {
    const roster = process.stdin.isTTY && !json && !process.env.RT_BATCH ? rosterHandles(args) : [];
    if (roster.length > 0) {
      const { filterableSelect } = await import("../lib/pick-wrappers.ts");
      const picked = await filterableSelect({
        message: "Remove which member?",
        options: roster.map((h) => ({ value: h, label: h })),
        stderr: true,
      });
      if (!picked) process.exit(0);
      handle = picked;
    } else {
      usageError(deps, json, "Which member?", "rt team members remove <handle> [--key <age1...>] [--team <slug>] [--json]");
    }
  }

  let slug: string | null = null;
  try {
    slug = resolveTeamSlug(args, `team members remove ${handle}`);
    const secrets = createRealTeamSecretsSeams(slug);
    const result = await membersRemove(deps.probes, secrets, slug, handle, key, {
      ...(deps.membersSeams ?? realMembersSeams()),
      ...(deps.readLocalSecret ? { readLocalSecret: deps.readLocalSecret } : {}),
      ...(deps.readAdminSecret ? { readAdminSecret: deps.readAdminSecret } : {}),
    });

    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    out.print(...membersRemoveBlocks(handle, slug, result));
  } catch (err) {
    reportMembersError(err, deps, json, slug);
  }
}

function defaultStatusRead(): SettingsReader {
  return storedValue;
}

/**
 * `mattstack.roster` lives in the org's git-synced settings store, writable by
 * any teammate (or a bad merge), never trusted to already be an array of
 * `{username: string}` objects. A non-conforming entry is dropped rather than
 * crashing a contract verb with a raw `TypeError`, or letting a non-string
 * `username` (or an empty `{}`) leak into the envelope unfiltered.
 */
function toRosterMembers(raw: unknown, onSkipped: (skipped: number) => void): { username: string }[] {
  if (!Array.isArray(raw)) return [];

  const members: { username: string }[] = [];
  let skipped = 0;
  for (const entry of raw) {
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).username === "string") {
      members.push({ username: (entry as { username: string }).username });
    } else {
      skipped += 1;
    }
  }
  if (skipped > 0) onSkipped(skipped);
  return members;
}

interface TeamSyncFields {
  lastPull: string | null;
  lastPushAt: string | null;
  lastPullSkipped: string | null;
  conflicted: { at: string; detail: string } | null;
  /** Carried straight off the snapshot entry so a member can see why their clone never pushes, without a second daemon round trip. `false` for a daemon that predates the field or is unreachable, the same "absent means false" rule as the machine-local record it mirrors. */
  pullOnly: boolean;
  /** True only when the daemon answered `team:snapshot-status` and named this slug; never leaked into the JSON envelope, only used to pick the human line's "ok"/"unknown". */
  reachable: boolean;
  /** Paths the snapshot held back last round. */
  heldBack: string[];
  /** What this clone holds that origin does not; null when the daemon is unreachable or predates the field, which reads as unknown, never as nothing waiting. */
  pending: PendingEntry[] | null;
  lastPushError: string | null;
  lastCommitError: string | null;
  lastPullError: string | null;
  layoutHold: boolean;
  unownedDirty: string[];
  /** The daemon's signing round, read into `signing` rather than spread into the envelope. */
  signingInputs: { pushWaitsOn: ScopeId[]; restoreStopped: ScopeId[] };
}

const NO_SYNC: TeamSyncFields = {
  lastPull: null, lastPushAt: null, lastPullSkipped: null, conflicted: null, pullOnly: false, reachable: false, heldBack: [],
  pending: null, lastPushError: null, lastCommitError: null, lastPullError: null, layoutHold: false, unownedDirty: [],
  signingInputs: { pushWaitsOn: [], restoreStopped: [] },
};

/** `deps.daemon?.("team:snapshot-status", {})` round trip, reduced to the five fields `teamStatus` shows for `slug`. Any failure (daemon down, malformed response, slug absent from the list) collapses to `NO_SYNC` rather than throwing; sync state is a nicety on top of the local status, never a reason to fail the whole command. */
async function readTeamSyncFields(deps: TeamDeps, slug: string): Promise<TeamSyncFields> {
  try {
    const call = deps.daemon ?? daemonQuery;
    const res = (await call("team:snapshot-status", {})) as { ok: boolean; data?: TeamSnapshotEntry[] } | null;
    if (!res || !res.ok || !res.data) return NO_SYNC;
    const entry = res.data.find((e) => e.slug === slug);
    if (!entry) return NO_SYNC;
    return {
      lastPull: entry.lastPullAt > 0 ? new Date(entry.lastPullAt).toISOString() : null,
      lastPushAt: entry.lastPushAt > 0 ? new Date(entry.lastPushAt).toISOString() : null,
      lastPullSkipped: entry.lastPullSkipped,
      conflicted: entry.conflicted ? { at: new Date(entry.conflicted.at).toISOString(), detail: entry.conflicted.detail } : null,
      pullOnly: entry.pullOnly === true,
      reachable: true,
      heldBack: entry.heldBack ?? [],
      pending: Array.isArray(entry.pending) ? entry.pending : null,
      lastPushError: entry.lastPushError ?? null,
      lastCommitError: entry.lastCommitError ?? null,
      lastPullError: entry.lastPullError ?? null,
      layoutHold: entry.layoutHold != null,
      unownedDirty: entry.unownedDirty ?? [],
      signingInputs: { pushWaitsOn: entry.pushWaitsOn ?? [], restoreStopped: entry.restoreStopped ?? [] },
    };
  } catch {
    return NO_SYNC;
  }
}

/** Like the sync fields, the signing state never fails the status: an unreadable one is left out, not reported as unsigned. */
async function readSigning(deps: TeamDeps, slug: string, dir: string, inputs: TeamSyncFields["signingInputs"]): Promise<SigningStatus | null | undefined> {
  try {
    return await signingStatus(deps.probes, slug, dir, inputs);
  } catch (err) {
    warn("team", `the signing state of ${slug} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** The sync half of `rt team status --json` alone: local git and the daemon, with no roster, relay, switchboard or keychain read, so Console can refresh it on every event. */
async function teamSyncStatus(deps: TeamDeps, slug: string, dir: string) {
  const read = deps.statusRead ?? defaultStatusRead();
  const branch = await checkedOutBranch(deps.probes, dir);
  const homeBranch = approvedBranches(deps.probes, slug, dir)[0] ?? "main";
  const trialBranch = readTeamLocal(deps.probes, slug).trialBranch;
  const trial = branch !== null && branch === trialBranch && branch !== homeBranch;
  const { reachable: _reachable, signingInputs, ...sync } = await readTeamSyncFields(deps, slug);
  const pullIntervalSec = clampPullIntervalSec(Number(read<{ pullIntervalSec?: unknown }>("rt.teamSnapshot")?.pullIntervalSec));
  const signing = await readSigning(deps, slug, dir, signingInputs);
  return { slug, branch, trial, ...sync, pullIntervalSec, ...(signing === undefined ? {} : { signing }) };
}

const CLEARS_LINE: Record<Clears, (scope: ScopeId, slug: string) => Block[]> = {
  review: (scope, slug) => [out.callout("next", ["Keep it or put it back: ", out.cmd(`rt team review ${scope === "org" ? "org" : scope.slice("team:".length)} --team ${slug}`)])],
  anchor: (_scope, slug) => [out.callout("next", ["Ask an org admin for an anchor code, then run ", out.cmd(`rt team anchor accept --team ${slug}`)])],
  adopt: () => [out.callout("note", "An org owner decides which change stays.")],
  recover: () => [out.callout("note", "An org admin can recover it.")],
  wait: () => [],
  none: () => [],
};

const REASON_WORDS: Record<HeldReason, string> = {
  tampered: "was changed outside mattstack; an owner's rt puts it back",
  "stale-signer": "has a change signed by someone who no longer has access",
  rewound: "waits for an owner's rt to restore the org's rewritten history",
  "restore-stopped": "stopped restoring: a different change already follows in the history",
  waiting: "waits for a change rt has not seen yet",
  "cant-bridge": "has a change rt cannot connect to the last copy it checked",
  unverifiable: "has a change rt could not check yet",
};

/** One line per held scope, with what clears it; an unanchored Mac gets one line for all of them. */
export function signingBlocks(signing: SigningStatus, slug: string): Block[] {
  if (!signing.anchored) {
    return [out.line("needs-you", "This Mac does not trust the org's signed data yet, so it keeps every shared scope as it was"), ...CLEARS_LINE.anchor("org", slug)];
  }
  const blocks: Block[] = [];
  for (const h of signing.held) {
    blocks.push(out.line(h.clears === "none" || h.clears === "wait" ? "pending" : "needs-you", `${capitalized(scopeName(h.scope))} ${REASON_WORDS[h.reason]}`, h.by === null ? undefined : h.by.verified ? h.by.name : `${h.by.name} (unverified)`));
    blocks.push(...CLEARS_LINE[h.clears](h.scope, slug));
  }
  if (signing.pushWaitsOn.length > 0) blocks.push(out.line("pending", "Some of your changes wait to be signed", signing.pushWaitsOn.map(scopeName).join(", ")));
  return blocks;
}

const capitalized = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;

export async function teamStatus(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");

  try {
    if (!flagValue(args, "--team") && listOrgs().length === 0) {
      const result = { mode: "solo" as const, slug: null, name: null, remote: null, lastPush: null, members: [] as never[], invites: [] as never[], role: null, activeTeam: null, teams: [] as never[], orgTeams: [] as never[], relayFailed: false, adminSecrets: null };
      if (json) deps.print(JSON.stringify(envelope(result)));
      else out.print(out.line("off", "No team on this Mac", "just you"));
      return;
    }

    const slug = resolveTeamSlug(args, "team status");
    const dir = orgDirUnder(deps.probes.home, slug);
    if (!deps.probes.exists(dir)) {
      throw new UserActionableError("no-team", `The ${slug} team is not on this Mac`, {}, { next: "rt team join" });
    }
    if (json && args.includes("--sync")) {
      deps.print(JSON.stringify(envelope(await teamSyncStatus(deps, slug, dir))));
      return;
    }

    const read = deps.statusRead ?? defaultStatusRead();
    const snapshot = readTeamSnapshot(deps.probes, slug, { read, warn: () => {} });
    const title = read<string>("board.title");
    const name = title && title.length > 0 ? title : slug;
    const active = activeTeamFor(deps.probes, slug);
    const roles = rolesFor(deps.probes, slug);
    const role = roleFor(deps.probes, slug).kind;
    const orgTeams = servedTeamNames(deps.probes.home, slug, deps.probes.readDir(join(dir, "mattstack", "teams")))
      .filter((team) => {
        const served = TEAM_NAME_RE.test(team) ? servedTeamDir(deps.probes.home, slug, team) : null;
        return served !== null && deps.probes.exists(join(served, "settings.team.jsonc"));
      })
      .sort();
    const rosterValue = read<unknown>("mattstack.roster");
    const everyone = Array.isArray(rosterValue) ? rosterValue : [];
    const onTeam = active.team === null ? everyone : everyone.filter((member) =>
      Array.isArray((member as { teams?: unknown } | null)?.teams) && (member as { teams: unknown[] }).teams.includes(active.team),
    );
    const members = toRosterMembers(onTeam, (skipped) =>
      warn("team", `skipped ${skipped} malformed mattstack.roster entr${skipped === 1 ? "y" : "ies"} (missing or non-string username)`, {
        show: { title: "Some team members could not be read", hint: `${skipped} left out` },
      }),
    );

    const branch = await checkedOutBranch(deps.probes, dir);
    const homeBranch = approvedBranches(deps.probes, slug, dir)[0] ?? "main";
    const trialBranch = readTeamLocal(deps.probes, slug).trialBranch;
    const trial = branch !== null && branch === trialBranch && branch !== homeBranch;
    const log = await deps.probes.exec(["git", "-C", dir, "log", "-1", "--format=%cI", `origin/${branch ?? "main"}`]);
    const lastPush = log.code === 0 ? log.stdout.trim() || null : null;

    const remote = snapshot.remote !== null ? stripUserinfo(snapshot.remote) : null;

    const { reachable, signingInputs, ...sync } = await readTeamSyncFields(deps, slug);
    const signing = await readSigning(deps, slug, dir, signingInputs);
    const heldBack = sync.heldBack;
    const pullIntervalSec = clampPullIntervalSec(Number(read<{ pullIntervalSec?: unknown }>("rt.teamSnapshot")?.pullIntervalSec));

    const rosterForInvites = everyone.flatMap((member) => {
      const username = (member as { username?: unknown } | null)?.username;
      const teams = (member as { teams?: unknown } | null)?.teams;
      if (typeof username !== "string") return [];
      return [{ username, ...(Array.isArray(teams) ? { teams: teams.filter((t): t is string => typeof t === "string") } : {}) }];
    });
    const readInvites = deps.inviteStatuses
      ?? ((s: string, roster: { username: string; teams?: string[] }[]) => readInviteStatuses(deps.probes, s, {
        relay: createRelayClient(deps.probes.fetch, switchboardUrl(deps.probes.env)),
        roster,
        now: Date.now(),
      }));
    const noInvites: InviteStatusResult = { invites: [], relayFailed: false };
    const [peeredBoards, inviteResult, adminSecrets] = await Promise.all([
      // null when nothing on this Mac can ask the switchboard, so "not peered"
      // is only ever said when the switchboard said it.
      readPeeredBoards(deps.probes, deps.readLocalSecret ?? realReadLocalSecret, { org: slug, read: deps.readAdminSecret ?? realReadAdminSecret }),
      // a damaged invite file must not take the rest of the status down
      Promise.resolve().then(() => readInvites(slug, rosterForInvites)).catch(() => noInvites),
      isOrgAdmin(roleFor(deps.probes, slug)) ? readAdminSecretsStatus(deps, slug) : Promise.resolve(null),
    ]);
    const membersWithPeering = members.map((m) => ({ ...m, role: roleOf(m.username, roles).kind, peered: peeredBoards ? peeredBoards.has(canonicalHandle(m.username)) : null }));
    const peeredCount = membersWithPeering.filter((m) => m.peered === true).length;

    const { invites, relayFailed } = inviteResult;
    const replied = invites.filter((invite) => invite.state === "replied").map((invite) => invite.handle);

    const result = { slug, name, remote, branch, dataBranch: homeBranch, trial, lastPush, members: membersWithPeering, invites, role, activeTeam: active.team, teams: active.listedOn, orgTeams, ...sync, pullIntervalSec, relayFailed, ...(signing === undefined ? {} : { signing }), adminSecrets };
    if (json) {
      deps.print(JSON.stringify(envelope(result)));
      return;
    }
    const syncState = sync.conflicted !== null ? "conflict" : reachable ? "ok" : "unknown";
    const syncNotes = [
      sync.lastPullSkipped ? `the last pull was skipped: ${sync.lastPullSkipped}` : "",
      sync.pullOnly ? "this copy only pulls, it never pushes" : "",
    ].filter((note) => note !== "");
    out.print(
      out.section(
        name,
        name === slug ? undefined : slug,
        out.kv("remote", result.remote ?? "none"),
        ...branchRow(branch, homeBranch, trialBranch),
        out.kv("last push", lastPush ?? "never"),
        out.kv("members", String(members.length), peeredBoards ? `${peeredCount} with a connected board` : undefined),
        ...(replied.length > 0 || (relayFailed && invites.length > 0)
          ? [out.kv(
            "waiting to join",
            replied.length > 0 ? replied.join(", ") : "unknown",
            relayFailed ? "the switchboard did not answer, so replies may be waiting" : `rt team members sync --team ${slug} adds them`,
          )]
          : []),
        ...(adminSecrets !== null && adminSecrets.state !== "current"
          ? [out.kv("admin secrets", ADMIN_SECRETS_KV[adminSecrets.state].value, ADMIN_SECRETS_KV[adminSecrets.state].hint(adminSecrets.detail, slug))]
          : []),
        out.kv("your team", active.team ?? "none"),
        out.kv("your role", role === "org-owner" ? "org owner" : role === "admin" ? "org admin" : role === "owner" ? "team owner" : role === "member" ? "member" : "unknown"),
        out.kv("sync", syncState, syncNotes.length > 0 ? syncNotes.join("; ") : undefined),
        ...(sync.conflicted !== null ? [out.line("needs-you", "The team has changes that clash with yours", sync.conflicted.detail)] : []),
      ),
      ...(signing === null || signing === undefined ? [] : signingBlocks(signing, slug)),
      ...(heldBack.length > 0
        ? [
          out.line("pending", "A new pack is not shared with your org yet", "its marketplace entry stays on this Mac until then"),
          out.callout("next", ["Share it with ", out.cmd(`rt team publish --team ${slug}`)]),
        ]
        : []),
    );
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export async function realUseTeamSeams(deps: TeamDeps): Promise<UseTeamSeams> {
  const { resolveTool, restartAppWithDeck } = await import("../lib/deps/resolve.ts");
  const { claudeConfigDirs } = await import("../lib/setup/tools-install.ts");
  const { PACK_EXEC_TIMEOUT_MS } = await import("../lib/setup/pack-cache.ts");
  return {
    activeTeam: () => {
      const before = activeTeam();
      if (before.org === null) return before;
      const decision = decideActiveTeam({
        username: before.username,
        roster: getSetting<RosterEntry[]>("mattstack.roster").value ?? [],
        setting: getSetting<string>("mattstack.activeTeam").value,
        teamFolders: () =>
          servedTeamNames(deps.probes.home, before.org!, deps.probes.readDir(join(orgDirUnder(deps.probes.home, before.org!), "mattstack", "teams"))).filter((team) => {
            const served = TEAM_NAME_RE.test(team) ? servedTeamDir(deps.probes.home, before.org!, team) : null;
            return served !== null && deps.probes.exists(served);
          }),
      });
      return { ...before, ...decision };
    },
    writeUserSetting: (key, value) => { setSetting(key, value, "user"); },
    installPack: async () => {
      const { installPlugins } = await import("../lib/setup/steps/plugins.ts");
      const { materializeSkills } = await import("../lib/setup/skills-materialize.ts");
      const ctx = await applyContextFor(deps, "team.use");
      const plugins = await installPlugins(ctx);
      if (plugins.state === "failed") return { ok: false, detail: plugins.detail };
      if (plugins.state === "skipped") await materializeSkills(ctx.p, {});
      return { ok: plugins.state === "done", detail: plugins.detail ?? "The packs are installed" };
    },
    setPackEnabled: async (id, enabled) => {
      const claude = resolveTool(deps.probes, "claude");
      if (claude.exec === null) return false;
      let ok = true;
      for (const dir of claudeConfigDirs(deps.probes, [])) {
        const res = await deps.probes.exec([...claude.exec, "plugin", enabled ? "enable" : "disable", id], { env: { CLAUDE_CONFIG_DIR: dir }, timeoutMs: PACK_EXEC_TIMEOUT_MS });
        if (res.code !== 0 && !(enabled ? /already enabled/i : /already disabled/i).test(res.stderr)) ok = false;
      }
      return ok;
    },
    marketplace: (org) => {
      const raw = deps.probes.readFile(join(orgDirUnder(deps.probes.home, org), ".claude-plugin", "marketplace.json"));
      if (raw !== null) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed !== null && typeof parsed === "object" && "name" in parsed && typeof parsed.name === "string" && parsed.name.length > 0) return parsed.name;
        } catch {}
      }
      return org;
    },
    restartApp: (app) => restartAppWithDeck(deps.probes, app, deps.deckPath ? deps.deckPath(deps.probes) : undefined),
  };
}

export async function teamUse(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  let team = positional(args, [])[0];
  try {
    const seams = deps.useTeamSeams ?? await realUseTeamSeams(deps);
    if (!team) {
      const choices = seams.activeTeam().listedOn;
      if (choices.length > 0 && (deps.interactive?.() ?? process.stdin.isTTY) && !json && !process.env.RT_BATCH) {
        const { filterableSelect } = await import("../lib/pick-wrappers.ts");
        const picked = deps.selectTeam ? await deps.selectTeam(choices) : await filterableSelect({ message: "Which team?", options: choices.map((name) => ({ value: name, label: name })), stderr: true });
        if (!picked) process.exit(0);
        team = picked;
      } else usageError(deps, json, "Which team do you want to work as?", "rt team use <team> [--json]");
    }
    const result = await useTeam(team, seams);
    try {
      await deps.claudeRules?.(deps.probes);
    } catch (err) {
      warn("team", `linking the shared Claude rules after switching team: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (json) { deps.print(JSON.stringify(envelope(result))); return; }
    out.print(
      out.line("done", `You are working as the ${result.team} team`, result.previous && result.previous !== result.team ? `was ${result.previous}` : undefined),
      result.pack.enabled ? out.line("done", `The ${result.team} pack is on`) : out.line("needs-you", `The ${result.team} pack is not on yet`, result.pack.detail),
      result.pack.enabled ? out.callout("next", "Restart Claude Code sessions to pick up the new pack") : out.callout("next", out.cmd("rt setup pack")),
    );
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

export function forgeAccessBlocks(slug: string, report: ForgeAccessReport, applied: ForgeAccessApplied | null): Block[] {
  switch (report.kind) {
    case "not-admin":
      return [out.line("refused", "Only an org admin manages forge access")];
    case "no-forge":
      return [out.line("skipped", "This org's repo is not on GitHub or GitLab, so rt leaves its access alone")];
    case "not-yet":
      return [
        out.line("skipped", "rt leaves forge access alone for now", report.branch ? `the org's data is on ${report.branch}` : undefined),
        out.callout("note", "rt manages forge access once the org's data has a branch of its own."),
      ];
    case "trial":
      return [
        out.line("skipped", `Forge access waits while this Mac is on the trial branch ${report.branch}`),
        out.callout("next", "Go back to the org's data branch with ", out.cmd(`rt team branch use ${report.dataBranch} --team ${slug}`)),
      ];
    case "shared-branch":
      return [out.line("refused", `rt leaves the rules of ${report.branch} alone`), out.callout("fix", sharedBranchSentence(report.branch, report.firstPush))];
    case "refused":
      return [out.line("needs-you", "rt could not check forge access"), out.callout("fix", ...report.manualSteps)];
    case "ready": {
      const limit = applied?.limit ?? limitSentence(report.pushList, report.branch);
      const tail: Block[] = [
        ...(limit ? [out.callout("note", limit)] : []),
        ...(report.wanted.invalid.length > 0 ? [out.callout("note", `rt skipped roster names that are not forge usernames: ${report.wanted.invalid.join(", ")}`)] : []),
      ];
      if (applied) {
        const nothing = applied.done.length === 0 && applied.manualSteps.length === 0;
        return [
          ...(nothing ? [out.line("done", "Forge access already matches the org's roles", `branch ${report.branch}`)] : []),
          ...applied.done.map((line) => out.line("done", line)),
          ...tail,
          ...(applied.manualSteps.length > 0 ? [out.callout("fix", ...applied.manualSteps)] : []),
        ];
      }
      const waiting = report.diff.waiting.map((u) => out.line("pending", `${u} has not accepted the forge's invite yet`));
      if (!hasChanges(report.diff)) return [out.line("done", "Forge access matches the org's roles", `branch ${report.branch}`), ...waiting, ...tail];
      return [
        out.line("needs-you", "The forge differs from the org's roles", `branch ${report.branch}`),
        ...diffLines(report.diff, report.branch).map((line) => out.line("pending", line)),
        ...waiting,
        ...tail,
        ...(report.lastManualSteps.length > 0 ? [out.callout("fix", ...report.lastManualSteps)] : []),
        out.callout("next", out.cmd(report.managing ? `rt team forge-access --apply --team ${slug}` : `rt team manage-membership on --team ${slug}`)),
      ];
    }
  }
}

export async function teamForgeAccess(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  const apply = args.includes("--apply");
  try {
    const slug = resolveTeamSlug(args, "team forge-access");
    if (!isOrgAdmin(roleFor(deps.probes, slug))) {
      const admins = rolesFor(deps.probes, slug).admins;
      throw new UserActionableError("team-pull-only", "Only an org admin manages forge access", {}, {
        why: admins.length > 0 ? `Ask ${admins.join(" or ")}.` : "This org names no admins yet.",
      });
    }
    if (apply && !readTeamLocal(deps.probes, slug).rtMayManageMembership) {
      throw new UserActionableError("forge-access-off", "rt doesn't manage forge access for this org on this Mac", {}, { next: `rt team manage-membership on --team ${slug}` });
    }
    const seams = deps.forgeAccessSeams ?? realForgeAccessSeams();
    const result = apply ? await applyForgeAccess(deps.probes, slug, seams) : { report: await readForgeAccess(deps.probes, slug, seams), applied: null };
    if (json) {
      deps.print(JSON.stringify(envelope({ slug, report: result.report, applied: result.applied })));
      return;
    }
    out.print(...forgeAccessBlocks(slug, result.report, result.applied));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/** What a restore would push: the branch, this copy's tip and its last commit. */
export function restorePlanBlocks(slug: string, plan: RestorePlan): Block[] {
  const past = plan.ahead === null ? "rt never saw the forge's tip of it" : plan.ahead === 0 ? "the same tip the forge last had" : `${plan.ahead} ${plan.ahead === 1 ? "commit" : "commits"} past the tip the forge last had`;
  return [
    out.line("needs-you", `The forge lost the ${plan.branch} branch. rt can push your copy back`),
    out.kv("branch", plan.branch),
    out.kv("commit", plan.sha.slice(0, 12), plan.subject),
    out.kv("copy", past),
    out.callout("next", out.cmd(`rt team restore-data-branch --yes --team ${slug}`)),
  ];
}

export function restoreBlocks(slug: string, result: RestoreResult): Block[] {
  const { branch } = result.plan;
  const blocks: Block[] = [out.line("done", `Pushed your copy of the ${branch} branch back to the forge`, result.plan.sha.slice(0, 12))];
  const protect = result.protect;
  if (protect?.kind === "protected") blocks.push(out.line("done", `Protected the ${branch} branch again`));
  else if (protect?.kind === "already") blocks.push(out.line("done", `The forge still protects the ${branch} branch`));
  else if (protect?.kind === "unavailable") blocks.push(out.line("off", `This forge plan can't protect the ${branch} branch`));
  else if (protect?.kind === "no-forge") blocks.push(out.line("off", "rt can't manage this forge's branch rules, so protect the branch by hand"));
  else if (protect?.kind === "refused") blocks.push(out.line("needs-you", `The forge did not let rt protect the ${branch} branch`), ...protect.manualSteps.map((step) => out.line("pending", step)));
  if (result.pushList === "refused") blocks.push(out.callout("next", "Check who can push it with ", out.cmd(`rt team forge-access --team ${slug}`)));
  return blocks;
}

export async function teamRestoreDataBranch(args: string[], _ctx: CommandContext = {}, deps: TeamDeps = realTeamDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  try {
    const slug = resolveTeamSlug(args, "team restore-data-branch");
    const opts = { readToken: deps.forgeToken ?? storedForgeToken, forgeAccessSeams: deps.forgeAccessSeams };
    let push = args.includes("--yes");
    if (!push && !json) {
      const plan = await restoreDataBranch(deps.probes, slug, { ...opts, push: false });
      const gate = deps.interactive ?? (await import("../lib/ui/gate.ts")).interactive;
      if (!gate()) {
        out.print(...restorePlanBlocks(slug, plan.plan));
        return;
      }
      out.print(...restorePlanBlocks(slug, plan.plan).slice(0, -1));
      const ask = deps.confirm ?? (async (message: string) => (await import("../lib/ui/prompts.ts")).confirm({ message }));
      push = await ask(`Push this copy of ${plan.plan.branch} back to the forge?`);
      if (!push) {
        out.print(out.line("off", "Nothing was pushed"));
        return;
      }
    }
    const result = await restoreDataBranch(deps.probes, slug, { ...opts, push });
    if (json) {
      deps.print(JSON.stringify(envelope({ ok: true, slug, ...result })));
      return;
    }
    out.print(...(result.pushed ? restoreBlocks(slug, result) : restorePlanBlocks(slug, result.plan)));
  } catch (err) {
    if (err instanceof UserActionableError) exitTeamError(err, json, deps);
    throw err;
  }
}

/**
 * Plan composer — concatenates the four validator groups (mac, accounts,
 * access, tools) into one `Plan`, then applies one id-keyed post-pass for
 * rows only Install itself can satisfy (perm.login-items, tool.daemon,
 * pack.*): required:false in plan mode (so canInstall stays reachable
 * pre-install), required:true in status mode (so a real post-install gap
 * still blocks). The validators emit one fixed shape each — this is the one
 * place that flips it, so a row is never flipped twice.
 */

import type { DaemonResponse } from "../daemon-client.ts";
import { readAdminSecretOrNull, realReadAdminSecret } from "../team/board-peers.ts";
import { createRealAgeKeySeam, readAgePublicKey } from "../home/age-key.ts";
import { createRealSecretsExecSeam, NoAgeKeyError, readSecret, withSpawnDeadline, type SecretsSeams } from "../secrets/store.ts";
import { createRealTeamSecretsSeams } from "../secrets/team-store.ts";
import { regroupTools } from "./regroup.ts";
import { finalizePlan, GROUP_TITLES, isSolo, row, type Group, type GroupId, type Plan, type Row, type OrgRef } from "./contract.ts";
import { UserActionableError } from "../errors.ts";
import { activeTeamFor } from "../team/active-team.ts";
import { APPROVAL_DEPENDENT_IDS, APPROVAL_WAIT_DETAIL, approvalState, type ApprovalState } from "../team/approval.ts";
import { applyExpectations } from "./expectations.ts";
import { applyFinishGate, gateTeamAccounts, readWaived } from "./finish-gate.ts";
import { readIntent, orgRefFromIntent, type SetupIntent } from "./intent.ts";
import { installHasRun, readSetupState } from "./state.ts";
import { fetchPermissions, permissionRows } from "./permissions.ts";
import { createRealProbes, type Probes } from "./probes.ts";
import { readPackRequirements } from "./requirements.ts";
import { readStagedSecret } from "./staging.ts";
import { isValidHostname } from "./host-validate.ts";
import { forgeFromRemote, readTeamSnapshot, readUserIntegrationOverrides, type TeamSnapshot } from "./team-settings.ts";
import { accessRows } from "./validators/access.ts";
import { accountRows, BOARD_PEERING_ROW_ID, teamDeclaresIntegration, type SecretPresence } from "./validators/accounts.ts";
import { adminSecretsRowSafe } from "./validators/admin-secrets.ts";
import { supportHostRow } from "./validators/support-host.ts";
import { supportKeyRow } from "./validators/support-key.ts";
import { boardTeamFieldsRowFor } from "./validators/board-team-fields.ts";
import { macRows } from "./validators/mac.ts";
import { orgRows } from "./validators/org.ts";
import { forgeAccessRow } from "./validators/org-forge-access.ts";
import { repoPlacementRows } from "./validators/repos.ts";
import { readTeamSnapshotStatus, rtHealthRows } from "./validators/rt-health.ts";
import { hostArch } from "./tools-install.ts";
import { INSTALLED_BY_INSTALL_NOTE, toolRows } from "./validators/tools.ts";
import { WRITING_STYLE_ROW_ID } from "./validators/writing-style.ts";
import { brand } from "../../packages/brand/src/index.ts";

export interface PlanInputs {
  p: Probes;
  secrets: SecretPresence;
  ci: boolean;
  mode: "plan" | "status";
  /** Discovered org slugs: the real caller passes `listOrgs()`; tests inject their own list instead of swapping process.env.HOME. */
  orgs: string[];
  teamOverride?: string;
  /** Row ids waived on this Mac; defaults to the resolver's `setup.waived`. Tests inject their own list instead of writing a store. */
  waived?: string[];
}

const EMPTY_SNAPSHOT: TeamSnapshot = { slug: "", integrations: {}, trackingIdentities: [], marketplaces: [], plugins: [], remote: null };

/** A named team the user asked for that isn't actually cloned must never silently substitute a different (or empty) plan — that's exactly the honesty rule this repo enforces everywhere else. */
function resolveTeam(intent: SetupIntent | null, orgs: string[], teamOverride: string | undefined): OrgRef {
  if (teamOverride) {
    if (!orgs.includes(teamOverride)) {
      const discovered = orgs.length ? orgs.join(", ") : "(none)";
      throw new UserActionableError("unknown-team", `No team named ${teamOverride} is cloned on this Mac. Teams here: ${discovered}`);
    }
    return { slug: teamOverride, name: teamOverride, mode: "none" };
  }
  return orgRefFromIntent(intent, orgs);
}

/**
 * Before the team's home repo exists to record it, a create/join intent
 * already knows the forge — the one signal declaredIntegrations() has no
 * other way to see. A join invite's pointer carries its own explicit forge
 * host (set by the inviter, so more authoritative than re-deriving it);
 * derivation from the intent's own remote is the fallback for create mode
 * and for a join pointer that somehow omits it.
 */
export function enrichSnapshotForge(snapshot: TeamSnapshot, intent: SetupIntent | null): TeamSnapshot {
  if (snapshot.integrations.forge) return snapshot;

  const pointerForge = intent?.mode === "join" ? intent.join?.pointer.forge : undefined;
  // The pointer is the inviter's free text: a host that is not a bare hostname is no declared forge.
  if (pointerForge) {
    if (!isValidHostname(pointerForge)) return snapshot;
    const forge = { host: pointerForge, provider: (pointerForge === "github.com" ? "github" : "gitlab") as "github" | "gitlab" };
    return { ...snapshot, integrations: { ...snapshot.integrations, forge } };
  }

  const remote = intent?.mode === "create" ? intent.team?.remote : intent?.mode === "join" ? intent.join?.pointer.remote : null;
  if (!remote) return snapshot;
  const forge = forgeFromRemote(remote);
  if (!forge || !isValidHostname(forge.host)) return snapshot;
  return { ...snapshot, integrations: { ...snapshot.integrations, forge } };
}

function tccSummary(res: DaemonResponse | null): { blocked: number; total: number } | null {
  if (!res?.ok) return null;
  const data = res.data as { blocked?: unknown[]; totalRepos?: number } | undefined;
  if (!data || !Array.isArray(data.blocked) || typeof data.totalRepos !== "number") return null;
  return { blocked: data.blocked.length, total: data.totalRepos };
}

const REBUILD_ACTION = { type: "run" as const, label: "Re-check", verb: ["setup", "status"] };

/**
 * A validator group throwing (a bug, an unexpected shape) must degrade to
 * one honest error row, never take the whole plan down — but that row must
 * stay `required:true`: the group's checks never ran, so whatever it was
 * carrying toward `requiredMissing` cannot just vanish, or canInstall could
 * read true while the group is still unverified. The action gives a way
 * back to a real answer instead of a required row with no next step.
 */
async function buildGroup(id: GroupId, build: () => Promise<Row[]>): Promise<Group> {
  try {
    return { id, title: GROUP_TITLES[id], rows: await build() };
  } catch (err) {
    return {
      id,
      title: GROUP_TITLES[id],
      rows: [
        row({
          id: `${id}.group-error`,
          kind: "info",
          title: GROUP_TITLES[id],
          why: "This group's checks could not complete.",
          required: true,
          status: "error",
          detail: err instanceof Error ? err.message : String(err),
          action: REBUILD_ACTION,
        }),
      ],
    };
  }
}

/** A joiner's plan before Install has no team clone, so the team's own accounts and repos cannot be listed yet; they come back blocking Finish. */
export const AFTER_INSTALL_ROW = row({
  id: "accounts.after-install",
  kind: "info",
  title: "Your team's accounts and repos",
  why: `Install joins your team first, then ${brand.displayName} can see what your team uses.`,
  required: false,
  status: "skipped",
  detail: `${brand.displayName} asks for these after Install, before you finish`,
});

const INSTALL_SATISFIED_IDS = new Set(["perm.login-items", "tool.daemon", "tool.plugins"]);

/**
 * A row Install itself can make ready. A `skipped` row is by definition one it
 * cannot: the two that reach here are a pack whose source rt does not manage,
 * and (on a machine with no `claude` at all) every `pack.*` row plus
 * `tool.plugins`. Flipping any of those to required parks canInstall at false
 * with nothing the user can do about it. A `needs-you` pack row with no action is
 * the same: a pack held for an app update, which Install cannot clear.
 */
function isInstallSatisfied(r: Row): boolean {
  if (r.status === "skipped") return false;
  const packRow = r.id === "tool.plugins" || r.id.startsWith("pack.");
  if (packRow && r.status === "needs-you" && r.action === null) return false;
  return INSTALL_SATISFIED_IDS.has(r.id) || r.id.startsWith("pack.");
}

/** The writing-style row before the home repo exists: no choice to offer until Install creates it. Its error row is a fault, never this. */
function isWritingStyleBeforeInstall(r: Row): boolean {
  return r.id === WRITING_STYLE_ROW_ID && r.status === "needs-you" && r.action === null;
}

/**
 * The id-keyed set of rows only Install itself can satisfy reads required:false pre-install (canInstall stays reachable) and required:true
 * once `setup status` runs post-install. Until a full Install has run on this Mac, those not yet ready, and the writing-style row with
 * nothing to choose yet, carry `waitsForInstall` so the app files them under No action needed. The onboarding summary re-reads plan
 * mode after Install, so a row Install could not finish must read as a task again there.
 */
export function applyInstallSatisfiedFlip(groups: Group[], mode: "plan" | "status", opts: { installRan?: boolean } = {}): Group[] {
  const waits = mode === "plan" && opts.installRan !== true;
  return groups.map((g) => ({
    ...g,
    rows: g.rows.map((r) => {
      if (waits && isWritingStyleBeforeInstall(r)) return { ...r, waitsForInstall: true as const };
      if (!isInstallSatisfied(r)) return r;
      // optionalNote reads as "works without this" downstream — false the moment required flips to true, so it's dropped rather than carried over.
      if (mode === "status") return { ...r, required: true, optionalNote: null };
      const flipped = { ...r, required: false, optionalNote: r.optionalNote ?? INSTALLED_BY_INSTALL_NOTE };
      return r.status === "ready" || !waits ? flipped : { ...flipped, waitsForInstall: true as const };
    }),
  }));
}

export function pendingJoinTeam(intent: SetupIntent | null, orgs: string[]): string | null | undefined {
  const pointer = intent?.mode === "join" ? intent.join?.pointer : undefined;
  if (!pointer || orgs.includes(pointer.team)) return undefined;
  return Array.isArray(pointer.teams) && typeof pointer.teams[0] === "string" ? pointer.teams[0] : null;
}

export async function composePlan(i: PlanInputs): Promise<Plan> {
  const intent = readIntent(i.p);
  const team = resolveTeam(intent, i.orgs, i.teamOverride);

  const snapshot = enrichSnapshotForge(team.slug ? readTeamSnapshot(i.p, team.slug) : EMPTY_SNAPSHOT, intent);
  const reqs = readPackRequirements(i.p, team.slug);
  const userOverrides = readUserIntegrationOverrides();
  const solo = isSolo(team);

  const groups = await Promise.all([
    buildGroup("mac", async () => {
      const [permReply, tccRes, macList] = await Promise.all([fetchPermissions(i.p.tray), i.p.daemon("tcc:check"), macRows(i.p)]);
      return [...permissionRows(permReply, tccSummary(tccRes)), ...macList];
    }),
    buildGroup("accounts", async () => {
      const accounts = await accountRows(i.p, snapshot, reqs, i.secrets, intent, userOverrides, solo);
      const org = i.orgs.includes(team.slug) ? await orgRows(i.p, team.slug, {
        forge: snapshot.integrations.forge ?? (snapshot.remote ? forgeFromRemote(snapshot.remote) : null),
        readStatus: () => readTeamSnapshotStatus(i.p),
        forgeAccess: () => forgeAccessRow(i.p, team.slug),
      }) : [];
      const adminSecrets = i.orgs.includes(team.slug) ? await adminSecretsRowSafe(i.p, team.slug, i.secrets) : null;
      const supportKey = i.orgs.includes(team.slug) ? supportKeyRow(i.p, team.slug) : null;
      const supportHost = i.orgs.includes(team.slug) ? await supportHostRow(i.p, team.slug) : null;
      const afterInstall = intent?.mode === "join" && !i.orgs.includes(team.slug) ? [AFTER_INSTALL_ROW] : [];
      return [...accounts, ...afterInstall, ...org, ...(adminSecrets ? [adminSecrets] : []), ...(supportKey ? [supportKey] : []), ...(supportHost ? [supportHost] : [])];
    }),
    buildGroup("access", () => accessRows(i.p, snapshot, intent, userOverrides, i.secrets, solo)),
    buildGroup("tools", async () => {
      const healthRows = await rtHealthRows(i.p, { ci: i.ci });
      const usesLinear = teamDeclaresIntegration(snapshot, reqs, "linear");
      const tools = await toolRows(i.p, reqs, { arch: hostArch(), secrets: i.secrets, teamSlug: team.slug, solo, activeTeam: pendingJoinTeam(intent, i.orgs), usesLinear });
      const repos = await repoPlacementRows(i.p, team, snapshot);
      const boardFields = boardTeamFieldsRowFor(i.p, { solo, teamFor: () => (i.orgs.includes(team.slug) ? activeTeamFor(i.p, team.slug).team : null) });
      return [...tools, ...repos, ...healthRows, ...(boardFields ? [boardFields] : [])];
    }),
  ]);

  const waived = i.waived ?? readWaived();
  const wait = team.slug ? approvalState(i.p, team.slug) : { kind: "not-joined" as const };
  const gated = applyApprovalWait(applyExpectations(gateTeamAccounts(applyInstallSatisfiedFlip(groups, i.mode, { installRan: installHasRun(readSetupState(i.p)) }), i.mode)), wait);
  return finalizePlan(team, regroupTools(applyFinishGate(gated, i.mode, waived)), i.p.now(), waived);
}

const CHECK_APPROVAL_ACTION = { type: "run" as const, label: "Check again", verb: ["setup", "join-status"] };

/** Until the admin approves, these rows cannot read the team's secrets, so their own verdicts are noise: each shows the one wait instead, never blocking Install. All but board peering block Finish. */
export function applyApprovalWait(groups: Group[], wait: ApprovalState): Group[] {
  if (wait.kind !== "waiting") return groups;
  const dependent = new Set<string>(APPROVAL_DEPENDENT_IDS);
  return groups.map((g) => ({
    ...g,
    rows: g.rows.map((r) => (dependent.has(r.id)
      ? { ...r, status: "needs-you" as const, detail: APPROVAL_WAIT_DETAIL, action: CHECK_APPROVAL_ACTION, required: false, optionalNote: null, finishGated: r.id !== BOARD_PEERING_ROW_ID, waivable: false }
      : r)),
  }));
}

/**
 * `has()` prefers the real sops store; a value staged during `rt setup`
 * (staging.ts) but not yet drained by `secrets.write` is the fallback, so a
 * credential the user just entered still reads as present before Install
 * runs. A provably absent age key (NoAgeKeyError) means "nothing decryptable
 * yet", not a failure — the staging fallback still applies.
 */
export function realSecretPresence(opts: { deadlineAt?: number } = {}): SecretPresence {
  const bound = (s: SecretsSeams) => (opts.deadlineAt === undefined ? s : withSpawnDeadline(s, opts.deadlineAt));
  const seams = bound({ ageKeySeam: createRealAgeKeySeam(), execSeam: createRealSecretsExecSeam() });
  const p = createRealProbes();
  return {
    async has(domain, key) {
      try {
        const stored = await readSecret(domain, key, seams);
        if (stored !== null) return stored;
      } catch (err) {
        if (!(err instanceof NoAgeKeyError)) throw err;
      }
      return readStagedSecret(p, domain, key);
    },
    hasAdmin: (org, key) => (opts.deadlineAt === undefined ? realReadAdminSecret(org, key) : readAdminSecretOrNull(org, key, bound(createRealTeamSecretsSeams(org)))),
    ownAgeKey: () => readAgePublicKey(seams.ageKeySeam),
  };
}

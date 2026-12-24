/**
 * Command router — assembles the extracted-handler map, built once at startup.
 *
 * Every IPC/REST command goes through a single map lookup in the daemon's
 * handleCommand; only the lifecycle-coupled `shutdown` fall-through remains
 * inline in daemon.ts.
 */

import type { Database } from "bun:sqlite";
import type { Handler, HandlerContext, HandlerMap, TypedHandlers } from "./handlers/types.ts";
import { createCacheHandlers }     from "./handlers/cache.ts";
import { createHooksHandlers }     from "./handlers/hooks.ts";
import { createStatusHandlers }    from "./handlers/status.ts";
import { attemptStore } from "../state/mr-consult.ts";
import { consultHandlers } from "./handlers/mr-consult.ts";
import { callerResolver, ownerHandlers } from "./handlers/mr-owner.ts";
import { createMRHandlers }        from "./handlers/mr.ts";
import { createWorktreeHandlers, type WorktreeHandlerOpts } from "./handlers/worktree.ts";
import { createWorktreeTriageHandlers } from "./handlers/worktree-triage.ts";
import { createWorktreeSyncHandler, runBranchSync, treeBranch } from "./handlers/worktree-sync.ts";
import { createDiscussionHandlers } from "./handlers/discussions.ts";
import { createMrUploadHandlers } from "./handlers/mr-upload.ts";
import { createSystemProcessHandlers } from "./handlers/system-processes.ts";
import { createSdmHandlers } from "./handlers/sdm.ts";
import { createRunsHandlers } from "./handlers/runs.ts";
import { createUsageHandlers } from "./handlers/usage.ts";
import { findTreeByPath } from "../worktree/registry.ts";
import { parseIdentity, repoIdentitySlug } from "../settings/identity.ts";
import { createSecretsHandlers } from "./handlers/secrets.ts";
import { createLoginsHandlers } from "./handlers/logins.ts";
import { createProjectMRsHandlers } from "./handlers/project-mrs.ts";
import { createEventsHandlers } from "./handlers/events.ts";
import { createGateHandlers } from "./handlers/gate.ts";
import { createReconcilerHandlers } from "./handlers/reconciler.ts";
import { createHerdHandlers, type HerdDeps } from "./handlers/herd.ts";
import { createBgHandlers } from "./handlers/bg.ts";
import { createChatHandlers } from "./handlers/chat.ts";
import { createSlackChatHandlers, createSlackOpenDeps } from "./handlers/slack-chat.ts";
import { realMilestoneDeps } from "./handlers/slack-milestones.ts";
import { slackOpenSeams } from "./handlers/slack-open-seams.ts";
import { slackDeskNotify } from "./slack-lifecycle.ts";
import { slackRoomPoster } from "./handlers/chat.ts";
import { createSealedTextHandlers } from "./handlers/sealed-text.ts";
import { realSealedText } from "../team/sealed-text.ts";
import { createUsageLevelHandlers } from "./handlers/usage-level.ts";
import { realUsageLevel } from "../usage-limits/level.ts";
import { createSupportService, type SupportService } from "../support/service.ts";
import { slackClientFromSecrets } from "../slack/daemon-client.ts";
import { realHerdrRunnerFor } from "../slack/support-pane.ts";
import { CHAT_NOTIFICATION_CATEGORY, notify } from "../notifier.ts";
import { answerSlackOpen, type SlackOpenDeps } from "../slack/request.ts";
import { createAgentHandlers } from "./handlers/agent.ts";
import { createHerdrHandlers } from "./handlers/herdr.ts";
import { createInboxHandlers } from "./handlers/inbox.ts";
import { startHerdr } from "../herdr/start.ts";
import { createPaneHandlers } from "./handlers/pane.ts";
import { createEndpointHandlers } from "./handlers/endpoint.ts";
import { createSettingsHandlers } from "./handlers/settings.ts";
import { createHomeHandlers } from "./handlers/home.ts";
import { createTeamSnapshotHandlers } from "./handlers/team-snapshot.ts";
import { createReposHandlers } from "./handlers/repos.ts";
import { createWorktreePickerHandlers } from "./handlers/worktree-picker.ts";
import { createOrgHandlers } from "./handlers/org.ts";
import { createGitStatusHandlers } from "./handlers/git-status.ts";
import type { GitBadgesStore } from "./git-badges-store.ts";
import type { GitStatusSweep } from "./git-status-sweep.ts";
import { reconcileFreshness, getFreshnessSnapshot } from "./freshness.ts";
import { DEMAND_COMMANDS, wrapWithDemand } from "./demand-tracker.ts";
import type { SystemProcessScanner } from "./system-process-scanner.ts";
import { findRun, findRunningRunByWorktree, findRunsBySession } from "../runs/store.ts";
import { presenceForSession } from "../state/presence-store.ts";
import { identityNames, mintIdentity, resolveHandle } from "../state/identity-store.ts";
import { resolveInbox } from "../claude-registry.ts";
import { probeInboxReachability } from "./inbox.ts";
import { herdJobTreeHold } from "./reconciler/job-release.ts";
import { herdrRequest } from "../herdr/client.ts";
import { defaultHerdrRunner } from "../agent-herdr.ts";
import { resolveGateSubject } from "./gate-subject.ts";
import { isStaleRun, type RunLiveness } from "../runs/attention.ts";
import { getRunLiveness } from "../runs/liveness.ts";
import { openKitGateFor } from "./kit-gate.ts";
import type { EventsBus } from "./events-bus.ts";
import type { GatesStore } from "./gates-store.ts";
import type { HerdStore } from "./herd-store.ts";
import type { GatePush } from "./gate-push.ts";
import type { Reconciler } from "./reconciler.ts";
import { getAgent, type AgentRecord } from "../state/agents-store.ts";
import type { HomeSnapshotHandle } from "./home-snapshot.ts";
import type { TeamSnapshotsHandle } from "./team-snapshots.ts";
import type { BgService } from "./bg-service.ts";
import type { BgClaimsStore } from "./bg-claims-store.ts";
import type { CommandResult } from "./handlers/types.ts";
import { createBusyHandlers } from "./handlers/busy.ts";
import { createBusyTracker, type BusyProbes } from "./busy.ts";
import { pendingReadyCount } from "../worktree/ready-async.ts";

/** Every agent:resume caller (the board, the reconciler, a gate answer)
    reads executor state soon after; without this the relaunched agent reads
    gone until the next sweep, up to a minute away. Exported for the tests. */
export function withResumeNotice<H extends { "agent:resume": (payload: unknown) => Promise<CommandResult<"agent:resume">> }>(
  handlers: H,
  reconciler: Pick<Reconciler, "resumed"> | undefined,
): H {
  if (!reconciler) return handlers;
  const resume = handlers["agent:resume"];
  return {
    ...handlers,
    "agent:resume": async (payload: unknown) => {
      const res = await resume(payload);
      if (res.ok) reconciler.resumed(res.data.id);
      return res;
    },
  };
}

// The exported return type is the plain `Record<string, Handler>` a router
// lookup needs; the exhaustiveness proof against the rt-client catalog
// (MAT-31) still runs on the `handlers` local below, typed `TypedHandlers &
// HandlerMap`: that intersection's index signature is also what rejects a
// non-function value (e.g. a factory that erroneously returns `db`) as a
// compile error, before the runtime exhaustiveness test in
// __tests__/rt-client-commands.test.ts ever runs.
export function buildRoutedHandlers(opts: {
  ctx: HandlerContext;
  broadcast: (type: string, data: any) => void;
  systemProcessScanner: SystemProcessScanner;
  /** Reconciler seams the worktree verbs drive (spec §7): claim events, replenish kicks, in-flight creates. */
  worktree: WorktreeHandlerOpts;
  /** Events bus backing events:emit/wait/list (RT-44). */
  eventsBus: EventsBus;
  /** Gates store backing gate:* (BOARD-20/21). */
  gatesStore: GatesStore;
  /** Hands the daemon the Slack support deps the router built, so its own sweeps can open a `slack-open` gate, which no public verb may. */
  onConsultSweep?: (sweep:()=>Promise<void>)=>void;
  onSlackOpenDeps?: (deps: SlackOpenDeps) => void;
  /** Hands the daemon the support service, so its sweeps tick it and its shutdown stops its relay loops. */
  onSupport?: (service: SupportService) => void;
  /** Pane push + subscription fan-out for gate:open/gate:answer (BOARD-20/21). */
  gatePush: GatePush;
  /** Answer-time executor guarantee seams (spec "Answer-time executor
      guarantee"): omitted, gate:answer's post-record side effects reduce to
      push-only, as before Task 7. Also backs reconciler:status/reconciler:clear
      (Task 8) via the same "status"/"clear" picks; omitted there, those two
      verbs fall back to createReconcilerHandlers's own noop default. */
  reconciler?: Pick<Reconciler, "executorFor" | "expect" | "clear" | "resumed" | "dismissed" | "agentIdFor" | "status" | "loginStart" | "loggedIn" | "loginDismissed">;
  /** The daemon's agent:resume verb, the same closure the reconciler itself
      is given (lib/daemon.ts wires both from one function). */
  resumeAgent?: (agentId: string) => Promise<{ ok: boolean; error?: string }>;
  /** lib/state/agents-store.ts's getAgent: the attention-gate "resume"
      route's expectation hints resolve through the agent's own record, not
      the gate row (attention gates carry no origin/pane/nudge). */
  getAgentRecord?: (agentId: string) => Pick<AgentRecord, "paneId" | "sessionId" | "cwd"> | undefined;
  /** Herd registry backing herd:* (one row per shepherd run and worker job). */
  herdStore: HerdStore;
  /** Herdr lifecycle-stream liveness the shepherd's status reads. */
  herdLifecycle: HerdDeps["lifecycle"];
  /** The herd watchdog's per-job ladder herd:status annotates with; omitted when none is wired. */
  herdWatchdog?: HerdDeps["watchdog"];
  /** The daemon-owned background herdr server bg:* drives (spec "The bg service"). */
  bgService: BgService;
  /** Who is holding the bg server up; gates bg:stop. */
  bgClaims: BgClaimsStore;
  /** Root of the per-job report directories (`<RT_DIR>/herds`); passed in because the router itself resolves no paths. */
  herdJobsRoot: string;
  /** Home-repo snapshot daemon (H2) — inert handle when disabled/not-a-repo. */
  homeSnapshot: HomeSnapshotHandle;
  /** One snapshot engine per team clone under ~/.mattstack/orgs. */
  teamSnapshots: TeamSnapshotsHandle;
  /** Reconciler hold + hooks-guard rewire the repos:locate verb drives. */
  repos: {
    withReconcilerHeld: <T>(fn: () => Promise<T>) => Promise<T>;
    refreshWatchedRepos: () => void;
  };
  /** Backing store and sweep for repos:status. */
  gitBadges: GitBadgesStore;
  gitStatusSweep: GitStatusSweep;
  /**
   * state.db, for chat:* and agent:* handlers. Passed in already-open
   * rather than resolved here with getStateDb(): this function is called at
   * the daemon's module-evaluation time, and state.db must not open before
   * startDaemon()'s explicit, ordered open (see lib/daemon.ts's branch-cache
   * facade comment).
   */
  stateDb: Database;
  /**
   * Shared with the daemon's periodic chat delivery sweep (lib/daemon.ts),
   * so a sweep re-delivery chains behind an in-flight chat:post/chat:dm
   * delivery to the same recipient instead of racing it. A caller with no
   * sweep (most tests) omits this and createChatHandlers falls back to its
   * own private map.
   */
  chatDeliveryChains?: Map<string, Promise<void>>;
  /** Liveness evidence for the gate:ask subject ladder (a stale run must not
      capture resolution). Defaults to the daemon-wide cached herdr probe;
      tests inject a hermetic one rather than shelling out to herdr. */
  runLiveness?: () => Promise<RunLiveness>;
  /** Runs one credential-health sweep cycle on demand (RT-132), the same closure the daemon's periodic accounts-sweep timer calls, so `rt accounts --recheck` sees an up-to-date credential_health table immediately. Omitted only by tests that don't exercise accounts-recheck. */
  accountsSweep?: () => Promise<void>;
  /** Backs daemon:busy; omitted, only ready installs count. */
  busy?: BusyProbes;
}): Record<string, Handler> {
  const { ctx, broadcast, systemProcessScanner } = opts;
  // The bus owns frame-building + persistence (R020, events-bus.ts); this
  // just keeps the "event"-wrapped WS broadcast contract rt-client's relay
  // depends on (packages/rt-client/src/relay.ts: `type === "event"`, topic
  // in `data.topic`).
  const emitEvent = (topic: string, payload: unknown): number => {
    const frame = opts.eventsBus.emitEvent(topic, payload);
    broadcast("event", frame);
    return frame.id;
  };
  const chatHandlers = createChatHandlers({
    db: opts.stateDb, emitEvent, repoIndex: ctx.repoIndex, log: ctx.log, deliveryChains: opts.chatDeliveryChains,
  });
  const ensureCaller = callerResolver(opts.stateDb, chatHandlers["chat:sign-in"]);
  const paneHandlers = createPaneHandlers({
    db: opts.stateDb, repoIndex: ctx.repoIndex, bg: opts.bgService, log: ctx.log,
    herdStore: opts.herdStore, gatesStore: opts.gatesStore,
    herdrRunnerFor: (socket) => defaultHerdrRunner(socket ? { ...process.env, HERDR_SOCKET_PATH: socket } : process.env),
  });
  const agentHandlers = withResumeNotice(createAgentHandlers({
    db: opts.stateDb, emitEvent, log: ctx.log,
    bg: opts.bgService, bgClaims: opts.bgClaims, lifecycle: opts.herdLifecycle,
    startHerdr,
  }), opts.reconciler);
  const worktreeHandlers = createWorktreeHandlers({ repoIndex: ctx.repoIndex, cache: ctx.cache, log: ctx.log }, opts.worktree);
  const worktreeSync = createWorktreeSyncHandler({
    check: worktreeHandlers["worktree:provision-check"],
    provision: worktreeHandlers["worktree:provision"],
    dispose: worktreeHandlers["worktree:dispose"],
    sync: (path, onLine) => runBranchSync(path, onLine),
    treeBranch: (path) => treeBranch(path),
    line: (event) => broadcast("worktree:sync-line", event),
    knownTree: (repoName, path) => findTreeByPath(path)?.repoName === repoName,
  });
  const worktreeTriageHandlers = createWorktreeTriageHandlers(
    { repoIndex: ctx.repoIndex, cache: ctx.cache, log: ctx.log },
    {
      findRunningRunByWorktree: opts.worktree.findRunningRunByWorktree,
      jobTreeHold: (rec) => herdJobTreeHold(opts.herdStore, rec),
      kick: opts.worktree.kick,
      emit: opts.worktree.emit,
    },
  );
  const runWorktree = (runId: string): string | null =>
    findRun(runId)?.fields.find((f) => f.key === "worktree")?.value ?? null;
  const slackOpen = createSlackOpenDeps(
    {
      db: opts.stateDb,
      log: ctx.log,
      milestones: realMilestoneDeps({ db: opts.stateDb, emitEvent, log: ctx.log, notify: slackDeskNotify }),
    },
    slackOpenSeams({
      db: opts.stateDb,
      log: ctx.log,
      agentStart: (payload) => agentHandlers["agent:start"](payload),
      gateOpen: (payload) => openSlackGate(payload),
      gateClose: (payload) => gateHandlers["gate:close"](payload),
      gatesList: (kind) => opts.gatesStore.list({ kind, status: ["open", "parked"] }).gates,
      gateAppendContext: (id, text, meta) => opts.gatesStore.appendContext(id, text, meta),
      herdrRunnerFor: (socket) => defaultHerdrRunner(socket ? { ...process.env, HERDR_SOCKET_PATH: socket } : process.env),
      repoIndex: ctx.repoIndex,
    }),
  );
  opts.onSlackOpenDeps?.(slackOpen);
  const sealedText = realSealedText(undefined, (message, context) => ctx.log.warn(context, `sealed text: ${message}`));
  const support = createSupportService({
    db: opts.stateDb,
    log: ctx.log,
    slackOpen,
    slackClient: slackClientFromSecrets,
    stop: {
      db: opts.stateDb,
      client: slackClientFromSecrets,
      notify: slackDeskNotify,
      post: slackRoomPoster(opts.stateDb, emitEvent, ctx.log),
      now: Date.now,
      milestones: slackOpen.milestones,
      herdrRunnerFor: realHerdrRunnerFor,
    },
    emitEvent,
    gate: (id) => opts.gatesStore.get(id) ?? null,
    notify: (title, message, url) => notify(title, message, url, CHAT_NOTIFICATION_CATEGORY),
    seams: { sealedText },
  });
  opts.onSupport?.(support);
  const { openSlackGate, ...gateHandlers } = createGateHandlers(opts.gatesStore, opts.eventsBus, broadcast, {
    planScopeCurrent: id => consult.planScopeCurrent(id),
    currentResponse: (id, subject, kind, consultationId) => {
      try {
        return attemptStore(opts.stateDb).acceptsGate(id, subject, kind, consultationId);
      } catch {
        return false;
      }
    },
    slackOpenAnswered: (row) => answerSlackOpen(slackOpen, row, support.answerGate),
    push: opts.gatePush,
    log: ctx.log,
    runSpawnedBy: (runId) => findRun(runId)?.run.spawned_by ?? null,
    runCurrentStage: (runId) => findRun(runId)?.run.current_stage ?? null,
    herdShepherd: (herdId) => opts.herdStore.get(herdId)?.shepherdSession ?? null,
    reconciler: opts.reconciler,
    resumeAgent: opts.resumeAgent,
    getAgentRecord: opts.getAgentRecord,
    runWorktree,
    resolveSubject: async (args) => {
      const liveness = await (opts.runLiveness ?? (() => getRunLiveness(undefined, undefined, openKitGateFor(opts.gatesStore))))();
      return resolveGateSubject({
        runsBySession: (sid) => findRunsBySession(sid, liveness).map((m) => ({
          runId: m.summary.id,
          status: m.summary.status,
          stale: isStaleRun(m.summary),
          worktree: m.summary.status === "running" ? runWorktree(m.summary.id) : null,
        })),
        agentBySession: (sid) => {
          const rec = getAgent(sid, opts.stateDb);
          return rec?.sessionId === sid ? { id: rec.id, subject: rec.subject ?? null } : undefined;
        },
      }, args);
    },
  });
  const herdHandlers = createHerdHandlers({
    store: opts.herdStore,
    gateStore: opts.gatesStore,
    gate: gateHandlers,
    chat: chatHandlers,
    agent: agentHandlers,
    worktree: worktreeHandlers,
    runWorktree,
    findRunningRunByWorktree,
    presenceIdentityForSession: (session) => {
      const row = presenceForSession(session, opts.stateDb);
      return row ? { handle: row.handle, baseHandle: row.baseHandle, name: row.name } : null;
    },
    mintWorkerId: (job) => mintIdentity({ base: job, name: job, sessionId: null }, opts.stateDb).id,
    identityNames: (ids) => identityNames(ids, opts.stateDb),
    resolveHandle: (x) => resolveHandle(x, opts.stateDb),
    probeInbox: async (session) => {
      const binding = resolveInbox(session);
      return binding ? probeInboxReachability(binding.socketPath) : "unreachable";
    },
    herdr: herdrRequest,
    herdrRunnerFor: (socket) => defaultHerdrRunner(socket ? { ...process.env, HERDR_SOCKET_PATH: socket } : process.env),
    lifecycle: opts.herdLifecycle,
    bg: opts.bgService,
    claims: opts.bgClaims,
    jobsRoot: opts.herdJobsRoot,
    watchdog: opts.herdWatchdog,
    log: ctx.log,
  });
  const reconcilerHandlers = createReconcilerHandlers({ reconciler: opts.reconciler });
  const bgHandlers = createBgHandlers({
    service: opts.bgService,
    claims: opts.bgClaims,
    lifecycle: opts.herdLifecycle,
  });
  const mr = createMRHandlers({ repoIndex: ctx.repoIndex, cache: ctx.cache, log: ctx.log }, broadcast);
  const discussions = createDiscussionHandlers({ repoIndex: ctx.repoIndex, cache: ctx.cache }, broadcast);
  const inbox=createInboxHandlers();
  const consult=consultHandlers(opts.stateDb, mr["mr:get"], discussions["discussions:refresh"], {
    ensureCaller, emitEvent, log:ctx.log, chains:opts.chatDeliveryChains??new Map(),
    "agent:adopt":agentHandlers["agent:adopt"],"agent:resume":agentHandlers["agent:resume"],
    "chat:sign-in":chatHandlers["chat:sign-in"],...inbox,
  });
  opts.onConsultSweep?.(consult.sweep);
  const handlers: TypedHandlers & HandlerMap = {
    ...createCacheHandlers({ cache: ctx.cache, refreshCache: ctx.refreshCache }),
    ...createHooksHandlers({
      repoIndex: ctx.repoIndex,
      checkAndRepairHooksPath: ctx.checkAndRepairHooksPath,
      startWatchingRepo: ctx.startWatchingRepo,
    }),
    ...createStatusHandlers({
      getHealth: ctx.getHealth, startedAt: ctx.startedAt, identity: ctx.identity, heartbeatSeq: ctx.heartbeatSeq,
      repoIndex: ctx.repoIndex, watchedConfigs: ctx.watchedConfigs, cache: ctx.cache, portCacheRef: ctx.portCacheRef,
      refreshStatusRef: ctx.refreshStatusRef, log: ctx.log, setLogLevel: ctx.setLogLevel, getLogLevel: ctx.getLogLevel,
    }),
    ...mr,
    ...consult.handlers,
    ...worktreeHandlers,
    "worktree:sync": worktreeSync,
    ...worktreeTriageHandlers,
    ...discussions,
    ...createMrUploadHandlers({ repoIndex: ctx.repoIndex, log: ctx.log }),
    ...createSystemProcessHandlers(systemProcessScanner, { portCacheRef: ctx.portCacheRef, cache: ctx.cache }),
    ...createSdmHandlers({ log: ctx.log }),
    ...createRunsHandlers({ log: ctx.log }, emitEvent, {
      isRunTree: (path, runRepo) => isRunTree(path, runRepo, { findTreeByPath, repoIndex: ctx.repoIndex }),
      openKitGate: openKitGateFor(opts.gatesStore),
      gateById: (id) => opts.gatesStore.get(id) ?? null,
      closeRunGates: async (runId) => {
        for (const gate of opts.gatesStore.list({ run: runId, status: ["open", "parked"] }).gates) {
          // One gate that fails to close must not leave the rest of the run's open.
          await gateHandlers["gate:close"]({ id: gate.id, reason: "abandoned" })
            .catch((err: unknown) => ctx.log.warn({ err, runId, gateId: gate.id }, "runs:abandon: a gate did not close"));
        }
      },
    }),
    ...createUsageHandlers({ log: ctx.log }),
    ...createSecretsHandlers({ log: ctx.log }),
    ...createLoginsHandlers({ log: ctx.log }),
    ...createProjectMRsHandlers({ repoIndex: ctx.repoIndex, log: ctx.log }, broadcast),
    ...createEventsHandlers(opts.eventsBus, broadcast),
    ...gateHandlers,
    ...reconcilerHandlers,
    ...herdHandlers,
    ...bgHandlers,
    ...chatHandlers,
    ...ownerHandlers(opts.stateDb, ensureCaller, (topic,data)=>{emitEvent(topic,data); void consult.sweep();}),
    ...createSlackChatHandlers({ db: opts.stateDb, emitEvent, log: ctx.log, open: slackOpen, milestones: slackOpen.milestones }),
    ...support.handlers,
    ...createSealedTextHandlers({ sealedText }),
    ...createUsageLevelHandlers({ level: realUsageLevel((message) => ctx.log.warn(message)) }),
    ...agentHandlers,
    ...paneHandlers,
    ...createEndpointHandlers({ log: ctx.log, repoIndex: ctx.repoIndex }),
    ...createSettingsHandlers(),
    ...createHomeHandlers(opts.homeSnapshot),
    ...createTeamSnapshotHandlers(opts.teamSnapshots),
    ...createReposHandlers({ ...opts.repos, emitEvent }),
    ...createWorktreePickerHandlers(),
    ...createOrgHandlers({ ...opts.repos, emitEvent, teamSnapshots: opts.teamSnapshots }),
    ...createGitStatusHandlers({ store: opts.gitBadges, sweep: opts.gitStatusSweep }),
    ...createHerdrHandlers({ start: startHerdr }),
    ...inbox,
    ...createBusyHandlers(opts.busy ?? { tracker: createBusyTracker(), pendingReady: pendingReadyCount, creating: () => false }),

    // Applies repo-tracking edits immediately (rt daemon track <repo>
    // live|poll|off) instead of waiting for the next refresh-tail reconcile.
    "freshness:reconcile": async () => {
      await reconcileFreshness({ ctx, broadcast });
      return { ok: true, data: getFreshnessSnapshot() };
    },

    // Runs the credential-health sweep on demand (RT-132), so `rt accounts
    // --recheck` doesn't have to wait for the daemon's own interval.
    "accounts-recheck": async () => {
      if (!opts.accountsSweep) return { ok: false, error: "accounts sweep not wired" };
      await opts.accountsSweep();
      return { ok: true };
    },
  };
  // A read of a port-backed command means "someone is watching", which
  // un-gates the background port scan (see pollers.ts, S058/S093). tray:status
  // stays out: the tray polls it every 10s for liveness and shows nothing
  // port-derived, and the daemon's own post-refresh status broadcast calls it.
  return wrapWithDemand(handlers, [...DEMAND_COMMANDS]);
}

/** A run's repo key is the pack manifest's repo dir (`repoIdentitySlug` of the raw id), the serialized wire, or a pre-cutover bare name; a path matches when any key rt registered it under names that repo. */
export function isRunTree(
  path: string,
  runRepo: string,
  deps: { findTreeByPath: (path: string) => { repoName: string } | null; repoIndex: () => Record<string, string> },
): boolean {
  const tree = deps.findTreeByPath(path)?.repoName;
  const keys = [
    ...(tree === undefined ? [] : [tree]),
    ...Object.entries(deps.repoIndex()).filter(([, checkout]) => checkout === path).map(([key]) => key),
  ];
  return keys.some((key) => {
    if (key === runRepo) return true;
    const parsed = parseIdentity(key);
    return parsed?.kind === "remote" && repoIdentitySlug(parsed.id) === runRepo;
  });
}

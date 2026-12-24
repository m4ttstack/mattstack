import { resumeAgentPane, resumePackEnv } from './agent-launch.ts';
import type { BoardConfig } from './config.ts';
import { reviewSkillForTab } from './data.ts';
import {
  dispatchPrompt,
  launchLegacyResume,
  launchRespond,
  launchReview,
  mrTabLabel,
  skillBindRefusal,
  statusBinPath,
  type SkillPathResolver,
} from './herdr.ts';
import { RESPOND_IN_FLIGHT } from './launch-dedup.ts';
import { launchErrorMessage } from './launch-error.ts';
import {
  laneBoardTab,
  packForLaunch,
  resolveLaunchSkill,
} from './manifest-bindings.ts';
import { projections, registerResponse } from './owner-consult.ts';
import {
  readRespondStates,
  respondFilePath,
  respondFreshDispatchFields,
  writeRespondState,
} from './respond-state.ts';
import {
  readReviewStates,
  reviewFilePath,
  reviewReportPath,
  writeReviewState,
} from './review-state.ts';
import { resolveSkillPath } from './skill-path.ts';
import {
  FRESH_RUN_PANE,
  getStateDb,
  lastRunPane,
  readByHandle,
  undoResponseLaunch,
} from './state/index.ts';
import {
  deleteKvValue,
  getKvValue,
  listKvValues,
  setKvValueIfAbsent,
} from './state/kv-blob.ts';
import { stateWriterLeaseIo } from './state/writer-lease.ts';

/** How the re-review actually started. Callers that only want the board's
    optimistic response ignore this; triage awaits it to learn whether the pane
    came up at all. */
export type ReReviewLaunch =
  | { kind: 'resumed' }
  | { kind: 'launched' }
  | { kind: 'error'; message: string };

/** The skill and pack a launch resolves for one board tab (or none). */
export interface TabLaunch {
  skill: string;
  pack?: string;
}

/** A review launch for board tab `tab`: the tab's `reviewSkill` when it
    names one, else the pack's `board:review` binding; the pack is the tab's,
    else the active team's pack, either way. */
export function reviewLaunchForTab(
  cfg: BoardConfig,
  mrUrl: string,
  tab: string | undefined,
  mattstackHome?: string
): TabLaunch {
  const pack = packForLaunch(cfg, tab) ?? undefined;
  const skill = reviewSkillForTab(cfg, tab, mrUrl, (kind, url, t) =>
    resolveLaunchSkill(kind, url, cfg, packForLaunch(cfg, t), mattstackHome)
  );
  return { skill, pack };
}

/** The launch settings every board launch shares, from the board's config. */
interface LaunchCtx {
  cwd: string;
  /** The serialized rt repo identity (`repoIdentityField`'s output), threaded
      to startAgentPane as `repo` -- never a bare GitLab project path. */
  repo: string;
  workspaceLabel: string;
  author?: string;
  /** cswap account, --model, and --effort forwarded to launchReview's
      startAgentPane call (the board.agent.* settings). Unused on the legacy
      resume path, which takes claudeCommand below instead. */
  account?: string;
  model?: string;
  effort?: string;
  /** Verbatim claudeCommand escape hatch (config.claudeCommand), forwarded to
      the legacy resume path only -- the rt agent daemon path above has no
      field for an arbitrary shell command, so it uses account/model/effort. */
  claudeCommand?: string;
  /** Operator note from the human who launched the re-review (see operatorNoteParagraph). */
  note?: string;
}

/** A re-review's settings. The skill and pack come from the board tab the
    lane launched from, else `boardTabId` (the tab asking, absent for
    triage), resolved through `forTab`. */
export interface ReReviewCtx extends LaunchCtx {
  /** false launches a plain first review instead of the re-review framing
      (a peer's first-look ask). Absent means re-review. */
  reReview?: boolean;
  boardTabId?: string;
  forTab(tab: string | undefined): TabLaunch;
}

/** A peer respond ask's settings: it has no board tab, so the caller
    resolves the skill and pack up front. */
export interface RespondAskCtx extends LaunchCtx {
  skill: string;
  /** Team pack the launched wrapper resolves bindings with; rides the pane as MATTSTACK_PACK. */
  pack?: string;
}

/** Seams for the herdr launchers and the review state store, so tests can drive
    the decision without spawning panes or touching the real state dir. */
export interface ReReviewIo {
  launchLegacyResume: typeof launchLegacyResume;
  launchReview: typeof launchReview;
  resumeAgentPane: typeof resumeAgentPane;
  writeReviewState: typeof writeReviewState;
  readReviewStates: typeof readReviewStates;
  reviewFilePath: typeof reviewFilePath;
}

export const defaultReReviewIo: ReReviewIo = {
  launchLegacyResume,
  launchReview,
  resumeAgentPane,
  writeReviewState,
  readReviewStates,
  reviewFilePath,
};

/** Start a re-review of an MR: resume the prior session if there is one, else
    launch a fresh review with the re-review framing. Unlike the board's other
    launches this awaits the pane and settles the state file before returning,
    so a caller that needs the outcome (triage) can have it; the HTTP handler
    keeps its optimistic response by calling this with `void`.

    Note this does NOT dedup against a live review. The server focuses the
    existing tab before it ever gets here, and triage refuses a nudge outright
    while a review is in flight.

    Resume is THREE-way: an agentId on file resumes through the rt agent
    daemon (resumeAgentPane); a bare sessionId (a state that predates rt agent
    adoption, or that raced this rollout) resumes the legacy way
    (launchLegacyResume, `claude --resume`); neither on file launches a fresh
    review with the re-review framing (the wrapper reads any prior report at
    reportPath, and falls back to a normal review if the author hasn't acted).
    Both resume arms carry the SAME re-review prompt, built once below. */
export async function launchReReview(
  mrUrl: string,
  iid: number,
  ctx: ReReviewCtx,
  io: ReReviewIo = defaultReReviewIo,
  resolvePath: SkillPathResolver = resolveSkillPath
): Promise<ReReviewLaunch> {
  const existing = io.readReviewStates().get(mrUrl);
  const statePath = io.reviewFilePath(mrUrl);
  const boardTabId = laneBoardTab(existing?.boardTabId, ctx.boardTabId);
  const { skill, pack } = ctx.forTab(boardTabId);
  const lane = { boardTabId: boardTabId ?? '', noPack: !pack };
  let prompt: string;
  try {
    prompt = await dispatchPrompt(
      'board:review',
      {
        mrUrl,
        statePath,
        statusBin: statusBinPath(),
        reportPath: reviewReportPath(statePath),
        skill,
        reReview: ctx.reReview ?? true,
        note: ctx.note,
      },
      resolvePath
    );
  } catch (err) {
    const message = launchErrorMessage('re-review', err);
    io.writeReviewState(statePath, {
      mrUrl,
      iid,
      status: 'error',
      message,
      ...lane,
    });
    return { kind: 'error', message };
  }

  if (existing?.agentId) {
    io.writeReviewState(statePath, {
      status: 'reviewing',
      runStartedAt: Date.now(),
      ...lane,
    });
    try {
      const result = await io.resumeAgentPane({
        agentId: existing.agentId,
        prompt,
        workspaceLabel: ctx.workspaceLabel,
        tabLabel: mrTabLabel(iid, ctx.author, 'RE'),
        env: resumePackEnv(pack),
      });
      if (!result.focusedExisting) {
        io.writeReviewState(statePath, {
          status: 'reviewing',
          tabId: result.tabId,
          workspaceId: result.workspaceId,
          agentId: result.agentId,
          paneId: result.paneId,
        });
      }
      return { kind: 'resumed' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`re-review resume failed: ${message}`);
      io.writeReviewState(statePath, {
        status: 'error',
        message: launchErrorMessage('re-review', err),
      });
      return { kind: 'error', message };
    }
  }

  if (existing?.sessionId) {
    io.writeReviewState(statePath, {
      status: 'reviewing',
      runStartedAt: Date.now(),
      ...lane,
    });
    try {
      const { tabId, workspaceId } = await io.launchLegacyResume({
        mrUrl,
        iid,
        cwd: ctx.cwd,
        repo: ctx.repo,
        workspaceLabel: ctx.workspaceLabel,
        statePath,
        sessionId: existing.sessionId,
        workspaceKind: 'review',
        prompt,
        tabPrefix: 'RE',
        author: ctx.author,
        claudeCommand: ctx.claudeCommand,
        pack,
      });
      io.writeReviewState(statePath, {
        status: 'reviewing',
        tabId,
        workspaceId,
      });
      return { kind: 'resumed' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`re-review resume failed: ${message}`);
      io.writeReviewState(statePath, {
        status: 'error',
        message: launchErrorMessage('re-review', err),
      });
      return { kind: 'error', message };
    }
  }

  io.writeReviewState(statePath, {
    mrUrl,
    iid,
    status: 'queued',
    runStartedAt: Date.now(),
    ...FRESH_RUN_PANE,
    ...lane,
  });
  try {
    const result = await io.launchReview({
      mrUrl,
      iid,
      cwd: ctx.cwd,
      repo: ctx.repo,
      workspaceLabel: ctx.workspaceLabel,
      statePath,
      skill,
      reReview: ctx.reReview ?? true,
      author: ctx.author,
      account: ctx.account,
      model: ctx.model,
      effort: ctx.effort,
      note: ctx.note,
      pack,
    });
    io.writeReviewState(
      statePath,
      result.focusedExisting
        ? { status: 'queued', ...lastRunPane(existing) }
        : {
            status: 'queued',
            tabId: result.tabId,
            workspaceId: result.workspaceId,
            agentId: result.agentId,
            paneId: result.paneId,
          }
    );
    return { kind: 'launched' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`re-review launch failed: ${message}`);
    io.writeReviewState(statePath, {
      status: 'error',
      message: launchErrorMessage('re-review', err),
    });
    return { kind: 'error', message };
  }
}

/** Seams for the respond-ask launcher, mirroring ReReviewIo. */
export interface RespondAskIo {
  stateDb: typeof getStateDb;
  registerResponse: typeof registerResponse;
  undoResponseLaunch: typeof undoResponseLaunch;
  readRespondStates: typeof readRespondStates;
  launchRespond: typeof launchRespond;
  respondFilePath: typeof respondFilePath;
  writeRespondState: typeof writeRespondState;
}

export const defaultRespondAskIo: RespondAskIo = {
  stateDb: getStateDb,
  registerResponse,
  undoResponseLaunch,
  readRespondStates,
  launchRespond,
  respondFilePath,
  writeRespondState,
};

/** Start a respond pane for a peer's respond-request, awaited so triage can
    learn whether it came up. Fresh launch only: the guardrail already rejects
    while a respond is in flight, and a done/errored lane wants the wrapper's
    own fresh triage, not a resumed session. */
export async function launchRespondAsk(
  mrUrl: string,
  iid: number,
  ctx: RespondAskCtx,
  io: RespondAskIo = defaultRespondAskIo,
  resolvePath: SkillPathResolver = resolveSkillPath
): Promise<ReReviewLaunch> {
  const existing = io.readRespondStates().get(mrUrl);
  const statePath = io.respondFilePath(mrUrl);
  const refusal = await skillBindRefusal(ctx.skill, resolvePath);
  if (
    responseStarting(mrUrl, io.stateDb()) ||
    io.readRespondStates().get(mrUrl)?.responseId !== existing?.responseId
  )
    return { kind: 'error', message: 'Response already starting' };
  if (refusal) {
    const message = launchErrorMessage('respond', refusal);
    io.writeRespondState(statePath, { mrUrl, iid, status: 'error', message });
    return { kind: 'error', message };
  }
  return launchFreshResponse(mrUrl, iid, ctx, {}, io, resolvePath);
}

// Hold the reservation through agent:start and registration, before there
// is a tab to focus. Peer requests and local clicks share this boundary.
const startingResponses = new Set<string>();
export function responseStarting(mrUrl: string, db = getStateDb()) {
  return (
    startingResponses.has(mrUrl) || !!getKvValue(launchJournal, mrUrl, null, db)
  );
}

// The new pane needs its handle before it can start. Keep the old row until
// rt commits the replacement, including across a Board process restart.
const launchJournal = 'respond-launch';
interface PendingLaunch {
  id: string;
  pid: number;
  path: string;
  key: { repo: string; iid: number };
  previous: { responseId?: string } | null;
}
export async function recoverResponseLaunches(
  db: ReturnType<typeof getStateDb>,
  project = projections,
  otherProcessLive = (pid: number) =>
    pid !== process.pid &&
    stateWriterLeaseIo({ pid: process.pid, rank: 0, db }).alive(pid)
) {
  for (const [mrUrl, raw] of listKvValues(launchJournal, db)) {
    const { id, pid, path, key, previous } = raw as PendingLaunch;
    // Peer triage also launches responses from a separate process.
    if (startingResponses.has(mrUrl) || (pid && otherProcessLive(pid)))
      continue;
    const [active] = await project([key]);
    if (!active) continue;
    db.transaction(() => {
      // Another sweep may have recovered this reservation and a new pane
      // may already hold the same MR while the projection was in flight.
      if (
        getKvValue<PendingLaunch | null>(launchJournal, mrUrl, null, db)?.id !==
        id
      )
        return;
      const state = readByHandle(path, db) as { responseId?: string } | null;
      if (
        previous?.responseId &&
        state?.responseId === id &&
        (active.latestResponseId ?? active.responseId) === previous.responseId
      )
        undoResponseLaunch(path, id, previous, db);
      deleteKvValue(launchJournal, mrUrl, db);
    }).immediate();
  }
}

export async function launchFreshResponse(
  mrUrl: string,
  iid: number,
  ctx: RespondAskCtx,
  options: {
    boardTabId?: string;
    person?: string;
    responseRound?: number;
    rollback?: () => void;
  },
  io: RespondAskIo = defaultRespondAskIo,
  resolvePath: SkillPathResolver = resolveSkillPath
): Promise<ReReviewLaunch> {
  const existing = io.readRespondStates().get(mrUrl);
  const statePath = io.respondFilePath(mrUrl);
  const { person, responseRound } = options;
  const responseId = crypto.randomUUID();
  const db = io.stateDb();
  // Reserve by MR across server and triage processes. A failed replacement
  // retains this slot until recovery determines which registration committed.
  let reserved: boolean;
  try {
    reserved = db
      .transaction(() => {
        if (
          io.readRespondStates().get(mrUrl)?.responseId !== existing?.responseId
        )
          return false;
        return setKvValueIfAbsent(
          launchJournal,
          mrUrl,
          {
            id: responseId,
            pid: process.pid,
            path: statePath,
            key: { repo: ctx.repo, iid },
            previous: existing ?? null,
          } satisfies PendingLaunch,
          db
        );
      })
      .immediate();
  } catch (err) {
    options.rollback?.();
    return { kind: 'error', message: launchErrorMessage('respond', err) };
  }
  if (!reserved) {
    options.rollback?.();
    return { kind: 'error', message: 'Response already starting' };
  }
  startingResponses.add(mrUrl);
  let paneStarted = false;
  let committed = false;
  try {
    io.writeRespondState(statePath, {
      mrUrl,
      iid,
      responseId,
      responseRepo: ctx.repo,
      status: 'queued',
      ...FRESH_RUN_PANE,
      boardTabId: options.boardTabId ?? '',
      noPack: !ctx.pack,
      person: person ?? null,
      responseRound: responseRound ?? null,
      gateId: null,
      pendingReReview: [],
      startedAt: Date.now(),
    });
    const result = await io.launchRespond(
      {
        ...ctx,
        mrUrl,
        iid,
        statePath,
        ...respondFreshDispatchFields(
          existing,
          responseRound,
          person,
          responseId
        ),
      },
      undefined,
      resolvePath
    );
    const current = () => io.readRespondStates().get(mrUrl);
    const launched = current();
    if (launched?.responseId !== responseId)
      return { kind: 'error', message: 'Superseded response' };
    if (result.focusedExisting) {
      options.rollback?.();
      io.undoResponseLaunch(statePath, responseId, existing ?? null);
      return { kind: 'launched' };
    }
    paneStarted = true;
    // Persist the pane before committing registration. No fallible state
    // write after registration may roll the launch or its round back.
    io.writeRespondState(statePath, {
      status: launched.status,
      sessionId: result.sessionId,
      tabId: result.tabId,
      workspaceId: result.workspaceId,
      agentId: result.agentId,
      paneId: result.paneId,
    });
    let message: string | undefined;
    try {
      if (!result.agentId) throw Error('Missing responder identity');
      await io.registerResponse({
        responseId,
        agentId: result.agentId,
        key: { repo: ctx.repo, iid },
        mrUrl,
        person,
      });
    } catch (e) {
      message = 'Response registration failed. ' + String(e);
    }
    const active = current();
    if (active?.responseId !== responseId)
      return { kind: 'error', message: 'Superseded response' };
    committed = !message;
    if (message && RESPOND_IN_FLIGHT.has(active.status))
      io.writeRespondState(statePath, { status: 'error', message });
    return message ? { kind: 'error', message } : { kind: 'launched' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('respond launch failed: ' + message);
    if (
      !paneStarted &&
      io.readRespondStates().get(mrUrl)?.responseId === responseId
    ) {
      options.rollback?.();
      if (existing) io.undoResponseLaunch(statePath, responseId, existing);
      else
        io.writeRespondState(statePath, {
          status: 'error',
          responseId: null,
          responseRepo: null,
          person: null,
          responseRound: null,
          message: launchErrorMessage('respond', err),
        });
    }
    return { kind: 'error', message };
  } finally {
    startingResponses.delete(mrUrl);
    if (!existing?.responseId || !paneStarted || committed) {
      try {
        deleteKvValue(launchJournal, mrUrl, db);
      } catch (err) {
        console.error('Response journal cleanup failed', err);
      }
    }
  }
}

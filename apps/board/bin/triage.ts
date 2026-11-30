// Headless policy engine, second entry point of this repo (working name).
// rt cron is the intended caller (spec §5); a human running it by hand gets
// the same one idempotent evaluation pass. The board server NEVER runs this.
import { deckAppUrl } from '@mattstack/app-server/event-bridge';
import { GitLabProvider, parseRepoId, type MRDetail } from '@mattstack/glance';
import {
  activeTeam,
  listOrgs,
  readDiscussions,
  readProjectMRs,
  textSeal,
} from '@mattstack/rt-client';
import {
  FORGE_NOT_YET,
  gitlabOnly,
  loadAgentSettings,
  loadConfig,
  loadGitLabToken,
  loadSwitchboardToken,
  repoIdentityField,
} from '../src/config.ts';
import { buildBoard, projectPathFromWebUrl } from '../src/data.ts';
import {
  doctorFilePath,
  readDoctorStates,
  writeDoctorState,
} from '../src/doctor-state.ts';
import { launchDoctor, mrTabOpen, sendPaneText } from '../src/herdr.ts';
import {
  casLatch,
  putLatchRow,
  readLatchRow,
  readLatchRows,
} from '../src/latch/latch-state.ts';
import { packForLaunch } from '../src/manifest-bindings.ts';
import {
  declineRespondAsks,
  type AskActionDeps,
} from '../src/peer/ask-actions.ts';
import { openAskTitle } from '../src/peer/ask-inbox.ts';
import { makeSwitchboardClient } from '../src/peer/client.ts';
import { runPeerTick } from '../src/peer/inbox.ts';
import { makeAskLauncher, makeRepoForMrUrl } from '../src/peer/launch-ask.ts';
import {
  boardMaterializeDeps,
  openInTick,
} from '../src/peer/materialize-deps.ts';
import {
  markNudgeHandled,
  markNudgeNotified,
  readNudges,
  reviewerDisplayName,
} from '../src/peer/nudges.ts';
import { drainOutbox, enqueueOutbox } from '../src/peer/outbox.ts';
import {
  outcomePreparer,
  outcomePublisher,
  peerUsername,
} from '../src/peer/sealed-send.ts';
import { readRespondStates } from '../src/respond-state.ts';
import { launchReReview, reviewLaunchForTab } from '../src/review-launch.ts';
import {
  dropPrunedReviewState,
  readPrunedReviewStates,
  readReviewStates,
  resurrectReviewState,
} from '../src/review-state.ts';
import { daemonOwnerIo, ownMrFacts } from '../src/run-owner-io.ts';
import { createBoardAttendants } from '../src/triage/attendant.ts';
import { appendAudit } from '../src/triage/audit.ts';
import {
  loadPeerAsksAlwaysAllow,
  loadPeerAsksConfig,
  loadReReviewConfig,
  loadTriageConfig,
} from '../src/triage/config.ts';
import type { OwnMrFacts } from '../src/triage/edge.ts';
import { triageForgePlan, unparsedRedLines } from '../src/triage/forge-plan.ts';
import { latchPassSetup } from '../src/triage/latch-setup.ts';
import {
  latchInScope,
  runLatchPass,
  type LatchMrFacts,
} from '../src/triage/latch.ts';
import {
  CRON_CLAIM_STALE_MS,
  readMemory,
  releaseCron,
  tryClaimCron,
  writeMemory,
} from '../src/triage/memory-store.ts';
import {
  askNotice,
  boardAskLink,
  boardMrLink,
  notifyEscalation,
} from '../src/triage/notify.ts';
import { runNudgePass } from '../src/triage/nudge.ts';
import {
  claimCronWaiting,
  needsOwnMrs,
  triageShouldRun,
} from '../src/triage/peer-pass.ts';
import { collectProjectPRs } from '../src/triage/projects.ts';
import { resolveDispatchIdentity, runTriage } from '../src/triage/run.ts';
import { triageOwns } from '../src/triage/seat.ts';

// A peer pass is only useful on a board that peers. Checked before the claim
// so a machine outside any team, or without a token, exits quietly without
// queueing behind a full pass.
async function peerPreflight(): Promise<boolean> {
  try {
    return listOrgs().length > 0 && !!(await loadSwitchboardToken());
  } catch {
    return false;
  }
}

// Decide whether to run BEFORE taking the lock, because process.exit() skips
// finally blocks and would strand the lock file. Three switches: board.triage
// gates the doctor sweep, board.reReview the latch pass, board.peerAsks the
// automatic nudge pass. A full run needs any one of them; --peer (the
// board-peer cron trigger) needs board.peerAsks.
const peerMode = process.argv.includes('--peer');
const triage = loadTriageConfig();
const reReview = loadReReviewConfig();
const peerAsks = loadPeerAsksConfig();
if (
  !triageShouldRun(peerMode, {
    triage: triage.enabled,
    reReview: reReview.enabled,
    peerAsks: peerAsks.enabled,
  })
)
  process.exit(0);

// One run at a time: a slow run plus a fresh trigger must not interleave
// dispatches. A stale claim (crashed run) is reclaimed. Both passes wait for a
// held claim: a full pass that exits behind a short peer pass would leave its
// doctor and latch work for the next MR change.
if (peerMode && !(await peerPreflight())) process.exit(0);

const lockToken = await claimCronWaiting({
  tryClaim: tryClaimCron,
  maxWaitMs: peerMode ? CRON_CLAIM_STALE_MS : 30_000,
});
if (lockToken === false) {
  process.exit(0);
}

try {
  const boardConfig = loadConfig();
  // Triage has no board tab: a re-review keeps its lane's, everything else
  // carries the default pack.
  const launchPack = packForLaunch(boardConfig, undefined);
  const memory = readMemory();

  // The same deck lookup the server's gate bridge rule uses, made at most
  // once per run and only when something actually notifies. Null (deck not
  // answering) sends the notification without a click target.
  let boardUrl: Promise<string | null> | undefined;
  const boardLinkFor = async (mrUrl: string): Promise<string | null> => {
    boardUrl ??= deckAppUrl('board');
    const base = await boardUrl;
    return base ? boardMrLink(base, mrUrl) : null;
  };
  const notify = async (title: string, message: string, mrUrl: string) => {
    if (triage.notify !== 'rt') return;
    await notifyEscalation(title, message, triage.notify, {
      url: await boardLinkFor(mrUrl),
    });
  };

  const repoForMrUrl = makeRepoForMrUrl(boardConfig);

  // The forge username triage owns PRs as (the GitLab token's user, or on
  // GitHub the team record's), cached on GitLab so steady-state runs are
  // pure socket reads. An MR is triage's only when this user AND the seat
  // authored it (triageOwns), so a seatless board runs no auto-doctor and
  // no respond ask.
  // Throw rather than process.exit(1) on a resolution failure: an exit here
  // would skip the finally block and strand the lock until the stale window
  // reclaims it.
  let username = '';
  const resolveUsername = async (): Promise<string> => {
    const resolved = await resolveDispatchIdentity(memory, async () => {
      const token = await loadGitLabToken();
      if (!token)
        throw new Error('triage: no gitlab token available for identity');
      return new GitLabProvider(gitlabOnly(boardConfig), token).validateToken();
    });
    if (!resolved)
      throw new Error('triage: no gitlab token available for identity');
    return resolved;
  };
  const plan = peerMode
    ? null
    : triageForgePlan(boardConfig, () => activeTeam().username);
  if (plan) {
    for (const line of plan.lines) console.log(line);
    if (plan.identity === 'gitlab-token') username = await resolveUsername();
    else if (plan.identity) username = plan.identity.recorded;
  }
  const asks = peerMode || (plan !== null && plan.asks);

  // SCOPE (review fix 1): triage's MR scope is deliberately the BOARD's
  // visibility scope -- buildBoard applies the member, own-draft, stale-window,
  // ticket-prefix, and project filters -- intersected with triageOwns.
  // Tradeoff: an own MR the board filters out (stale, wrong ticket prefix, or
  // a draft when config.defaultMember differs from the triage identity) is out
  // of auto-triage reach. In exchange, every doctor state and held draft the
  // engine writes lives inside the window the board renders, so the board's
  // prune sweeps (server.ts /data.json) can never silently delete live auto
  // state, the in-flight dedup always sees what the board sees (no duplicate
  // panes), and the concurrency cap never undercounts.
  const fetchOwnMrs = async (): Promise<OwnMrFacts[]> => {
    const { prs, tags, windows } = await collectProjectPRs(
      boardConfig,
      readProjectMRs
    );
    return buildBoard(prs, boardConfig, undefined, tags, windows)
      .filter(
        m => !!m.webUrl && triageOwns(m, boardConfig.defaultMember, username)
      )
      .map(m => ownMrFacts({ ...m, webUrl: m.webUrl! }));
  };

  // The latch pass's mirror image of fetchOwnMrs: MRs this board reviewed
  // rather than the MRs this identity authored (latchInScope says which).
  const fetchLatchMrs = async (): Promise<LatchMrFacts[]> => {
    const { prs, tags, windows } = await collectProjectPRs(
      boardConfig,
      readProjectMRs
    );
    const heads = new Map(prs.map(p => [p.webUrl, p.sha]));
    return latchInScope(
      buildBoard(prs, boardConfig, undefined, tags, windows),
      {
        rows: readLatchRows(),
        states: readReviewStates(),
        pruned: readPrunedReviewStates(),
      }
    ).map(m => ({
      mrUrl: m.webUrl!,
      iid: m.iid,
      projectId:
        boardConfig.forge.kind === 'gitlab'
          ? parseRepoId(m.repositoryId)
          : null,
      projectPath: projectPathFromWebUrl(m.webUrl!, boardConfig) ?? '',
      // Encoded, not the bare rtRepos value: readDetail below passes this
      // straight to readDiscussions, which is daemon-identity-keyed.
      rtRepo: repoIdentityField(m.rtRepo) ?? '',
      approvedBySelf: m.reviews.approvedBy.some(
        r => r.username.toLowerCase() === username.toLowerCase()
      ),
      headSha: heads.get(m.webUrl) ?? null,
      author: m.author?.username ?? null,
    }));
  };

  if (plan && plan.identity !== null) {
    const logsUnparsedReds = plan.identity !== 'gitlab-token';
    const result = await runTriage({
      triage,
      doctorCwd: boardConfig.doctorCwd || boardConfig.reviewCwd,
      doctorsWorkspace: boardConfig.doctorsWorkspace,
      ...loadAgentSettings(),
      repoForMr: repoForMrUrl,
      // Same resolved identity fetchOwnMrs just filtered by (MAT-351 re-check).
      identity: username,
      fetchOwnMrs: logsUnparsedReds
        ? async () => {
            const mrs = await fetchOwnMrs();
            for (const line of unparsedRedLines(mrs)) console.log(line);
            return mrs;
          }
        : fetchOwnMrs,
      readDoctorStates,
      launchDoctor,
      pack: launchPack ?? undefined,
      writeDoctorState,
      doctorFilePath: mrUrl => doctorFilePath(mrUrl),
      appendAudit,
      notify,
      memory,
      writeMemory,
      readFreshMemory: readMemory,
      sendPaneText,
      doctorTabOpen: iid => mrTabOpen(boardConfig.doctorsWorkspace, iid),
      now: () => Date.now(),
      attendants: createBoardAttendants(),
      ...daemonOwnerIo(boardConfig),
    });
    console.log(
      `triage: dispatched ${result.dispatched}, escalated ${result.escalated}, skipped ${result.skipped}`
    );
  }

  const switchboardToken = await loadSwitchboardToken();
  if (listOrgs().length > 0 && switchboardToken) {
    const client = makeSwitchboardClient(
      boardConfig.switchboard.url,
      switchboardToken
    );
    if (peerMode)
      await runPeerTick(
        client,
        boardMaterializeDeps(line => console.error(line))
      );
    let ownUrls = new Set<string>();
    let nudgeReady = asks;
    const markHandled: AskActionDeps['markNudgeHandled'] = (
      id,
      r,
      reason,
      opts
    ) => markNudgeHandled(id, r, reason, undefined, undefined, opts);
    const publishOutcome = outcomePublisher(
      outcomePreparer(
        {
          seal: a => textSeal(a),
          self: () => peerUsername(boardConfig.defaultMember),
        },
        draft => enqueueOutbox(draft)
      )
    );
    if (peerMode && boardConfig.forge.kind === 'github') {
      await declineRespondAsks(
        {
          readNudges,
          markNudgeHandled: markHandled,
          publishOutcome,
        },
        FORGE_NOT_YET
      );
    } else if (nudgeReady && (!peerMode || needsOwnMrs(readNudges()))) {
      try {
        if (peerMode) username = await resolveUsername();
        ownUrls = new Set((await fetchOwnMrs()).map(m => m.mrUrl));
      } catch (err) {
        if (!peerMode) throw err;
        // An empty set would reject a pending respond ask as not-your-mr.
        nudgeReady = false;
        console.error(
          `peer pass: own MRs unavailable, respond asks wait (${err instanceof Error ? err.message : String(err)})`
        );
      }
    }
    if (nudgeReady) {
      const nudgeResult = await runNudgePass({
        readNudges,
        markNudgeHandled: markHandled,
        readReviewStates,
        readRespondStates,
        isOwnMr: mrUrl => ownUrls.has(mrUrl),
        launchAsk: makeAskLauncher(boardConfig),
        alwaysAllow: loadPeerAsksAlwaysAllow(),
        markNudgeNotified: id => markNudgeNotified(id),
        // Best effort: runNudgePass awaits this before marking the ask
        // notified, so a throw here would abort the pass.
        notifyAsk: async n => {
          try {
            boardUrl ??= deckAppUrl('board');
            const base = await boardUrl;
            const fromName =
              reviewerDisplayName(n.from, boardConfig.members, new Map()) ??
              n.from;
            const { title, message } = askNotice(
              { ...n, title: await openAskTitle(n, openInTick) },
              fromName
            );
            await notifyEscalation(title, message, 'rt', {
              url: base ? boardAskLink(base, n.id) : null,
              category: 'peer-ask',
            });
          } catch {
            // the held ask still shows in the inbox
          }
        },
        publishOutcome,
        memory,
        cfg: { ...triage, enabled: peerAsks.enabled },
        appendAudit,
        notify,
        now: () => Date.now(),
      });
      await drainOutbox(d => client.publish(d));
      console.log(
        `nudges: dispatched ${nudgeResult.dispatched}, rejected ${nudgeResult.rejected}, expired ${nudgeResult.expired}, held ${nudgeResult.held}, skipped ${nudgeResult.skipped}`
      );
    }
  }

  // Both passes bank cooldown and budget counters into the same memory, and
  // this one runs whether or not a switchboard is configured, so the persist
  // below sits outside that block.
  const latch =
    plan && reReview.enabled
      ? latchPassSetup(
          {
            config: boardConfig,
            plan,
            gitlabToken:
              plan.latch && boardConfig.forge.kind === 'gitlab'
                ? await loadGitLabToken()
                : null,
            username,
          },
          {
            appendAudit,
            now: () => Date.now(),
            log: line => console.log(line),
          }
        )
      : null;
  if (latch) {
    try {
      const latchResult = await runLatchPass({
        readReviewStates,
        readPrunedReviewStates,
        resurrectReviewState,
        dropPrunedReviewState,
        fetchLatchMrs: async () => latch.scope(await fetchLatchMrs()),
        readDetail: async mr => {
          const res = await readDiscussions(mr.rtRepo, mr.iid);
          if (!res.ok || !res.data) return null;
          return { discussions: res.data.discussions } as MRDetail;
        },
        gateway: latch.gateway,
        self: latch.self,
        launchReReview: (mrUrl, iid) =>
          launchReReview(mrUrl, iid, {
            cwd: boardConfig.reviewCwd,
            repo: repoForMrUrl(mrUrl),
            workspaceLabel: boardConfig.reviewsWorkspace,
            forTab: tab => reviewLaunchForTab(boardConfig, mrUrl, tab),
            ...loadAgentSettings(),
            claudeCommand: boardConfig.claudeCommand,
          }),
        memory,
        cfg: triage,
        reReview,
        appendAudit,
        notify,
        notifyStuck: async (title, message, mrUrl) =>
          notifyEscalation(title, message, 'rt', {
            url: await boardLinkFor(mrUrl),
          }),
        countNew: latch.countNew,
        readLatchRow: mrUrl => readLatchRow(mrUrl),
        casLatch: (mrUrl, from, patch, at, opts) =>
          casLatch(mrUrl, from, patch, at, undefined, opts),
        putLatchRow: row => putLatchRow(row),
        now: () => Date.now(),
      });
      console.log(`latch pass: ${JSON.stringify(latchResult)}`);
    } catch (err) {
      // The pass makes many unguarded GitLab calls. A throw here must not cost
      // BOTH passes their cooldown and budget counters, which the persist
      // below banks.
      console.error(`latch pass failed: ${err}`);
    }
  }
  writeMemory(memory);
} finally {
  releaseCron(lockToken);
}

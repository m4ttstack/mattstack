import { useCallback, useEffect, useRef, useState } from 'react';

import type { BoardMR } from '../../data.ts';
import { getData, getMember, postAction, type ActionResult } from '../api.ts';
import type { BoardData, BoardMRWithReview } from '../types.ts';
import { setSlackMarks } from './format.ts';
import { runLaunchFlow, type LaunchFlowDeps } from './launch-flow.ts';
import {
  anyActive,
  clearServerTruth,
  EMPTY_OPTIMISTIC,
  laneMark,
  nextMergeLapse,
  rollback,
  setQueued,
  settleMerging,
  type Axis,
  type Merging,
  type OptimisticState,
} from './optimistic.ts';
import { skipWhileBusy } from './poll-guard.ts';
import { pushSyncLine, resetSyncLines } from './sync-lines.ts';

/** Thin useState/useEffect wrapper over the pure optimistic-lifecycle
    functions: tracks the queued/error-rollback state for the review/respond/
    doctor axes, clears an axis's optimistic entry once the server reports a
    real status for it, and derives the fast-poll predicate. */
export function useOptimisticLifecycle(data: BoardData | null) {
  const [state, setState] = useState<OptimisticState>(EMPTY_OPTIMISTIC);

  // Drop optimistic entries once the server has real state for that axis.
  useEffect(() => {
    if (!data) return;
    setState(s => clearServerTruth(s, data.mrs));
  }, [data]);

  const queue = useCallback(
    (
      axis: Axis,
      url: string,
      status?: 'queued' | 'syncing',
      prior: string | null = null
    ) => {
      setState(s => setQueued(s, axis, url, status, prior));
    },
    []
  );

  const rollbackOne = useCallback((axis: Axis, url: string) => {
    setState(s => rollback(s, axis, url));
  }, []);

  const active = anyActive(state, data?.mrs ?? []);

  return { state, setQueued: queue, rollback: rollbackOne, active };
}

/** The MRs the board has fired a merge on and not yet seen leave, for
    overlayMerging; settled against every fresh load and when a hold lapses. */
export function useMerging(data: BoardData | null) {
  const [merging, setMerging] = useState<Merging>(new Map());

  useEffect(() => {
    if (!data) return;
    const settle = () =>
      setMerging(s => settleMerging(s, data.mrs, Date.now()));
    settle();
    const wait = nextMergeLapse(merging, Date.now());
    if (wait === null) return;
    const t = setTimeout(settle, wait);
    return () => clearTimeout(t);
  }, [data, merging]);

  const start = useCallback((url: string) => {
    setMerging(s => new Map(s).set(url, Date.now()));
  }, []);

  const fail = useCallback((url: string) => {
    setMerging(s => new Map([...s].filter(([u]) => u !== url)));
  }, []);

  return { merging, start, fail };
}

/** While the tab is hidden, the 60s poll loads on every HIDDEN_POLL_TICKSth
    tick instead of every tick -- 5 ticks at 60s each is a 5 minute cadence. */
const HIDDEN_POLL_TICKS = 5;

/** Owns the board's data-fetching mechanics: the initial load plus 60s poll
    and visibilitychange re-poll, the SSE /events push, a scoped single-member
    poll every 15s (skipped for the "all" view), and refreshNow/refreshing for
    the manual refresh button. Mechanical move of Board's former load/
    fetchMember/mergeMember state and effects, now going through getData/
    getMember instead of an inline fetch.

    Judgment call: the fast-poll-while-active interval (poll every 4s while a
    review/respond/doctor run is in flight) stays as a plain useEffect in
    Board.tsx rather than moving in here. That predicate comes from
    useOptimisticLifecycle(data) -- and data is this hook's own output, so
    useBoardData would need its own return value as an input to compute the
    thing it needs as an argument to itself. Resolving that cleanly would mean
    either folding useOptimisticLifecycle's state into this hook (a redesign
    of Task 11's hook, out of scope here) or bridging the value through an
    extra ref+effect (adds a state most likely to introduce ordering bugs).
    Board.tsx keeping that one small effect, wired to this hook's `load`, is
    the same shape of exception the brief already grants the member-poll for
    the same underlying reason: a piece of state that only exists outside this
    hook. Behavior is unchanged from today either way.

    `onData`, if given, runs synchronously right after a successful load sets
    `data` -- Board.tsx uses it to re-resolve the view-state member against
    the fresh roster. That has to happen in the SAME callback as `setData`
    (not a separate `useEffect` keyed on `data`): React batches sibling
    setState calls made in one callback into one render, so both land
    together the instant data arrives -- splitting it into an effect would
    insert an extra render where the board briefly shows the stale ("all")
    member before snapping to the resolved one. Pass a referentially stable
    callback (empty deps) or every effect keyed on `load` below tears down
    and rebuilds on every render. */
export function useBoardData(
  member: string,
  onData?: (d: BoardData) => void
): {
  data: BoardData | null;
  loadError: boolean;
  load: (fresh?: boolean, signal?: AbortSignal) => Promise<void>;
  fetchMember: (username: string) => Promise<void>;
  refreshNow: () => void;
  refreshing: boolean;
  // Raw setter, for the one Board-owned optimistic mutation (checking a
  // member in/out) that isn't itself a data-fetch -- mirrors mergeMember's
  // shape but stays a caller concern since it's tied to the settings modal,
  // not board-data mechanics.
  setData: (updater: (prev: BoardData | null) => BoardData | null) => void;
} {
  const [data, setData] = useState<BoardData | null>(null);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(
    (fresh = false, signal?: AbortSignal) =>
      getData(fresh, signal)
        .then(d => {
          if (d.slackEmoji) setSlackMarks(d.slackEmoji);
          setData(d);
          setLoadError(false);
          onData?.(d);
        })
        .catch(() => setLoadError(true)),
    [onData]
  );

  useEffect(() => {
    // Shared with onVisible below: a show-then-hide has to reset this the
    // same way a visible tick does, or the next hidden stretch inherits
    // whatever partial count was left over and fires early.
    let hiddenTicks = 0;
    const onVisible = () => {
      if (!document.hidden) {
        hiddenTicks = 0;
        load();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    load();
    // A hidden tab still has to load occasionally: it's the only thing that
    // can turn its own stale-tab mark on once the data it already has goes
    // stale, since every other re-render path (this poll included, while
    // visible) is gated on !document.hidden. Every HIDDEN_POLL_TICKS'th
    // tick loads instead of every tick, so a background tab costs far less
    // than a foreground one.
    const timer = setInterval(() => {
      if (!document.hidden) {
        hiddenTicks = 0;
        load();
        return;
      }
      hiddenTicks += 1;
      if (hiddenTicks >= HIDDEN_POLL_TICKS) {
        hiddenTicks = 0;
        load();
      }
    }, 60_000);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  // Server push: rt relay events land as SSE nudges; re-pull the board.
  // Polling stays as the fallback when the stream is down. The dev server's
  // rebuilt-bundle signal rides the same stream as a "reload" message.
  useEffect(() => {
    const es = new EventSource('/events');
    es.onmessage = (e: MessageEvent<string>) => {
      if (e.data === 'reload') location.reload();
      else if (!document.hidden) load();
    };
    es.addEventListener('sync-start', (e: MessageEvent<string>) => {
      try {
        const { mrUrl } = JSON.parse(e.data) as { mrUrl?: unknown };
        if (typeof mrUrl === 'string') resetSyncLines(mrUrl);
      } catch {
        /* a frame this page cannot read changes nothing */
      }
    });
    es.addEventListener('sync-line', (e: MessageEvent<string>) => {
      try {
        const { mrUrl, line } = JSON.parse(e.data) as {
          mrUrl?: unknown;
          line?: unknown;
        };
        if (typeof mrUrl === 'string' && typeof line === 'string')
          pushSyncLine(mrUrl, line);
      } catch {
        /* a frame this page cannot read changes nothing */
      }
    });
    return () => es.close();
  }, [load]);

  // Merge a scoped (single-member) refresh into the current board: replace that
  // member's rows and update their roster count, leaving everyone else untouched.
  const mergeMember = useCallback(
    (username: string, mrs: BoardMRWithReview[], fetchedAt: number) => {
      setData(prev => {
        if (!prev) return prev;
        const others = prev.mrs.filter(m => m.author.username !== username);
        const members = prev.members.map(m =>
          m.username === username ? { ...m, count: mrs.length } : m
        );
        return { ...prev, mrs: [...others, ...mrs], members, fetchedAt };
      });
    },
    []
  );

  const fetchMember = useCallback(
    (username: string, opts?: { fresh?: boolean }) =>
      getMember(username, opts).then(d =>
        mergeMember(username, d.mrs, d.fetchedAt)
      ),
    [mergeMember]
  );

  // When viewing one person, poll just their MRs every 15s — 1 query instead of
  // the whole team, so a reviewer's comment shows up fast and cheap. The "All"
  // view keeps the slower full poll above.
  useEffect(() => {
    if (member === 'all') return;
    const poll = skipWhileBusy(() => fetchMember(member));
    const timer = setInterval(() => {
      if (!document.hidden) poll();
    }, 15_000);
    return () => clearInterval(timer);
  }, [member, fetchMember]);

  const [refreshing, setRefreshing] = useState(false);
  const refreshNow = useCallback(() => {
    setRefreshing(true);
    const task =
      member === 'all' ? load(true) : fetchMember(member, { fresh: true });
    task.catch(() => {}).finally(() => setRefreshing(false));
  }, [member, load, fetchMember]);

  return {
    data,
    loadError,
    load,
    fetchMember,
    refreshNow,
    refreshing,
    setData,
  };
}

// runLaunchFlow + LaunchFlowDeps live in ./launch-flow.ts: that module is
// deliberately DOM-free (no react, no browser globals) so it stays safe to
// import from a plain root-tsconfig test (src/__tests__/client-api.test.ts)
// without pulling DOM types into that program. hooks.ts (this file) is full
// of DOM-touching hooks, so the test imports runLaunchFlow directly from
// launch-flow.ts rather than through here -- this file only *uses* it below.

const SILENT_TOAST = { done: () => {}, fail: () => {}, note: () => {} };

/** Closes runLaunchFlow over one action's server path and optimistic axis.
    `axis: null` skips the optimistic queued/rollback entirely -- for resume
    actions, which today never claim a badge before the reload settles. */
export function useLaunchAction(opts: {
  axis: Axis | null;
  path: string;
  verbing: string;
  noun: string;
  optimistic: ReturnType<typeof useOptimisticLifecycle>;
  addToast: (t: string) => void;
  startToast: LaunchFlowDeps['startToast'];
  reload: () => void;
  started: string;
  /** What the row claims on the click; a sync is not a queued doctor. */
  claims?: 'queued' | 'syncing';
  /** The action's own drawer shows its progress and result, so only a
      failure toasts. */
  drawerShowsProgress?: boolean;
  doneMessage?: LaunchFlowDeps['doneMessage'];
  stoppedMessage?: LaunchFlowDeps['stoppedMessage'];
  failureMessage?: LaunchFlowDeps['failureMessage'];
}): (
  mr: BoardMR,
  extra?: Record<string, unknown>,
  note?: string,
  intent?: 'launch' | 'focus',
  quiet?: boolean
) => Promise<ActionResult | undefined> {
  const {
    axis,
    path,
    verbing,
    noun,
    optimistic,
    addToast,
    startToast,
    reload,
    started,
    claims,
    drawerShowsProgress,
    doneMessage,
    stoppedMessage,
    failureMessage,
  } = opts;
  return useCallback(
    (
      mr: BoardMR,
      extra: Record<string, unknown> = {},
      note?: string,
      intent?: 'launch' | 'focus',
      quiet = false
    ) => {
      const url = mr.webUrl;
      // Quiet drops this flow's toasts and reload so a bulk run can speak
      // and reload once for all of its launches; the optimistic badge stays.
      const deps: LaunchFlowDeps = {
        post: payload => postAction(path, payload),
        setQueued:
          axis && url
            ? () =>
                optimistic.setQueued(
                  axis,
                  url,
                  claims,
                  laneMark((mr as BoardMRWithReview)[axis])
                )
            : () => {},
        rollback: axis && url ? () => optimistic.rollback(axis, url) : () => {},
        addToast: quiet ? () => {} : addToast,
        startToast: quiet
          ? () => SILENT_TOAST
          : drawerShowsProgress
            ? () => ({ ...SILENT_TOAST, fail: addToast })
            : startToast,
        reload: quiet ? () => {} : reload,
        verbing,
        noun,
        started,
        doneMessage,
        stoppedMessage,
        failureMessage,
      };
      return runLaunchFlow(deps, mr, { ...extra, note }, intent);
    },
    [
      axis,
      path,
      verbing,
      noun,
      started,
      optimistic,
      addToast,
      startToast,
      reload,
      claims,
      drawerShowsProgress,
      doneMessage,
      stoppedMessage,
      failureMessage,
    ]
  );
}

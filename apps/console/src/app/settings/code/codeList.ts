import { useCallback, useEffect, useState } from 'react';

import type { Signature } from './codeApi';

export type CodeRow = {
  key: string;
  description: string;
  signature: Signature;
  state: string | null;
};

/** An old key's replacement: the code keys whose team code replaces it, and those that still use it. */
export type Replacement = { by: string[]; still: string[] };

/** GET /api/settings/code: the code settings, and the old keys their code replaces. */
export type CodeList = {
  settings: CodeRow[];
  replaced: Record<string, Replacement>;
};

// One read per team, shared by the Team code rows and the old keys' rows.
// A failed read is dropped, so the next mount or a retry asks again.
const reads = new Map<string, Promise<CodeList>>();
const listeners = new Set<() => void>();

function read(team: string | null): Promise<CodeList> {
  const slot = team ?? '';
  let got = reads.get(slot);
  if (!got) {
    const q = team ? `?team=${encodeURIComponent(team)}` : '';
    const mine = fetch(`/api/settings/code${q}`)
      .then(r => {
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        return r.json() as Promise<Partial<CodeList>>;
      })
      .then(body => ({
        settings: body.settings ?? [],
        replaced: body.replaced ?? {},
      }));
    mine.catch(() => {
      if (reads.get(slot) === mine) reads.delete(slot);
    });
    reads.set(slot, mine);
    got = mine;
  }
  return got;
}

/** Drops every cached read, after a save or a reset changes what code a team has. */
export function refreshCodeList() {
  reads.clear();
  listeners.forEach(l => l());
}

export type CodeListRead = {
  list: CodeList | null;
  failed: boolean;
  retry: () => void;
};

export function useCodeList(team: string | null): CodeListRead {
  const [list, setList] = useState<CodeList | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const retry = useCallback(() => setRound(n => n + 1), []);
  useEffect(() => {
    listeners.add(retry);
    return () => {
      listeners.delete(retry);
    };
  }, [retry]);
  useEffect(() => {
    let live = true;
    read(team).then(
      got => {
        if (!live) return;
        setList(got);
        setFailed(false);
      },
      () => {
        if (!live) return;
        setList(null);
        setFailed(true);
      }
    );
    return () => {
      live = false;
    };
  }, [team, round]);
  return { list, failed, retry };
}

import { useEffect, useState } from 'react';

import type { Signature } from './codeApi';

export type CodeRow = {
  key: string;
  description: string;
  signature: Signature;
  state: string | null;
};

/** GET /api/settings/code: the code settings, and the old keys their code replaces. */
export type CodeList = {
  settings: CodeRow[];
  replaced: Record<string, string[]>;
};

const EMPTY: CodeList = { settings: [], replaced: {} };

// One read per team, shared by the Team code rows and the old keys' rows.
const reads = new Map<string, Promise<CodeList>>();
const listeners = new Set<() => void>();

function read(team: string | null): Promise<CodeList> {
  const slot = team ?? '';
  let got = reads.get(slot);
  if (!got) {
    const q = team ? `?team=${encodeURIComponent(team)}` : '';
    got = fetch(`/api/settings/code${q}`)
      .then(r => (r.ok ? (r.json() as Promise<Partial<CodeList>>) : null))
      .then(body => ({
        settings: body?.settings ?? [],
        replaced: body?.replaced ?? {},
      }))
      .catch(() => EMPTY);
    reads.set(slot, got);
  }
  return got;
}

/** Drops every cached read, after a save or a reset changes what code a team has. */
export function refreshCodeList() {
  reads.clear();
  listeners.forEach(l => l());
}

export function useCodeList(team: string | null): CodeList | null {
  const [list, setList] = useState<CodeList | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    const bump = () => setRound(n => n + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);
  useEffect(() => {
    let live = true;
    void read(team).then(got => {
      if (live) setList(got);
    });
    return () => {
      live = false;
    };
  }, [team, round]);
  return list;
}

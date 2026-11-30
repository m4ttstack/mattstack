import { describe, expect, test } from 'bun:test';

import { readyPortsFor } from '../ready-ports.ts';

type Row = { iid: number; title: string; isDraft: boolean };

function deps(
  setDraft: { ok: true; title?: string } | { ok: false; error: string }
) {
  const posted: Row[] = [];
  const labelled: Row[] = [];
  return {
    posted,
    labelled,
    deps: {
      setDraft: async () => setDraft,
      addLabels: async (mr: Row) => {
        labelled.push(mr);
        return { ok: true as const };
      },
      postTeam: async (mr: Row) => {
        posted.push(mr);
        return { ok: true as const };
      },
    },
  };
}

describe('readyPortsFor', () => {
  test('after clearing draft, later ports see the row as ready under its new title', async () => {
    const d = deps({ ok: true, title: 'Add the thing' });
    const ports = readyPortsFor(
      { iid: 7, title: 'Draft: Add the thing', isDraft: true },
      d.deps
    );
    await ports.clearDraft();
    await ports.addLabels(['r']);
    await ports.postTeam();
    expect(d.posted).toEqual([
      { iid: 7, title: 'Add the thing', isDraft: false },
    ]);
    expect(d.labelled[0]!.isDraft).toBe(false);
  });

  test('a clear without a new title keeps the title and drops the draft flag', async () => {
    const d = deps({ ok: true });
    const ports = readyPortsFor(
      { iid: 7, title: 'Add the thing', isDraft: true },
      d.deps
    );
    await ports.clearDraft();
    await ports.postTeam();
    expect(d.posted).toEqual([
      { iid: 7, title: 'Add the thing', isDraft: false },
    ]);
  });

  test('a failed clear leaves the row as it was', async () => {
    const d = deps({ ok: false, error: 'no' });
    const ports = readyPortsFor(
      { iid: 7, title: 'Draft: Add the thing', isDraft: true },
      d.deps
    );
    expect(await ports.clearDraft()).toEqual({ ok: false, error: 'no' });
    await ports.postTeam();
    expect(d.posted).toEqual([
      { iid: 7, title: 'Draft: Add the thing', isDraft: true },
    ]);
  });
});

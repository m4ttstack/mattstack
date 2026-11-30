import { describe, expect, test } from 'bun:test';

import { readyPortsFor } from '../ready-ports.ts';

type Row = { iid: number; title: string; isDraft: boolean };

function deps(
  setDraft: { ok: true; title?: string } | { ok: false; error: string }
) {
  const posted: Row[] = [];
  const labelled: Row[] = [];
  const reviewed: Array<[Row, string[]]> = [];
  const teamed: Array<[Row, string]> = [];
  const notified: Row[] = [];
  return {
    posted,
    labelled,
    reviewed,
    teamed,
    notified,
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
      addReviewers: async (mr: Row, usernames: string[]) => {
        reviewed.push([mr, usernames]);
        return { ok: true as const };
      },
      requestTeam: async (mr: Row, slug: string) => {
        teamed.push([mr, slug]);
        return { ok: true as const };
      },
      notifyPeers: async (mr: Row) => {
        notified.push(mr);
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
    await ports.notifyPeers();
    expect(d.posted).toEqual([
      { iid: 7, title: 'Add the thing', isDraft: false },
    ]);
    expect(d.labelled[0]!.isDraft).toBe(false);
    expect(d.notified).toEqual([
      { iid: 7, title: 'Add the thing', isDraft: false },
    ]);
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

  test('reviewer and team ports get the current row', async () => {
    const d = deps({ ok: true, title: 'Add the thing' });
    const ports = readyPortsFor(
      { iid: 7, title: 'Draft: Add the thing', isDraft: true },
      d.deps
    );
    await ports.clearDraft();
    await ports.addReviewers(['ana']);
    await ports.requestTeam('core');
    const ready = { iid: 7, title: 'Add the thing', isDraft: false };
    expect(d.reviewed).toEqual([[ready, ['ana']]]);
    expect(d.teamed).toEqual([[ready, 'core']]);
  });
});

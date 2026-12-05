import { describe, expect, it } from 'vitest';

import { foldRuns, isSnapshot, type FoldReason } from './foldHistory';

const commit = (sha: string, fold: FoldReason | null) => ({ sha, fold });

describe('foldRuns', () => {
  it('three consecutive version-only commits fold into one', () => {
    const [a, b, c, d, e] = [
      commit('a', null),
      commit('b', 'version'),
      commit('c', 'version'),
      commit('d', 'version'),
      commit('e', null),
    ];

    expect(foldRuns([a, b, c, d, e])).toEqual([
      { kind: 'commit', commit: a },
      { kind: 'fold', reason: 'version', commits: [b, c, d] },
      { kind: 'commit', commit: e },
    ]);
  });

  it('a lone version-only commit stays a row', () => {
    const [a, b, c] = [
      commit('a', null),
      commit('b', 'version'),
      commit('c', null),
    ];

    expect(foldRuns([a, b, c])).toEqual([
      { kind: 'commit', commit: a },
      { kind: 'commit', commit: b },
      { kind: 'commit', commit: c },
    ]);
  });

  it('a real commit splits two folds', () => {
    const [a, b, c, d, e] = [
      commit('a', 'version'),
      commit('b', 'version'),
      commit('c', null),
      commit('d', 'version'),
      commit('e', 'version'),
    ];

    expect(foldRuns([a, b, c, d, e])).toEqual([
      { kind: 'fold', reason: 'version', commits: [a, b] },
      { kind: 'commit', commit: c },
      { kind: 'fold', reason: 'version', commits: [d, e] },
    ]);
  });

  it('folds a run of snapshots apart from a run of version-only commits', () => {
    const [a, b, c, d] = [
      commit('a', 'snapshot'),
      commit('b', 'snapshot'),
      commit('c', 'version'),
      commit('d', 'version'),
    ];

    expect(foldRuns([a, b, c, d])).toEqual([
      { kind: 'fold', reason: 'snapshot', commits: [a, b] },
      { kind: 'fold', reason: 'version', commits: [c, d] },
    ]);
  });

  it('answers nothing for no commits', () => {
    expect(foldRuns([])).toEqual([]);
  });
});

describe('isSnapshot', () => {
  it("reads the daemon's snapshot subjects", () => {
    expect(isSnapshot('snapshot: mattstack')).toBe(true);
    expect(isSnapshot('snapshot (manual): mattstack')).toBe(true);
    expect(isSnapshot('snapshot (janitor): org dirty >6h, owner m')).toBe(true);
  });

  it('leaves other subjects alone', () => {
    expect(isSnapshot('assured-base: snapshot tests')).toBe(false);
    expect(isSnapshot('snapshots are now pushed')).toBe(false);
  });
});

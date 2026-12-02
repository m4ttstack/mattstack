import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { checkCode } from '@mattstack/code-settings/check';
import { API_TEXT } from './api-text.generated.ts';
import { DEFAULT_SOURCES } from './defaults-text.generated.ts';
import { fixtureRow } from './fixtures.ts';
import { toCodeMR } from './to-code-mr.ts';
import { codeTypesResponse } from './types-route.ts';
import { CODE_KEYS } from './types.ts';
import { CODE_API_VERSION } from './version.ts';

const here = import.meta.dir;
const STALE = 'is stale: run `bun run gen:code-texts`';

describe('the code API text', () => {
  test('api.d.ts has no import or export', () => {
    const code = readFileSync(join(here, 'api.d.ts'), 'utf8')
      .split('\n')
      .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line));
    expect(code.some(line => /^\s*(import|export)\b/.test(line))).toBe(false);
  });

  test('the generated texts equal the current sources', () => {
    if (API_TEXT !== readFileSync(join(here, 'api.d.ts'), 'utf8'))
      throw new Error(`api-text.generated.ts ${STALE}`);
    expect(Object.keys(DEFAULT_SOURCES).sort()).toEqual(
      Object.keys(CODE_KEYS).sort()
    );
    for (const [key, { file }] of Object.entries(CODE_KEYS)) {
      const source = readFileSync(join(here, 'defaults', `${file}.ts`), 'utf8');
      if (DEFAULT_SOURCES[key] !== source)
        throw new Error(`defaults-text.generated.ts (${key}) ${STALE}`);
      expect(source.length).toBeGreaterThan(0);
    }
  });

  test('version.ts matches the version api.d.ts declares', () => {
    const declared = /declare const CODE_API_VERSION:\s*(\d+)/.exec(API_TEXT);
    expect(Number(declared?.[1])).toBe(CODE_API_VERSION);
  });

  for (const [key, { returns }] of Object.entries(CODE_KEYS)) {
    test(`the default ${key} type-checks against the code API`, () => {
      const diagnostics = checkCode(DEFAULT_SOURCES[key]!, API_TEXT, {
        params: ['CodeMR', 'CodeCtx'],
        returns,
      });
      expect(diagnostics).toEqual([]);
    });
  }
});

describe('toCodeMR', () => {
  test('maps a served row to the stable shape', () => {
    const row = fixtureRow({
      title: 'WIDGET-9 Oil the gears',
      labels: ['ready'],
      isDraft: true,
      slack: { status: 'found', reactions: [], posted: true },
      pipeline: { status: 'running' },
      reviews: {
        required: 1,
        given: 1,
        remaining: 0,
        isApproved: true,
        approvedBy: [],
        reviewers: [
          {
            id: 'gitlab:3',
            username: 'kim',
            name: 'Kim',
            avatarUrl: null,
            reviewState: 'APPROVED',
          },
        ],
        totalAssigned: 1,
        haveActed: 1,
        havePending: 0,
        haveNotStarted: 0,
      },
      threadSummary: { awaiting: 1, replied: 2, resolved: 3 },
      myThreads: { awaiting: 0, replied: 1, resolved: 0 },
    });
    const mr = toCodeMR(row);
    expect(mr).toEqual({
      url: row.webUrl!,
      title: 'WIDGET-9 Oil the gears',
      author: { username: 'ravi', name: 'Ravi' },
      isDraft: true,
      merging: false,
      labels: ['ready'],
      targetBranch: 'main',
      sourceBranch: row.sourceBranch,
      updatedAt: '2026-11-21T10:00:00Z',
      slack: { posted: true },
      reviewers: [{ username: 'kim', state: 'APPROVED' }],
      approved: true,
      blockers: {
        any: false,
        conflicts: false,
        needsRebase: false,
        pipelineFailing: false,
      },
      threads: { awaiting: 1, replied: 2, resolved: 3 },
      myThreads: { awaiting: 0, replied: 1, resolved: 0 },
      pipeline: { status: 'running' },
    });
  });

  test('a review state outside the known list reads as null', () => {
    const row = fixtureRow({
      reviews: {
        required: 1,
        given: 0,
        remaining: 1,
        isApproved: false,
        approvedBy: [],
        reviewers: [
          {
            id: 'gitlab:3',
            username: 'kim',
            name: 'Kim',
            avatarUrl: null,
            reviewState: 'SOMETHING_NEW',
          },
        ],
        totalAssigned: 1,
        haveActed: 0,
        havePending: 1,
        haveNotStarted: 0,
      },
    });
    expect(toCodeMR(row).reviewers).toEqual([{ username: 'kim', state: null }]);
  });

  test('a merge in flight reads as merging', () => {
    const row = fixtureRow({
      mergeButton: {
        visible: true,
        disabled: true,
        loading: true,
        label: 'Merging',
      },
    });
    expect(toCodeMR(row).merging).toBe(true);
  });

  test('late fields stay absent until fetched, and no Slack reads as not posted', () => {
    const mr = toCodeMR(
      fixtureRow({ threadSummary: undefined, myThreads: undefined })
    );
    expect('threads' in mr).toBe(false);
    expect('myThreads' in mr).toBe(false);
    expect(mr.slack).toEqual({ posted: false });
    expect(mr.pipeline).toBeNull();
  });
});

describe('GET /code/types', () => {
  test('answers the version, the types text and the four default sources', async () => {
    const res = codeTypesResponse(
      new Request('http://localhost/code/types'),
      true
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      version: CODE_API_VERSION,
      types: API_TEXT,
      defaults: DEFAULT_SOURCES,
    });
  });

  test('refuses a non-local request', () => {
    const res = codeTypesResponse(
      new Request('http://board.example/code/types'),
      false
    );
    expect(res.status).toBe(403);
  });

  test('refuses a method other than GET', () => {
    const res = codeTypesResponse(
      new Request('http://localhost/code/types', { method: 'POST' }),
      true
    );
    expect(res.status).toBe(405);
  });
});

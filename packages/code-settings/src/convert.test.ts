import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';

import { compileCode } from './check.ts';
import {
  compileGenerated,
  CONVERSIONS,
  generateAuthorTurn,
  generateReady,
  generateReviewerTurn,
} from './convert.ts';

const ALL_AUTHOR = [
  'threads',
  'changesRequested',
  'conflicts',
  'rebase',
  'ciFailing',
  'readyToMerge',
];
const ALL_REVIEWER = ['assigned', 'approvalReset', 'repliedThreads'];

function compiles(source: string | null): void {
  expect(source).not.toBeNull();
  const compiled = compileCode(source!);
  expect(compiled.ok).toBe(true);
}

describe('a value that behaves as the default generates nothing', () => {
  test('board.ready', () => {
    expect(generateReady(undefined, undefined)).toBeNull();
    expect(generateReady({ signals: ['slackPost'] }, [])).toBeNull();
    expect(generateReady({ rule: { or: ['slackPost'] } }, [])).toBeNull();
    expect(generateReady({ rule: { and: ['slackPost'] } }, [])).toBeNull();
    // An unknown signal is dropped, as the board drops it.
    expect(generateReady({ signals: ['slackPost', 'typo'] }, [])).toBeNull();
    // A rule outside the subset falls back to the signals list.
    expect(
      generateReady({ signals: ['slackPost'], rule: { xor: ['label'] } }, [])
    ).toBeNull();
    // Label actions alone do not change a rule that never looks at labels.
    expect(generateReady(undefined, 'clearDraft')).toBeNull();
    // An action the board would drop leaves the plan empty: the default.
    expect(generateReady(undefined, [{ kind: 'bogus' }])).toBeNull();
    expect(
      generateReady(undefined, [{ kind: 'label', names: ['a,b'] }])
    ).toBeNull();
  });

  test("board.turn's author and reviewer lists", () => {
    for (const raw of [
      undefined,
      {},
      'threads',
      { author: ALL_AUTHOR, reviewer: ALL_REVIEWER },
      { author: 'threads', reviewer: 'assigned' },
      { author: ['nope'], reviewer: ['nope'] },
    ]) {
      expect(generateAuthorTurn(raw)).toBeNull();
      expect(generateReviewerTurn(raw)).toBeNull();
    }
  });
});

describe('any other value generates one module that compiles', () => {
  test('board.ready and board.readyActions, naming where they came from', () => {
    const source = generateReady(
      { rule: { and: ['notDraft', { or: ['label', 'slackPost'] }] } },
      [{ kind: 'label', names: ['Ready'] }]
    );
    compiles(source);
    expect(source).toContain('board.ready and board.readyActions');
    expect(source).toContain('): ReadyConfig {');
    expect(source).toContain('rt settings code convert');
    expect(source).toContain('export default function');
  });

  test('a rule that names no signal is never ready', () => {
    const source = generateReady({ signals: [] }, []);
    compiles(source);
    expect(source).toContain('return { ready: null, actions };');
  });

  test('label names are written as string literals, quotes and all', () => {
    const name = 'it\'s "ready" \\ now';
    const source = generateReady({ signals: ['label'] }, [
      { kind: 'label', names: [name] },
    ]);
    compiles(source);
    expect(source).toContain(JSON.stringify(name.toLowerCase()));
  });

  test('the default ready rule with actions still gets a file', () => {
    const source = generateReady(undefined, [
      { kind: 'clearDraft' },
      { kind: 'slack' },
    ]);
    compiles(source);
    expect(source).toContain('mr.slack.posted');
    expect(source).toContain('{ kind: "clearDraft" }');
  });

  test('a rule that names no signal keeps its actions', () => {
    const source = generateReady({ signals: [] }, [{ kind: 'slack' }]);
    compiles(source);
    expect(source).toContain('{ kind: "slack" }');
  });

  test('the actions keep only what the board accepts, in order', () => {
    const source = generateReady({ signals: ['notDraft'] }, [
      { kind: 'clearDraft', extra: true },
      { kind: 'bogus' },
      { kind: 'label', names: ['a,b'] },
      { kind: 'reviewers', usernames: ['kim'] },
      { kind: 'githubTeam', slug: 'core' },
    ]);
    compiles(source);
    expect(source).not.toContain('extra');
    expect(source).not.toContain('a,b');
    expect(source!.indexOf('clearDraft')).toBeLessThan(
      source!.indexOf('reviewers')
    );
  });

  test("board.turn's author list", () => {
    const source = generateAuthorTurn({ author: ['threads', 'ciFailing'] });
    compiles(source);
    expect(source).toContain('board.turn');
    expect(source).toContain("'threads'");
    expect(source).toContain("'ciFailing'");
    expect(source).not.toContain("'rebase'");
  });

  test("board.turn's reviewer list, empty or partial", () => {
    compiles(generateReviewerTurn({ reviewer: [] }));
    for (const only of ALL_REVIEWER) {
      const source = generateReviewerTurn({ reviewer: [only] });
      compiles(source);
      for (const other of ALL_REVIEWER.filter(r => r !== only))
        expect(source).not.toContain(`'${other}'`);
    }
  });

  test('an empty author list compiles too', () => {
    compiles(generateAuthorTurn({ author: [] }));
  });
});

describe('CONVERSIONS', () => {
  test('names each board code key once, with the old key it comes from', () => {
    expect(CONVERSIONS.map(c => [c.key, c.from])).toEqual([
      ['board.code.ready', ['board.ready', 'board.readyActions']],
      ['board.code.authorTurn', ['board.turn']],
      ['board.code.reviewerTurn', ['board.turn']],
    ]);
  });

  test('each generate reads the old values the key depends on', () => {
    const old = {
      ready: { signals: ['label'] },
      readyActions: [{ kind: 'label', names: ['Ready'] }],
      turn: { author: ['threads'], reviewer: [] },
    };
    expect(CONVERSIONS.map(c => c.generate(old))).toEqual([
      generateReady(old.ready, old.readyActions),
      generateAuthorTurn(old.turn),
      generateReviewerTurn(old.turn),
    ]);
  });
});

describe('compileGenerated', () => {
  const old = {
    ready: { rule: { or: ['reviewers', { and: ['notDraft', 'label'] }] } },
    readyActions: [{ kind: 'label', names: ['Ready'] }],
    turn: { author: ['threads'], reviewer: ['assigned'] },
  };

  test('writes a sandbox module whose header hashes the source', () => {
    for (const c of CONVERSIONS) {
      const ts = c.generate(old)!;
      const js = compileGenerated(ts);
      const hash = createHash('sha256').update(ts).digest('hex');
      expect(js.startsWith(`// source-sha256: ${hash}\n`)).toBe(true);
      expect(js).toContain('exports.default = function');
      expect(js).not.toMatch(/^export /m);
      expect(js).not.toContain(': CodeMR');
    }
  });

  test('a label name that reads like an export line stays a label', () => {
    const name = 'x\nexport default function y';
    const ts = generateReady({ signals: ['label'] }, [
      { kind: 'label', names: [name] },
    ])!;
    const js = compileGenerated(ts);
    expect(js.match(/exports\.default = function/g)).toHaveLength(1);
    const run = new Function('exports', js);
    const exports: { default?: (mr: unknown, ctx: unknown) => unknown } = {};
    run(exports);
    expect(exports.default!({ labels: [name.toUpperCase()] }, {})).toEqual({
      ready: `${name.toUpperCase()} label`,
      actions: [{ kind: 'label', names: [name] }],
    });
  });

  test('refuses source that is not one export default function', () => {
    expect(() => compileGenerated('const x = 1;\n')).toThrow(
      'A generated module has no export default function.'
    );
  });
});

/** DOM-level test for the team code banners: a real happy-dom document. */

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, afterEach, expect, test } from 'bun:test';

GlobalRegistrator.register({ url: 'http://localhost/' });
(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { CodeWarnings } = await import('../CodeWarnings.tsx');
const { CODE_KEYS } = await import('../../../code/types.ts');
type CodeKey = import('../../../code/types.ts').CodeKey;

type Warning = Parameters<typeof CodeWarnings>[0]['warnings'][number];

let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

// The board suite runs every file in one process: the next DOM file registers again.
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

function show(warnings: Warning[]) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<CodeWarnings warnings={warnings} />));
  return [...host.querySelectorAll('.tui-banner')];
}

test('a function that fell back gets a bad banner naming it, with the error under it', () => {
  const [banner, ...rest] = show([
    {
      key: 'board.code.authorTurn',
      kind: 'threw',
      message: 'TypeError: boom.',
      ownersOnly: false,
    },
  ]);
  expect(rest).toHaveLength(0);
  expect(banner!.getAttribute('data-intent')).toBe('bad');
  expect(banner!.getAttribute('role')).toBe('alert');
  expect(banner!.querySelector('.tui-banner-title')!.textContent).toBe(
    '⚠ waiting on author code failed'
  );
  expect(banner!.querySelector('.tui-banner-detail')!.textContent).toBe(
    'TypeError: boom. Using the old settings for now.'
  );
});

test('a failing ready function says Set to ready skips the team actions meanwhile', () => {
  const [banner] = show([
    {
      key: 'board.code.ready',
      kind: 'timeout',
      message: 'Stopped after 50 ms.',
      ownersOnly: false,
    },
  ]);
  expect(banner!.querySelector('.tui-banner-detail')!.textContent).toBe(
    "Stopped after 50 ms. Using the old settings for now. Set to ready skips the team's actions."
  );
});

test("the owners' note says the old settings can move to code, with the command", () => {
  const [banner] = show([
    {
      key: 'board.code',
      kind: 'convert',
      message: 'can move',
      ownersOnly: true,
    },
  ]);
  expect(banner!.getAttribute('data-intent')).toBeNull();
  expect(banner!.querySelector('.tui-banner-title')!.textContent).toBe(
    'ready and turn settings can move to code'
  );
  expect(banner!.querySelector('code')!.textContent).toBe(
    'rt settings code convert'
  );
});

test('no warnings, no banners', () => {
  expect(show([])).toHaveLength(0);
});

test('each board code key gets its own name, and ready is one function', () => {
  const banners = show(
    (Object.keys(CODE_KEYS) as CodeKey[]).map(key => ({
      key,
      kind: 'threw' as const,
      message: 'boom.',
      ownersOnly: false,
    }))
  );
  expect(
    banners.map(b => b.querySelector('.tui-banner-title')!.textContent)
  ).toEqual([
    '⚠ ready code failed',
    '⚠ waiting on author code failed',
    '⚠ reviewer turn code failed',
  ]);
});

test('held or incomplete ready code is not running: the old plan still runs, so no Set to ready line', () => {
  const banners = show([
    {
      key: 'board.code.ready',
      kind: 'held',
      message:
        "Signed org data is holding this team's code, so the board falls back.",
      ownersOnly: false,
    },
    {
      key: 'board.code.authorTurn',
      kind: 'incomplete',
      message:
        "The compiled file is missing, so the board falls back. Save the code again on the console's settings page.",
      ownersOnly: true,
    },
  ]);
  expect(
    banners.map(b => [
      b.querySelector('.tui-banner-title')!.textContent,
      b.querySelector('.tui-banner-detail')!.textContent,
    ])
  ).toEqual([
    [
      '⚠ ready code is not running',
      "Signed org data is holding this team's code, so the board falls back.",
    ],
    [
      '⚠ waiting on author code is not running',
      "The compiled file is missing, so the board falls back. Save the code again on the console's settings page.",
    ],
  ]);
});

test('code that no longer type-checks still runs, and the banner says so', () => {
  const [banner] = show([
    {
      key: 'board.code.ready',
      kind: 'types',
      message:
        "The saved code no longer type-checks: line 2: Cannot find name 'x'.",
      ownersOnly: true,
    },
  ]);
  expect(banner!.querySelector('.tui-banner-title')!.textContent).toBe(
    '⚠ ready code has a type error'
  );
  expect(banner!.querySelector('.tui-banner-detail')!.textContent).toBe(
    "The saved code no longer type-checks: line 2: Cannot find name 'x'. It still runs."
  );
});

test('a runner message without a full stop gets one before the fallback line', () => {
  const banners = show([
    {
      key: 'board.code.ready',
      kind: 'timeout',
      message: 'Stopped after 50 ms',
      ownersOnly: false,
    },
    {
      key: 'board.code.authorTurn',
      kind: 'threw',
      message: 'Is mr.threads loaded?',
      ownersOnly: false,
    },
  ]);
  expect(
    banners.map(b => b.querySelector('.tui-banner-detail')!.textContent)
  ).toEqual([
    "Stopped after 50 ms. Using the old settings for now. Set to ready skips the team's actions.",
    'Is mr.threads loaded? Using the old settings for now.',
  ]);
});

test('held, incomplete and type-error banners take the warn look; failures stay bad', () => {
  const banners = show(
    (['held', 'incomplete', 'types', 'threw', 'timeout', 'shape'] as const).map(
      kind => ({
        key: 'board.code.ready',
        kind,
        message: 'Detail.',
        ownersOnly: false,
      })
    )
  );
  expect(
    banners.map(b => [b.getAttribute('data-intent'), b.getAttribute('role')])
  ).toEqual([
    ['warn', 'status'],
    ['warn', 'status'],
    ['warn', 'status'],
    ['bad', 'alert'],
    ['bad', 'alert'],
    ['bad', 'alert'],
  ]);
});

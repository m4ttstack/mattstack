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
    'TypeError: boom. Using the built-in rule for now.'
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

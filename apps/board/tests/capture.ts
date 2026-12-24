/** Deterministic screenshot capture against the BOARD_FIXTURE server.
    Boots the server itself, freezes the page clock to fixture meta.now,
    kills CSS animations, waits for fonts, shoots the named states. */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { basename, join } from 'path';
import { chromium, type Locator, type Page } from 'playwright';

const ROOT = join(import.meta.dir, '..');
const outIdx = process.argv.indexOf('--out');
const OUT = join(
  ROOT,
  outIdx > -1 ? process.argv[outIdx + 1]! : 'tests/.captures'
);
mkdirSync(OUT, { recursive: true });
// A shot left over from an earlier run would let compare pass for a state
// this run never reached; the baselines are only ever rewritten whole.
if (basename(OUT) !== 'baselines')
  for (const f of readdirSync(OUT))
    if (f.endsWith('.png')) rmSync(join(OUT, f));
const META = JSON.parse(
  readFileSync(join(ROOT, 'tests/fixture/meta.json'), 'utf8')
) as { now: number };
const PORT = 7941;
const BASE = `http://127.0.0.1:${PORT}`;

const server = Bun.spawn(['bun', 'run', join(ROOT, 'src/server.ts')], {
  env: {
    ...process.env,
    BOARD_FIXTURE: join(ROOT, 'tests/fixture'),
    PORT: String(PORT),
  },
  stdout: 'inherit',
  stderr: 'inherit',
});
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(`${BASE}/healthz`)).ok) break;
  } catch {}
  await new Promise(r => setTimeout(r, 200));
}

// Rounded-corner / border antialiasing is GPU-rasterized and can jitter a
// color channel by ~1 unit between otherwise-identical runs; software
// rendering plus fixed color/text settings make that bit-for-bit stable,
// which `capture:compare`'s zero-tolerance diff needs.
const browser = await chromium.launch({
  args: [
    '--disable-gpu',
    '--force-color-profile=srgb',
    '--disable-lcd-text',
    '--disable-font-subpixel-positioning',
    '--run-all-compositor-stages-before-draw',
    '--disable-partial-raster',
    '--disable-checker-imaging',
    '--disable-skia-runtime-opts',
    '--disable-gpu-rasterization',
  ],
});

/** Opens one row's menu. The row is scrolled into view first: the menu
    closes on scroll and on resize, so letting the click scroll would shut it
    again, and a full-page shot (which resizes) can catch it closing. The
    point is the row's own top padding, clear of the select box on its left
    and the links in its middle, which keep the native menu. */
async function openRowMenuOf(row: Locator): Promise<void> {
  await row.scrollIntoViewIfNeeded();
  await row.click({ button: 'right', position: { x: 300, y: 8 } });
  await row.page().waitForSelector('[data-part="contextmenu"]');
}

/** A shot's target must exist: a fixture edit that removes it fails the
    run here instead of silently dropping the capture. */
async function required(target: Locator, what: string): Promise<Locator> {
  if (!(await target.count()))
    throw new Error(`capture target missing from the fixture: ${what}`);
  return target;
}

async function newPage(
  width: number,
  theme: 'light' | 'dark',
  opts: { seatless?: boolean; member?: string } = {}
): Promise<Page> {
  const ctx = await browser.newContext({
    viewport: { width, height: 950 },
    deviceScaleFactor: 1,
  });
  // The shell links Google Fonts (Inter / JetBrains Mono). Loading them for real
  // makes each run's text-shaping race the network: whichever pass finishes the
  // webfont swap before paint gets different glyph metrics than a pass that
  // times out to the fallback stack, which is exactly the kind of few-dozen-
  // pixel drift `capture:compare` is designed to catch. Block both hosts so
  // every run renders the same fallback stack deterministically, offline.
  await ctx.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, route =>
    route.abort()
  );
  const page = await ctx.newPage();
  // The same fixture with no seat: the board an "all" config serves.
  if (opts.seatless)
    await page.route(/\/data\.json/, async route => {
      const response = await route.fetch();
      const json = { ...(await response.json()), defaultMember: 'all' };
      await route.fulfill({ response, json });
    });
  // The board takes its scheme from the Mac-wide setting on load, which
  // would override `mrs-theme` with whatever this machine has picked (and
  // a PUT would change it).
  await page.route(/\/api\/color-scheme$/, route =>
    route.fulfill({ json: { scheme: theme } })
  );
  await page.clock.setFixedTime(META.now);
  await page.addInitScript(
    (mode: string) => localStorage.setItem('mrs-theme', mode),
    theme
  );
  // Override the fixture seat so most shots show the whole team. The
  // outside matches shot uses a member filter to exercise both lists.
  await page.goto(`${BASE}/?member=${opts.member ?? 'all'}&off=`);
  // Kill animations/transitions so pulsing badges and spinners can't smear.
  await page.addStyleTag({
    content:
      '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}',
  });
  await page.evaluate(
    () =>
      (
        globalThis as unknown as {
          document: { fonts: { ready: Promise<unknown> } };
        }
      ).document.fonts.ready
  );
  await page.waitForSelector('.tui-row, .tui-empty');
  return page;
}

/** The kit's JetBrains Mono is a lazily activated `@font-face` with
    `font-display: swap`: the first mono text on the page (the comments
    drawer's inline code) lays out in the fallback and swaps a frame later,
    so a shot taken straight after a selector wait can catch either side of
    that swap. Waiting on the font set before every shot settles it. */
async function shoot(
  page: Page,
  name: string,
  opts: {
    viewportOnly?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
  } = {}
): Promise<void> {
  await page.evaluate(async () => {
    const { document, requestAnimationFrame } = globalThis as unknown as {
      document: {
        fonts: { ready: Promise<unknown>; status: 'loading' | 'loaded' };
      };
      requestAnimationFrame: (cb: () => void) => void;
    };
    const frame = () =>
      new Promise<void>(r => requestAnimationFrame(() => r()));
    // A face requested by content that laid out after the last `ready`
    // settled (the drawer's code font) starts loading a frame later; loop
    // until a settled `ready` is followed by a frame with nothing loading.
    for (let i = 0; i < 10; i++) {
      await document.fonts.ready;
      await frame();
      await frame();
      if (document.fonts.status === 'loaded') return;
    }
  });
  // Motion's JS tweens (a sheet's parts settling after it opens) are out of
  // reach of the injected style, so a shot repeats until two in a row match.
  const take = () =>
    page.screenshot({
      fullPage: !opts.viewportOnly && !opts.clip,
      ...(opts.clip ? { clip: opts.clip } : {}),
    });
  let shot = await take();
  for (let i = 0; i < 10; i++) {
    const next = await take();
    if (next.equals(shot)) break;
    shot = next;
  }
  writeFileSync(join(OUT, `${name}.png`), shot);
  console.log(`  ✓ ${name}`);
}

try {
  for (const theme of ['light', 'dark'] as const) {
    // rows view, desktop
    let page = await newPage(1280, theme);
    await shoot(page, `rows-${theme}`);
    const search = page.getByRole('searchbox');
    await search.fill('thumbnail expired ops3201 !1204');
    for (const field of ['title', 'ticket-match', 'ticket-tag', 'mr-iid']) {
      await required(
        page.locator(`.tui-${field} mark`),
        `highlight in ${field}`
      );
    }
    // Both fixture words have spaces on each side. A textContent check
    // misses spaces that collapse at flex boundaries in the browser.
    for (const field of ['title', 'ticket-match']) {
      const mark = page.locator(`.tui-${field} mark`);
      const word = await mark.boundingBox();
      const context = await mark.locator('..').boundingBox();
      if (
        !word ||
        !context ||
        word.x - context.x < 1 ||
        context.x + context.width - word.x - word.width < 1
      )
        throw new Error(
          `Missing space around the highlighted word in ${field}`
        );
    }
    const clearSearch = page.getByRole('button', { name: 'Clear search' });
    await clearSearch.hover();
    await shoot(page, `search-${theme}`);
    await page.mouse.move(0, 0);
    await search.fill('no-such-ticket');
    await required(page.getByText('No matches in this view'), 'empty search');
    await shoot(page, `search-empty-${theme}`);
    await clearSearch.click();
    await search.blur();
    await page.mouse.move(0, 0);

    const scoped = await newPage(1280, theme, { member: 'rmarlow' });
    await scoped.getByRole('searchbox').fill('acme');
    const more = scoped.getByRole('button', {
      name: /4 matches outside this view/,
    });
    await more.click();
    await scoped.locator('.tui-search-elsewhere a').nth(1).hover();
    await shoot(scoped, `search-outside-${theme}`, { viewportOnly: true });
    await scoped.close();

    // the asks inbox: the header button with its waiting badge, then the
    // dropdown it opens over the board.
    await required(page.locator('.tui-asks-badge'), 'the asks badge');
    await shoot(page, `asksbadge-${theme}`, {
      clip: { x: 0, y: 0, width: 1280, height: 290 },
    });
    await page.click('.tui-asks-button');
    await page.waitForSelector('.tui-asks .tui-ask-card');
    await shoot(page, `asks-${theme}`, { viewportOnly: true });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.tui-asks', { state: 'detached' });
    // a row under the pointer: the checkbox swaps in, the secondary verbs
    // appear left of the primary verb, which must not move
    await page.locator('.tui-row').first().hover();
    await page.waitForSelector('.tui-row:hover');
    await shoot(page, `rowhover-${theme}`);
    await page.mouse.move(0, 0);
    // the row's note (B10): the line under the pointer, then the same row
    // with its editor open.
    const noted = await required(
      page.locator('.tui-row[data-note]').first(),
      'a row with a note'
    );
    {
      // The note's own hover, not the row's: edit and clear belong to the
      // note and only appear when the pointer is on it.
      await noted.locator('.tui-row-note').hover();
      await page.waitForSelector('.tui-row[data-note] .tui-row-note');
      await shoot(page, `note-${theme}`);
      // The note's text is the edit affordance; click its left end.
      await noted.locator('.tui-row-note').click({ position: { x: 20, y: 8 } });
      await page.waitForSelector('.tui-row-note[data-editing]');
      await shoot(page, `noteedit-${theme}`);
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
    }
    // the seat tab: every row needing rmarlow's move, grouped by need
    await page.click('[role="tab"]:has-text("Needs me")');
    await page.waitForSelector('[data-part="panel-title"]:has-text("decide")');
    await shoot(page, `needsme-${theme}`);
    await page.click('[role="tab"]:has-text("Team")');
    await page.waitForSelector('.tui-row');
    // row menu open (right-click the first row)
    await page.click('.tui-row', { button: 'right' });
    // `.tui-menu` is gone: the menu shell is the kit's ContextMenu recipe, named
    // by its own self-identifying data-part (the root's, not an item's).
    await page.waitForSelector('[data-part="contextmenu"]');
    await shoot(page, `rowmenu-${theme}`);
    // paper cut 4 assertion: opening the comments drawer while the row menu is
    // open closes the menu first (its outside-click handler fires on the
    // drawer trigger's mousedown), so no two layers actually coexist here --
    // this is a single-layer Escape-close smoke test, not multi-layer LIFO
    // evidence. The LIFO stack invariant is covered by the unit test in
    // src/__tests__/escape-stack.test.ts. This still checks that Escape closes
    // the drawer without taking the board down with it. `.tui-threads` is the
    // facts line's thread count, the row's one entry into the drawer.
    const t2 = await required(
      page.locator('.tui-threads').first(),
      'a thread link'
    );
    {
      await t2.click();
      await page.waitForSelector('[data-part="sidedrawer"][data-side="right"]');
      await page.keyboard.press('Escape');
      await page.waitForSelector(
        '[data-part="sidedrawer"][data-side="right"]',
        {
          state: 'detached',
        }
      );
      if (!(await page.locator('.tui-row').first().isVisible()))
        throw new Error('escape assertion: board vanished');
    }
    await page.keyboard.press('Escape');
    // comments drawer (first thread link)
    const trigger = page.locator('.tui-threads').first();
    {
      await trigger.click();
      await page.waitForSelector('[data-part="sidedrawer"][data-side="right"]');
      await shoot(page, `comments-${theme}`);
      await page.keyboard.press('Escape');
      // The drawer plays its slide-out before it unmounts.
      await page.waitForSelector(
        '[data-part="sidedrawer"][data-side="right"]',
        { state: 'detached' }
      );
    }
    // review modal: !1236's finished review, opened from its row menu (its
    // gates outrank the review on the status line).
    {
      await openRowMenuOf(
        await required(
          page.locator('[data-mr-iid="1236"]'),
          '!1236, the row with a saved review report'
        )
      );
      await (
        await required(
          page.getByRole('menuitem', { name: 'all agent actions' }),
          "!1236's all agent actions flyout"
        )
      ).click();
      await page.getByRole('menuitem', { name: 'view agent review' }).waitFor();
      await (
        await required(
          page.getByRole('menuitem', { name: 'view agent review' }),
          "!1236's view agent review menu item"
        )
      ).click();
      await page.waitForSelector(
        '.tui-review-modal [data-part="markdown"] h1, .tui-review-modal [data-part="markdown"] p'
      );
      await shoot(page, `reviewmodal-${theme}`);
      await page.keyboard.press('Escape');
      // Opening !1236's menu scrolled the board; the shots after this one
      // start from the top, as they always have.
      await page.evaluate(() =>
        (
          globalThis as unknown as { scrollTo: (x: number, y: number) => void }
        ).scrollTo(0, 0)
      );
    }
    // The gate sheet fills the viewport, so its shots stop there. A
    // full-page shot lays the page out again past the viewport; a reply
    // field's ResizeObserver catches that pass and starts its height tween
    // (motion, which the injected style cannot stop), and the shot lands at
    // a different point of it each run.
    const sheetShot = { viewportOnly: true };
    // A doctor gate on someone else's MR (!1271): the queue shows it
    // read-only, under the notice, with its choices out of reach.
    await page.click('.tui-dq-open');
    await page.waitForSelector('.tui-gate-sheet');
    const locked = page.locator('.tui-gate-question[data-locked]');
    for (let i = 0; i < 10 && !(await locked.count()); i++) {
      await page.getByRole('button', { name: 'next gate' }).click();
      await page.waitForTimeout(120);
    }
    await locked.first().waitFor();
    await shoot(page, `queuelocked-${theme}`, sheetShot);
    await page.keyboard.press('Escape');
    // A legacy review-post gate (prose context, tier options) in the stage
    // sheet: its context renders as plain markdown in the rail, wherever it
    // sits in the queue. The first gate may be the review sheet, so either
    // face counts as open.
    await page.click('.tui-dq-open');
    await page.waitForSelector('.tui-gate-sheet');
    const legacy = page.locator('.tui-stage-sheet .tui-sheet-context-card', {
      hasText: '[Important] Dropped guard',
    });
    for (let i = 0; i < 10 && !(await legacy.count()); i++) {
      await page.getByRole('button', { name: 'next gate' }).click();
      await page.waitForTimeout(120);
    }
    await legacy.waitFor();
    await shoot(page, `queue-${theme}`, sheetShot);
    await page.keyboard.press('Escape');
    // The structured review-post gate: the full-screen review sheet.
    await page.click('.tui-dq-open');
    await page.waitForSelector('.tui-gate-sheet');
    const sheet = page.locator('.tui-review-sheet');
    for (let i = 0; i < 10 && !(await sheet.count()); i++) {
      await page.getByRole('button', { name: 'next gate' }).click();
      await page.waitForTimeout(120);
    }
    await sheet.waitFor();
    await shoot(page, `reviewsheet-${theme}`, sheetShot);
    await page.keyboard.press('Escape');
    // Structured respond gates in the two-column respond sheet: every thread
    // card (respond-plan), then the replies checklist (respond-post). Each
    // shot reopens the queue, which starts a fresh session at the first
    // gate, and skips forward to its gate.
    for (const [marker, name] of [
      ['.tui-plan-card', 'queueplan'],
      ['[data-step="post"]', 'queuepost'],
    ] as const) {
      await page.click('.tui-dq-open');
      await page.waitForSelector('.tui-gate-sheet');
      const head = page.locator(`.tui-respond-sheet ${marker}`);
      for (let i = 0; i < 10 && !(await head.count()); i++) {
        await page.getByRole('button', { name: 'next gate' }).click();
        await page.waitForTimeout(120);
      }
      await head.first().waitFor();
      await shoot(page, `${name}-${theme}`, sheetShot);
      await page.keyboard.press('Escape');
    }
    // settings modal
    await page.click('.tui-side-gear');
    await page.waitForSelector('[data-part="modal"]');
    await shoot(page, `settings-${theme}`);
    await page.keyboard.press('Escape');
    // codeowners tab whose section is not a CODEOWNERS header: the alarm
    await page.click('[role="tab"]:has-text("Acme Queue")');
    await page.waitForSelector('.tui-banner[data-intent="bad"]');
    await shoot(page, `badsection-${theme}`);
    await page.click('[role="tab"]:has-text("Team")');
    await page.waitForSelector('.tui-row');
    // selection bar
    await page.locator('[data-part="selectbox"]').first().click();
    await page.waitForSelector('.tui-selbar');
    await shoot(page, `selection-${theme}`);
    await page.close();

    // mobile drawer (below the 720px breakpoint)
    page = await newPage(700, theme);
    await shoot(page, `mobile-${theme}`);
    await page.click('.tui-burger');
    await page.waitForSelector('[data-part="sidedrawer"][data-side="left"]');
    await shoot(page, `drawer-${theme}`);
    await page.close();

    // a seatless board: the row menu's one greyed entry says how to get the
    // author actions back. A viewport shot: the full-page resize closes the
    // menu.
    page = await newPage(1280, theme, { seatless: true });
    await openRowMenuOf(
      await required(page.locator('.tui-row').first(), 'a first row')
    );
    await shoot(page, `seathint-${theme}`, { viewportOnly: true });
    await page.close();

    // phone width (the 480px rules: branch and behind hidden, pill tightened)
    page = await newPage(400, theme);
    await shoot(page, `phone-${theme}`);
    await page.close();

    // focus states: tab from the top and shoot the first few focus stops
    page = await newPage(1280, theme);
    for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
    await shoot(page, `focus-${theme}`);
    await page.close();
  }

  console.log(`captures written to ${OUT}`);
} finally {
  await browser.close();
  server.kill();
}

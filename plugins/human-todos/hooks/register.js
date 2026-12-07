// packages/mod-kit/src/draw/cells.ts
var segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
var PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
var EMOJI = /\p{Emoji_Presentation}|\u20E3/u;
var EMOJI_BASE_WITH_VS16 = /^(?![A-Za-z])\p{Emoji}\uFE0F/u;
var ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\p{Cc}]/u;
var WIDE_RANGES = [
  [4352, 4447],
  [9001, 9002],
  [11904, 12350],
  [12353, 13311],
  [13312, 19903],
  [19968, 40959],
  [40960, 42191],
  [43360, 43391],
  [44032, 55203],
  [63744, 64255],
  [65072, 65135],
  [65280, 65376],
  [65504, 65510],
  [131072, 262141]
];
function graphemeWidth(grapheme) {
  if (EMOJI.test(grapheme) || EMOJI_BASE_WITH_VS16.test(grapheme))
    return 2;
  const first = grapheme.codePointAt(0) ?? 0;
  if (ZERO_WIDTH.test(grapheme))
    return 0;
  return WIDE_RANGES.some(([lo, hi]) => first >= lo && first <= hi) ? 2 : 1;
}
var graphemes = (text) => Array.from(segmenter.segment(text), (part) => part.segment);
function cellWidth(text) {
  if (PRINTABLE_ASCII.test(text))
    return text.length;
  return graphemes(text).reduce((n, grapheme) => n + graphemeWidth(grapheme), 0);
}
function cutCells(text, cells) {
  if (PRINTABLE_ASCII.test(text))
    return text.slice(0, Math.max(0, cells));
  let used = 0;
  let out = "";
  for (const grapheme of graphemes(text)) {
    used += graphemeWidth(grapheme);
    if (used > cells)
      break;
    out += grapheme;
  }
  return out;
}
function chunkCells(text, cells) {
  const out = [];
  let piece = "";
  let used = 0;
  for (const grapheme of graphemes(text)) {
    const w = graphemeWidth(grapheme);
    if (used + w > cells && piece !== "") {
      out.push(piece);
      piece = "";
      used = 0;
    }
    piece += grapheme;
    used += w;
  }
  out.push(piece);
  return out;
}
function padCells(text, cells) {
  return text + " ".repeat(Math.max(0, cells - cellWidth(text)));
}

// packages/mod-kit/src/draw/text.ts
function sp(t, style = {}) {
  return { t, ...style };
}
function widthOf(spans) {
  return spans.reduce((n, span) => n + cellWidth(span.t), 0);
}
function spanAt(line, x) {
  let from = 0;
  for (const span of line) {
    const to = from + cellWidth(span.t);
    if (span.action !== undefined && x >= from && x < to)
      return span;
    from = to;
  }
  return;
}
function hitAt(line, x) {
  if (!line)
    return;
  return spanAt(line, x)?.action ?? line.action;
}
var actionKey = (action) => JSON.stringify(action);
function spanHoverKey(span, row) {
  return span.action === undefined ? undefined : `${row}:${actionKey(span.action)}`;
}
function lineHoverKey(line) {
  return line.action === undefined ? undefined : actionKey(line.action);
}
function hoverKeyAt(lines, row, x) {
  const line = lines[row];
  if (!line)
    return;
  const span = spanAt(line, x);
  return span ? spanHoverKey(span, row) : lineHoverKey(line);
}
function wrap(text, width) {
  const out = [];
  for (const raw of text.split(`
`)) {
    let row = "";
    for (const word of raw.split(" ")) {
      const next = row === "" ? word : `${row} ${word}`;
      if (cellWidth(next) > width && row !== "") {
        out.push(row);
        row = word;
      } else
        row = next;
      if (cellWidth(row) > width) {
        const pieces = chunkCells(row, width);
        out.push(...pieces.slice(0, -1));
        row = pieces.at(-1) ?? "";
      }
    }
    out.push(row);
  }
  return out;
}
// packages/mod-kit/src/draw/theme.ts
var SYMBOL = {
  start: "┌",
  bar: "│",
  end: "└",
  active: "◆",
  submit: "◇",
  cancel: "■",
  warn: "▲",
  radioOn: "●",
  radioOff: "○",
  boxActive: "◻",
  boxOn: "◼",
  boxOff: "◻",
  selectEdge: "❯"
};
var ICON = {
  layers: "",
  done: "",
  todo: "",
  missing: "",
  back: "",
  next: "",
  collapse: "",
  chat: "",
  single: "\uDB81\uDC3E",
  multi: "\uDB80\uDD38",
  text: "\uDB81\uDE0E",
  review: "",
  edit: "",
  info: ""
};
var BRAND = { pink: "#FF6B9D", pinkDeep: "#e9578b", plum: "#161224", glyph: ICON.layers };
var FILL = {
  primary: { bg: "#2f9e5b", color: "black" },
  secondary: { bg: "#2b4a6b", color: "white" },
  neutral: { bg: "#4a4a4a", color: "white" },
  caution: { bg: "#b8902e", color: "black" },
  chip: { bg: "#3a3a3a", color: "white" },
  current: { bg: "#3aa8b8", color: "black" },
  disabled: { bg: "#262626", color: "#5c5c5c" },
  field: { bg: "#2c2c2c", color: "white" },
  brand: { bg: BRAND.pink, color: BRAND.plum },
  thread: { bg: "#3a3150", color: "#d4cbf5" }
};
var SCROLL = { track: "#383838", thumb: "#707070" };
var HOVER_FILL = {
  [BRAND.pink]: "#ff94b9",
  [BRAND.pinkDeep]: "#f57ba6",
  [FILL.primary.bg]: "#45c275",
  [FILL.secondary.bg]: "#3b6896",
  [FILL.neutral.bg]: "#666666",
  [FILL.caution.bg]: "#d6aa45",
  [FILL.chip.bg]: "#555555",
  [FILL.current.bg]: "#5fcfdc",
  [FILL.thread.bg]: "#4b4068"
};
var PRESS_FILL = {
  [BRAND.pink]: "#ea5d8c",
  [BRAND.pinkDeep]: "#d84a7d",
  [FILL.primary.bg]: "#288a4f",
  [FILL.secondary.bg]: "#26425f",
  [FILL.neutral.bg]: "#424242",
  [FILL.caution.bg]: "#a58127",
  [FILL.chip.bg]: "#333333",
  [FILL.current.bg]: "#3394a2",
  [FILL.thread.bg]: "#30293f"
};
var QUIET = { label: "#e0e0e0", rest: "#363636", hover: "#4a4a4a", press: "#404040", muted: "#999999" };
function hoverOf(span) {
  if (span.quiet)
    return { ...span, bg: QUIET.hover, color: "white" };
  if (span.chip)
    return { ...span, bg: span.chip };
  return span.bg ? { ...span, bg: HOVER_FILL[span.bg] ?? span.bg } : { ...span, bg: "#404040", dim: false };
}
function pressOf(span) {
  if (span.quiet)
    return { ...span, bg: QUIET.press, color: "white" };
  if (span.chip)
    return { ...span, bg: PRESS_FILL[span.chip] ?? span.chip };
  return span.bg ? { ...span, bg: PRESS_FILL[span.bg] ?? span.bg } : { ...span, bg: "#353535", dim: false };
}
function hovered(span) {
  const out = hoverOf(span);
  return span.mark ? { ...out, color: span.mark } : out;
}
function pressed(span) {
  const out = pressOf(span);
  return span.mark ? { ...out, color: span.mark } : out;
}
function markButtonAt(line, at, focus = {}) {
  const button = line[at];
  if (!button)
    return line;
  const lit = focus.pressing ? pressed(button) : hoverOf(button);
  let back = at - 1;
  while (back >= 0 && line[back].t === "")
    back -= 1;
  const prev = line[back];
  const keep = (spans) => Object.assign(spans, line.action === undefined ? {} : { action: line.action });
  if (prev && prev.action === undefined && /^ +$/.test(prev.t)) {
    const mark = prev.t.length >= 2 ? `${SYMBOL.selectEdge} ` : SYMBOL.selectEdge;
    const rest = prev.t.slice(mark.length);
    return keep([...line.slice(0, back), ...rest === "" ? [] : [{ ...prev, t: rest }], sp(mark, { bold: true, ...prev.bg && { bg: prev.bg } }), ...line.slice(back + 1, at), lit, ...line.slice(at + 1)]);
  }
  return keep([...line.slice(0, at), sp(SYMBOL.selectEdge, { bold: true }), lit, ...line.slice(at + 1)]);
}
var CURSOR_ROW = "#2e2e2e";
var ACCENT = { color: "cyan" };
var GRAY = { color: "gray" };
var DONE = { color: "green" };
var WARN = { color: "yellow" };
var DIM = { dim: true };
var MUTED = { cyan: "#62a4b0", green: "#72b072", yellow: "#baa75c", red: "#c46e6e", gray: "#6e6e6e", [BRAND.pink]: "#b05680" };
var MUTED_FILL = { [BRAND.pink]: { bg: "#9e5270", color: "#1f1a2b" }, [BRAND.pinkDeep]: { bg: "#884465", color: "#1f1a2b" }, [FILL.secondary.bg]: { bg: "#334659", color: "#b8b8b8" }, [FILL.thread.bg]: { bg: "#332d43", color: "#b0a8cc" }, [FILL.disabled.bg]: FILL.disabled, [FILL.field.bg]: { bg: "#323232", color: "#b8b8b8" }, [SCROLL.track]: { bg: "#353535" }, [SCROLL.thumb]: { bg: "#646464" } };
function muted(span) {
  if (span.mark)
    return { ...span, color: MUTED[span.mark] ?? span.mark, dim: false };
  if (span.quiet)
    return { ...span, color: QUIET.muted, dim: false };
  if (span.bg)
    return { ...span, ...MUTED_FILL[span.bg] ?? { bg: "#4a4a4a", color: "#b8b8b8" }, dim: false };
  if (span.color)
    return { ...span, color: MUTED[span.color] ?? span.color, dim: false };
  return { ...span, color: span.dim ? "#808080" : "#b8b8b8", dim: false };
}
// packages/mod-kit/src/widgets/text-edit.ts
var NAMED = new Set(["up", "down", "left", "right", "return", "enter", "tab", "backspace", "delete", "escape", "pageup", "pagedown", "home", "end", "insert"]);
function wrapKeeping(text, width) {
  const room = Math.max(1, width);
  const rows = [];
  let row = [];
  let used = 0;
  const flush = () => {
    rows.push(row.join(""));
    row = [];
    used = 0;
  };
  const place = (ch) => {
    const w = cellWidth(ch);
    if (used + w > room && row.length > 0)
      flush();
    row.push(ch);
    used += w;
  };
  for (const piece of text.match(/\S+|\s+/g) ?? [""]) {
    const chars = Array.from(piece);
    const wide = cellWidth(piece);
    if (/^\s+$/.test(piece) || used + wide <= room) {
      chars.forEach(place);
      continue;
    }
    if (row.length > 0)
      flush();
    chars.forEach(place);
  }
  rows.push(row.join(""));
  return rows;
}
// packages/mod-kit/src/widgets/scroll-bar.ts
function scrollBar(rows, total, offset) {
  if (total <= rows)
    return Array.from({ length: rows }, () => [sp("   ")]);
  const size = Math.max(1, Math.round(rows * rows / total));
  const at = Math.min(Math.max(0, offset), total - rows);
  const top = Math.round(at / (total - rows) * (rows - size));
  return Array.from({ length: rows }, (_, n) => [sp(" "), sp(" ", { bg: n >= top && n < top + size ? SCROLL.thumb : SCROLL.track }), sp(" ")]);
}
// packages/mod-kit/src/interact/focus.ts
function isEngaged(e) {
  return e.data?.type === "engaged";
}
// packages/mod-kit/src/interact/grid.ts
function gridResolve(rows, sel) {
  if (!sel)
    return { at: 0, col: rows[0]?.main ?? 0, hasFallen: false };
  const found = rows.findIndex((r) => r.key === sel.key);
  if (found < 0) {
    const at = Math.min(sel.at, rows.length - 1);
    return { at, col: rows[at]?.main ?? 0, hasFallen: true };
  }
  const col = rows[found].ids.indexOf(sel.button);
  return { at: found, col: col >= 0 ? col : rows[found].main, hasFallen: false };
}
function gridSelection(rows, spot) {
  const row = rows[spot.at];
  const button = row?.ids[spot.col];
  return row && button !== undefined ? { key: row.key, button, at: spot.at } : undefined;
}
function gridMove(rows, here, ev, options = {}) {
  if (rows.length === 0)
    return { handled: false };
  const tab = options.tabSteps === true && ev.key === "tab";
  const step = ev.key === "up" || tab && ev.shift ? -1 : ev.key === "down" || tab ? 1 : 0;
  if (step !== 0) {
    const at = Math.min(Math.max(0, here.at + step), rows.length - 1);
    return at === here.at ? { handled: true } : { handled: true, to: { at, col: rows[at].main } };
  }
  if (ev.key === "left" || ev.key === "right") {
    const col = here.col + (ev.key === "left" ? -1 : 1);
    return col >= 0 && col < (rows[here.at]?.ids.length ?? 0) ? { handled: true, to: { at: here.at, col } } : { handled: true };
  }
  return { handled: false };
}
function gridLook(span, focus) {
  const base = focus.pressing ? pressed(span) : span;
  return focus.marked ? markButtonAt([span], 0, { pressing: focus.pressing }) : [base];
}
// packages/mod-kit/src/interact/pointer.ts
function lookOf(state, focused) {
  const hover = state?.hover;
  const held = state?.pressed;
  return { focused, hover, pressed: held === hover ? held : undefined };
}
var labelOf = (text) => text.split(SYMBOL.selectEdge).join("").trim();
function runOf(line, n) {
  const armed = JSON.stringify(line[n].action);
  const carries = (m) => line[m]?.action !== undefined && JSON.stringify(line[m].action) === armed;
  let first = n;
  let last = n;
  while (carries(first - 1))
    first--;
  while (carries(last + 1))
    last++;
  return { armed, label: labelOf(line.slice(first, last + 1).map((s) => s.t).join("")) };
}
function controlAt(line, x) {
  if (!line)
    return;
  let from = 0;
  for (let n = 0;n < line.length; n++) {
    const to = from + cellWidth(line[n].t);
    if (line[n].action !== undefined && x >= from && x < to)
      return runOf(line, n);
    from = to;
  }
  return line.action === undefined ? undefined : { armed: JSON.stringify(line.action), label: labelOf(line.map((s) => s.t).join("")) };
}
function drawnAction(lines, held) {
  for (const line of lines) {
    if (line.action !== undefined && JSON.stringify(line.action) === held.armed && labelOf(line.map((s) => s.t).join("")) === held.label)
      return line.action;
    for (let n = 0;n < line.length; n++) {
      const run = line[n].action === undefined ? undefined : runOf(line, n);
      if (run && run.armed === held.armed && run.label === held.label)
        return line[n].action;
    }
  }
  return;
}
function attachPointer(surface, lines, opts) {
  const s = surface.state;
  const look = lookOf(s, opts.focused);
  if (s === undefined)
    return { look };
  const isActive = opts.isActive ?? (() => true);
  surface.onPointer((ev) => {
    const key = hoverKeyAt(lines, ev.y, ev.x);
    if (ev.type === "down") {
      opts.onEngage?.();
      if (!opts.focused || ev.button !== "left" || !key || !isActive())
        return;
      const held = controlAt(lines[ev.y], ev.x);
      return surface.setState({ ...s, pressed: key, hover: key, armed: held?.armed, label: held?.label, pressAt: `${ev.x},${ev.y}` });
    }
    if (ev.type === "up") {
      if (s.pressed === undefined)
        return;
      const { armed, label, pressAt } = s;
      surface.setState({ ...s, pressed: undefined, armed: undefined, label: undefined, pressAt: undefined });
      if (armed === undefined || label === undefined)
        return;
      const here = controlAt(lines[ev.y], ev.x);
      const isSame = here !== undefined && here.armed === armed && here.label === label;
      const isStill = s.hover === s.pressed && pressAt === `${ev.x},${ev.y}`;
      const action = isSame ? hitAt(lines[ev.y], ev.x) : isStill ? drawnAction(lines, { armed, label }) : undefined;
      if (action !== undefined)
        opts.onAction(action);
      return;
    }
    const next = ev.type === "leave" ? undefined : key;
    if (next !== s.hover && isActive())
      surface.setState({ ...s, hover: next });
  });
  return { look };
}

// packages/mod-kit/src/components/core.tsx
var current;
function rendering(tag) {
  if (!current)
    throw new Error(`kit: <${tag}> draws only inside kitClient`);
  return current;
}
function drawKit(frame, draw) {
  const outer = current;
  const render = { ...frame, entries: new Map, next: 0, handlers: new Map };
  current = render;
  try {
    const tree = draw();
    return { tree, lines: render.lines ?? [], handlers: render.handlers };
  } finally {
    current = outer;
  }
}
function kitComponent(tag, toLines) {
  const component = (props) => {
    const render = rendering(tag);
    const key = `kit:${render.next++}`;
    render.entries.set(key, { component: kit, props });
    const { Box } = render.elements;
    return /* @__PURE__ */ h(Box, {
      key
    });
  };
  const kit = Object.assign(component, { toLines });
  return kit;
}
function textOf(children) {
  if (Array.isArray(children))
    return children.map(textOf).join("");
  if (typeof children === "string" || typeof children === "number")
    return String(children);
  return "";
}
function ctxFor(render, owner, view) {
  const ctx = {
    ...view,
    bind: (name, run) => {
      const key = `${owner}:${name}`;
      render.handlers.set(key, run);
      return key;
    },
    parts: (nodes, over) => partsOf(render, nodes, { ...view, ...over }),
    layout: (nodes, over) => ctx.parts(nodes, over).flatMap((part) => ("text" in part) ? [[sp(part.text)]] : part.component.toLines(part.props, part.ctx))
  };
  return ctx;
}
function partsOf(render, nodes, view) {
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node === "boolean")
      return;
    if (Array.isArray(node))
      return node.forEach(walk);
    if (typeof node === "string" || typeof node === "number") {
      out.push({ text: String(node) });
      return;
    }
    const el = node;
    const key = el.props?.key;
    const entry = typeof key === "string" ? render.entries.get(key) : undefined;
    if (entry && typeof key === "string") {
      out.push({ component: entry.component, props: entry.props, ctx: ctxFor(render, key, view) });
      return;
    }
    const inner = el.children ?? el.props?.children;
    if (inner === undefined)
      throw new Error(`kit: a Panel lays out kit components and text, not a ${String(el.type)} element`);
    walk(inner);
  };
  walk(nodes);
  return out;
}

// packages/mod-kit/src/components/client.tsx
var KEY_PRESS_MS = 150;
function kitClient(body, options = {}) {
  return function KitClient(props, surface) {
    const seed = surface.state ?? options.initial?.(props) ?? {};
    if (surface.state === undefined)
      surface.setState(seed);
    let latest = seed;
    const setState = (next) => {
      latest = next;
      surface.setState(next);
    };
    const focused = options.focused ? options.focused(props) : props?.focused !== false;
    const engage = options.engaged && (() => surface.post(options.engaged(props)));
    let reveal;
    const ui = {
      width: surface.columns || 80,
      focused,
      get state() {
        return latest;
      },
      setState,
      post: (message) => surface.post(message),
      hide: () => surface.post({ type: "hide" }),
      onKey: (fn) => void surface.onKey((event) => {
        if (latest.keyPress)
          return;
        engage?.();
        if (focused && !latest.keyboard && options.revealKeys?.includes(event.key)) {
          setState({ ...latest, keyboard: true });
          reveal?.();
          return;
        }
        if (fn(event) === true && !latest.keyboard)
          setState({ ...latest, keyboard: true });
      }),
      get keyboard() {
        return latest.keyboard === true;
      },
      get keyPressing() {
        return latest.keyPress === true;
      },
      onReveal: (fn) => {
        reveal = fn;
      },
      pressFor: (run, ms = KEY_PRESS_MS) => {
        if (latest.keyPress)
          return;
        setState({ ...latest, keyPress: true });
        const stop = surface.every(ms, () => {
          stop();
          setState({ ...surface.state, keyPress: undefined });
          run();
        });
      }
    };
    const { tree, lines, handlers } = drawKit({ elements: surface.elements, look: lookOf(latest, focused), width: ui.width, focused }, () => body(props, ui));
    const local = {
      get state() {
        return latest;
      },
      setState,
      onPointer: (fn) => surface.onPointer((event) => {
        fn(event);
        if (latest.keyboard)
          setState({ ...latest, keyboard: undefined });
      })
    };
    attachPointer(local, lines, {
      focused,
      onAction: (key) => handlers.get(key)?.(),
      ...engage && { onEngage: engage },
      ...options.isActive && { isActive: () => options.isActive(latest) }
    });
    return tree;
  };
}

// packages/mod-kit/src/draw/render.tsx
function isControl(span, line, row, key) {
  if (span.action !== undefined)
    return spanHoverKey(span, row) === key;
  return span.isLabel === true && lineHoverKey(line) === key;
}
function styleOf(span, line, row, look) {
  if (!look.focused)
    return muted(span);
  const overRow = span.rowTint === true && [look.hover, look.pressed].some((key) => key !== undefined && lineHoverKey(line) === key);
  if (overRow)
    return span.bg !== undefined && span.bg !== CURSOR_ROW ? span : { ...span, bg: CURSOR_ROW };
  if (look.pressed !== undefined && isControl(span, line, row, look.pressed))
    return pressed(span);
  if (look.hover !== undefined && isControl(span, line, row, look.hover))
    return hovered(span);
  return span;
}
function renderLines(lines, elements, look) {
  const { Box, Text } = elements;
  return /* @__PURE__ */ h(Box, {
    flexDirection: "column"
  }, lines.map((line, n) => /* @__PURE__ */ h(Text, {
    key: `l${n}`,
    wrap: "truncate-end"
  }, line.map((span, m) => {
    const style = styleOf(span, line, n, look);
    return /* @__PURE__ */ h(Text, {
      key: `s${m}`,
      ...style.color && { color: style.color },
      ...style.bg && { backgroundColor: style.bg },
      ...style.dim && { dimColor: true },
      ...style.bold && { bold: true },
      ...style.italic && { italic: true },
      ...style.underline && { underline: true },
      ...style.inverse && { inverse: true }
    }, span.t);
  }))));
}

// packages/mod-kit/src/components/panel.tsx
function Panel(props) {
  const render = rendering("Panel");
  if (render.lines)
    throw new Error("kit: a Client draws one Panel");
  const lines = ctxFor(render, "panel", { width: props.width ?? render.width, focused: render.focused }).layout(props.children);
  render.lines = lines;
  return renderLines(lines, render.elements, render.look);
}

// packages/mod-kit/src/widgets/buttons.ts
var TONE_FILL = { primary: FILL.primary, secondary: FILL.secondary, neutral: FILL.neutral, caution: FILL.caution, brand: FILL.brand, thread: FILL.thread, quiet: { color: QUIET.label, bg: QUIET.rest, quiet: true }, plain: { color: QUIET.muted, quiet: true } };
var ROOMY = { indent: 3, pad: 2, gap: 3 };
var COMPACT = { indent: 1, pad: 1, gap: 1 };
function buttonSpan(button, pad = ROOMY.pad) {
  const fill = button.disabled ? FILL.disabled : TONE_FILL[button.tone ?? "secondary"];
  const edge = " ".repeat(pad);
  return sp(`${edge}${button.label}${edge}`, { ...fill, bold: !button.disabled && button.tone !== "quiet" && button.tone !== "plain", ...!button.disabled && { action: button.action } });
}
var widthWith = (left, right, { indent, pad, gap }) => indent + left.reduce((n, button) => n + cellWidth(button.label) + 2 * pad + gap, 0) + (right ? gap + cellWidth(right.label) + 2 * pad : 0);
var cut = (label, room) => cellWidth(label) <= room ? label : `${cutCells(label, Math.max(0, room - 1))}…`;
function buttonRow(left, right, width, indent) {
  const roomy = { ...ROOMY, indent: indent ?? ROOMY.indent };
  const space = widthWith(left, right, roomy) <= width ? roomy : { ...COMPACT, indent: indent ?? COMPACT.indent };
  const line = [sp(" ".repeat(space.indent))];
  for (const button of left)
    line.push(buttonSpan(button, space.pad), sp(" ".repeat(space.gap)));
  if (!right)
    return line;
  const room = width - widthOf(line) - space.gap - 2 * space.pad;
  const end = buttonSpan({ ...right, label: cut(right.label, Math.max(1, room)) }, space.pad);
  line.push(sp(" ".repeat(Math.max(space.gap, width - widthOf(line) - cellWidth(end.t)))), end);
  return line;
}
// brand/brand.json
var brand_default = {
  $schema: "./brand.schema.json",
  name: "mattstack",
  displayName: "mattstack",
  repo: { owner: "m4ttstack", name: "mattstack" },
  assets: "brand/horsey",
  previousNames: [],
  previousRepos: [],
  nextNames: ["horsey"]
};

// packages/brand/src/derive.ts
function derive(input) {
  const { $schema: _editorOnly, ...file } = input;
  const list = (items) => Object.freeze(items);
  const devName = `${file.name}-dev`;
  const repoSlug = `${file.repo.owner}/${file.repo.name}`;
  const allNames = list([
    ...file.nextNames,
    file.name,
    ...[...file.previousNames].reverse()
  ]);
  const allDevNames = list(allNames.map((n) => `${n}-dev`));
  const allRepoNames = list([
    file.repo.name,
    ...[...file.previousRepos].reverse()
  ]);
  const acceptedRepoNames = list([...new Set([...allRepoNames, ...allNames])]);
  return Object.freeze({
    ...file,
    repo: Object.freeze({ ...file.repo }),
    previousNames: list([...file.previousNames]),
    previousRepos: list([...file.previousRepos]),
    nextNames: list([...file.nextNames]),
    devName,
    repoSlug,
    feedUrl: `https://github.com/${repoSlug}/releases/latest/download/appcast.xml`,
    allNames,
    allDevNames,
    allRepoNames,
    acceptedRepoNames,
    bundleName: (f) => `${f === "dev" ? devName : file.name}.app`,
    allBundleNames: (f) => list((f === "dev" ? allDevNames : allNames).map((n) => `${n}.app`)),
    assetName: (version) => `${file.name}-${version}.zip`
  });
}

// packages/brand/src/names.ts
var brand = derive(brand_default);

// packages/mod-kit/src/patterns/hideable-pane.tsx
var DEFAULT_BAND_LABEL = `${brand.displayName} waiting`;
async function showPane($, pane, title) {
  const opened = await $.ui.open({ id: pane.id, title, focus: true });
  $.ui.invalidate("ui.render");
  return opened.isPlaced;
}
async function paneMessage($, e, pane, waiting) {
  const message = e.data;
  if (message?.type === "reopen" && waiting && waiting.formId === message.formId)
    await showPane($, pane, waiting.title);
  if (message?.type === "hide" && e.requestId === pane.id)
    await $.ui.close({ id: pane.id });
}
function registerPaneRedraw(on) {
  on("ui.close", async ($, e, next) => {
    const closed = await next(e);
    $.ui.invalidate("ui.render");
    return closed;
  });
}
async function bandAbovePrompt($, e, rest, waiting, pane, options = {}) {
  const label = pane.label ?? DEFAULT_BAND_LABEL;
  const els = $.ui.resolve(e);
  const { Box, Text, Button } = els;
  const Client = "Client" in els ? els.Client : undefined;
  const show = /* @__PURE__ */ h(Button, {
    key: `open-${pane.id}`,
    label: "Show",
    onPress: () => showPane($, pane, waiting.title)
  });
  const band = Client ? options.engineShow ? /* @__PURE__ */ h(Box, {
    flexDirection: "row",
    gap: 2
  }, /* @__PURE__ */ h(Client, {
    key: `band-${waiting.formId}`,
    module: "./band.js",
    flexGrow: 1,
    props: { formId: waiting.formId, title: waiting.title, label, bareText: true }
  }), show) : /* @__PURE__ */ h(Client, {
    key: `band-${waiting.formId}`,
    module: "./band.js",
    props: { formId: waiting.formId, title: waiting.title, label }
  }) : /* @__PURE__ */ h(Box, {
    flexDirection: "row",
    gap: 2
  }, /* @__PURE__ */ h(Text, {
    color: BRAND.pink
  }, `${BRAND.glyph} ${label} `), /* @__PURE__ */ h(Text, {
    wrap: "truncate-end"
  }, waiting.title), /* @__PURE__ */ h(Button, {
    key: `open-${pane.id}`,
    label: "Open",
    onPress: () => showPane($, pane, waiting.title)
  }));
  return /* @__PURE__ */ h(Box, {
    flexDirection: "column"
  }, band, rest);
}
async function isPlaced($, pane) {
  return (await $.ui.panes()).some((p) => p.id === pane.id && p.isPlaced);
}
function paneRows(e) {
  return e.props.scroll?.bodyRows ?? e.viewport?.rows ?? 30;
}
var wheels = new Map;
// packages/mod-kit/src/patterns/scroll-list.ts
var maxScroll = (total, windowRows) => Math.max(0, total - windowRows);
function revealOffset(view, index) {
  const stop = view.stops[index];
  const most = maxScroll(view.total, view.windowRows);
  if (!stop)
    return view.top;
  if (stop.first < view.top)
    return Math.max(0, stop.first);
  if (stop.last > view.top + view.windowRows - 1)
    return Math.min(most, Math.min(stop.first, stop.last - view.windowRows + 1));
  return view.top;
}
function isButtonInView(view, index, col) {
  const line = view.stops[index]?.lines[col];
  return line !== undefined && line >= view.top && line <= view.top + view.windowRows - 1;
}
function revealButtonOffset(view, index, col) {
  const line = view.stops[index]?.lines[col];
  if (line === undefined || isButtonInView(view, index, col))
    return view.top;
  return line < view.top ? line : Math.min(maxScroll(view.total, view.windowRows), line - view.windowRows + 1);
}
function lineOfAction(lines, action) {
  const wanted = JSON.stringify(action);
  return lines.findIndex((line) => line.some((span) => span.action !== undefined && JSON.stringify(span.action) === wanted));
}
var ellipsize = (text, cells) => cellWidth(text) <= cells ? text : `${cutCells(text, Math.max(0, cells - 1))}…`;
function clipLine(line, cells) {
  const out = [];
  let used = 0;
  for (const span of line) {
    const w = cellWidth(span.t);
    if (used + w <= cells) {
      out.push(span);
      used += w;
      continue;
    }
    const t = cutCells(span.t, cells - used);
    if (t !== "")
      out.push({ ...span, t });
    used += cellWidth(t);
    break;
  }
  out.push(sp(" ".repeat(Math.max(0, cells - used))));
  return out;
}
function wrappedButtons(lead, buttons, room, indent) {
  const pad = sp(" ".repeat(indent));
  let rest = buttons;
  const out = [];
  let withLead = lead.length > 0;
  while (rest.length > 0) {
    const leadIn = withLead ? 1 : 0;
    const avail = Math.max(1, room - widthOf([pad, ...withLead ? lead : []]));
    const draw = (some) => buttonRow(some, undefined, avail, leadIn);
    let n = rest.length;
    while (n > 0 && widthOf(draw(rest.slice(0, n))) > avail)
      n--;
    if (n === 0 && withLead) {
      out.push([pad, ...lead]);
      withLead = false;
      continue;
    }
    n = Math.max(1, n);
    out.push([pad, ...withLead ? lead : [], ...draw(rest.slice(0, n))]);
    rest = rest.slice(n);
    withLead = false;
  }
  return out;
}
function markLead(line, glyph) {
  const at = line.findIndex((span) => span.t.startsWith(`${glyph} `));
  if (at < 0)
    return line;
  const span = line[at];
  return [...line.slice(0, at), { ...span, t: glyph, color: BRAND.pink }, { ...span, t: span.t.slice(glyph.length) }, ...line.slice(at + 1)];
}
function windowLines(spec) {
  const focus = spec.focus ?? {};
  const chosen = focus.selected === undefined ? undefined : JSON.stringify(focus.selected);
  const range = focus.marked ? focus.range : undefined;
  const rail = [sp(SYMBOL.bar), sp(" ".repeat(Math.max(0, spec.gutter - 1)))];
  const plain = [sp(" ".repeat(spec.gutter))];
  return spec.shown.map((line, n) => {
    const at = spec.top + n;
    const hit = chosen ? line.findIndex((span) => span.action !== undefined && JSON.stringify(span.action) === chosen) : -1;
    const lit = hit < 0 ? line : focus.marked ? markButtonAt(line, hit, focus) : line.flatMap((span, i) => i === hit ? gridLook(span, focus) : [span]);
    const lead = range && at === range.first && spec.leadGlyph ? markLead(lit, spec.leadGlyph) : lit;
    const gutter = range && at >= range.first && at <= range.last ? rail : plain;
    return [...clipLine([...gutter, ...lead], spec.width - spec.barCells), ...spec.bar[n] ?? []];
  });
}
// packages/mod-kit/src/components/buttons.tsx
function buttonOf(props, ctx) {
  return { label: props.label ?? textOf(props.children), tone: props.tone, disabled: props.disabled, action: ctx.bind("press", () => props.onPress?.()) };
}
var Button = kitComponent("Button", (props, ctx) => [buttonRow([buttonOf(props, ctx)], undefined, ctx.width)]);
var ButtonRow = kitComponent("ButtonRow", (props, ctx) => {
  const buttons = (nodes) => ctx.parts(nodes).flatMap((part) => ("component" in part) && part.component === Button ? [buttonOf(part.props, part.ctx)] : []);
  return [buttonRow(buttons(props.children), buttons(props.right)[0], ctx.width)];
});

// packages/mod-kit/src/components/lines.tsx
function keyed(lines, key) {
  return lines.map((line) => {
    const out = line.map(({ action, ...span }) => action === undefined ? span : { ...span, action: key(action) });
    if (line.action !== undefined)
      out.action = key(line.action);
    return out;
  });
}
var Lines = kitComponent("Lines", (props, ctx) => keyed(props.lines, (action) => ctx.bind(JSON.stringify(action), () => props.onAction?.(action))));
var Span = kitComponent("Span", ({ children, ...style }) => [[sp(textOf(children), style)]]);
var Row = kitComponent("Row", (props, ctx) => [
  ctx.parts(props.children).flatMap((part) => {
    if ("text" in part)
      return [sp(part.text)];
    if (part.component === Button)
      return [buttonSpan(buttonOf(part.props, part.ctx))];
    return part.component.toLines(part.props, part.ctx)[0] ?? [];
  })
]);
// mods/human-todos/src/items.ts
var PLUGIN = "human-todos";
var TITLE = "Human Todos";
var KINDS = ["task", "run", "terminal", "link", "image"];
var LIVE_LINES_LOCAL = 15;
var LIVE_LINES_HERDR = 3;
var LINE_MAX = 300;
var TAIL_MAX = 8 * 1024;
var UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
var UNSEEN_IN_PROSE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
var EMOJI2 = /\p{Extended_Pictographic}[\u{FE0F}\p{Emoji_Modifier}]?(?:\u{200D}\p{Extended_Pictographic}[\u{FE0F}\p{Emoji_Modifier}]?)*/gu;
var isUnseenPath = (path) => UNSEEN.test(path.replace(EMOJI2, ""));
function unseenField(input) {
  if (UNSEEN.test((input.script ?? "").replace(/[\n\t]/g, "")))
    return "script";
  if (isUnseenPath(input.cwd ?? ""))
    return "cwd";
  if (UNSEEN.test(input.url ?? ""))
    return "url";
  if (Array.isArray(input.paths) && input.paths.some((p) => isUnseenPath(String(p))))
    return "paths";
  if (UNSEEN_IN_PROSE.test(input.title))
    return "title";
  if (UNSEEN_IN_PROSE.test((input.detail ?? "").replace(/[\n\t]/g, "")))
    return "detail";
  if (UNSEEN_IN_PROSE.test(input.doneLabel ?? ""))
    return "doneLabel";
  return;
}
function checkKind(input) {
  if (!KINDS.includes(input.kind))
    return `kind ${String(input.kind)} is not one of ${KINDS.join(", ")}.`;
  if ((input.kind === "run" || input.kind === "terminal") && !input.script?.trim())
    return `kind ${input.kind} needs a script.`;
  const unseen = unseenField(input);
  if (unseen)
    return `${unseen} has characters the user cannot see (control, direction or zero-width); leave them out.`;
  if (input.kind === "run" && input.cwd?.trim() && !input.cwd.startsWith("/"))
    return "cwd must be an absolute path; leave it out to run in the session's folder.";
  if (input.kind === "link" && !/^https?:\/\//.test(input.url ?? ""))
    return "kind link needs an http(s) url.";
  if (input.kind === "image") {
    const paths = Array.isArray(input.paths) ? input.paths : [];
    if (paths.length === 0)
      return "kind image needs paths: one absolute path per image.";
    const relative = paths.find((p) => typeof p !== "string" || !p.startsWith("/"));
    if (relative !== undefined)
      return `kind image needs absolute paths; ${String(relative)} is not one.`;
    const other = paths.find((p) => !isImageName(p));
    if (other !== undefined)
      return `kind image opens image files only (${IMAGE_EXTENSIONS.join(", ")}); ${other} is not one.`;
  }
  return;
}
var DONE_LABEL_MAX = 32;
function toTodo(id, input) {
  const hasScript = input.kind === "run" || input.kind === "terminal";
  return {
    id,
    kind: input.kind,
    title: input.title,
    status: "open",
    ...input.detail !== undefined && { detail: input.detail },
    ...hasScript && input.script !== undefined && { script: input.script },
    ...input.kind === "link" && input.url !== undefined && { url: input.url },
    ...input.kind === "image" && input.paths !== undefined && { paths: [...input.paths] },
    ...input.kind === "run" && input.cwd !== undefined && { cwd: input.cwd },
    ...input.kind !== "run" && input.doneLabel?.trim() && { doneLabel: input.doneLabel.trim().slice(0, DONE_LABEL_MAX) }
  };
}
function buttonsFor(todo) {
  if (todo.status === "confirming")
    return ["confirm", "cancel"];
  if (todo.status === "running") {
    const view = todo.runner === "local" ? "openLog" : "show";
    return [view, todo.isStopping ? "forceStop" : "stop"];
  }
  if (todo.status !== "open")
    return [];
  switch (todo.kind) {
    case "run":
      return ["run", "copy", "done", "skip"];
    case "terminal":
      return ["copy", "done", "skip"];
    case "link":
    case "image":
      return ["open", "done", "skip"];
    case "task":
      return ["done", "skip"];
  }
}
function isActionable(t) {
  return t.status === "open" || t.status === "confirming" || t.status === "running";
}
function hardWrap(text, width) {
  const rows = [];
  for (const line of text.split(`
`)) {
    if (line.length === 0)
      rows.push("");
    else
      rows.push(...chunkCells(line, width));
  }
  return rows;
}
function wrapWords(text, width) {
  const rows = [];
  for (const line of text.split(`
`)) {
    let row = "";
    for (const word of line.split(" ").filter((w) => w !== "")) {
      const joined = row === "" ? word : `${row} ${word}`;
      if (cellWidth(joined) <= width) {
        row = joined;
        continue;
      }
      if (row !== "")
        rows.push(row);
      const pieces = hardWrap(word, width);
      row = pieces.pop() ?? "";
      rows.push(...pieces);
    }
    rows.push(row);
  }
  return rows;
}
function clipLine2(line) {
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line;
}
function clipLines(lines) {
  return lines.map(clipLine2);
}
function tail(out, lines = 30) {
  const kept = clipLines(out.trimEnd().split(`
`).slice(-lines));
  let size = kept.reduce((sum, line) => sum + line.length + 1, 0);
  while (kept.length > 1 && size > TAIL_MAX)
    size -= (kept.shift() ?? "").length + 1;
  return kept.join(`
`);
}
function newToken() {
  return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}
function describe(list) {
  if (list.length === 0)
    return "No to-dos.";
  return list.map((t) => {
    const script = t.script ? `
    script: ${t.script.replaceAll(`
`, `
      `)}` : "";
    const images = t.paths?.length ? `
    images: ${t.paths.join(", ")}` : "";
    const where = t.forwardedTo ? " (in the shepherd's pane)" : "";
    return `#${t.id} [${t.status}] ${JSON.stringify(t.title)}${where}${script}${images}`;
  }).join(`
`);
}
var IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp"];
function isImageName(path) {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 && IMAGE_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase());
}
function fileName(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}
function quote(text) {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

// mods/human-todos/src/logs.ts
async function logFolder($) {
  const cache = await $.env.get("XDG_CACHE_HOME");
  if (cache)
    return `${cache}/human-todos`;
  const home = await $.env.get("HOME");
  if (!home)
    throw new Error("no home folder for the log");
  return `${home}/Library/Caches/human-todos`;
}
var KEPT_RUN_LOGS = 20;
var STALE_SPILL_MS = 24 * 60 * 60 * 1000;
var STALE_LOG_MS = 30 * 24 * 60 * 60 * 1000;
var DROPPED = `[earlier output was dropped]
`;
var JOIN_TIMEOUT_MS = 120000;
async function joinSpill($, spill, text, path) {
  const argv = ["/bin/sh", "-c", 'mkdir -p -- "$(dirname -- "$2")" && cat -- "$1" - > "$2"', "sh", spill, path];
  try {
    return (await $.process.run(argv, { stdin: text, timeoutMs: JOIN_TIMEOUT_MS })).exitCode === 0;
  } catch {
    return false;
  }
}
async function writeRunLog($, todoId, output, spill) {
  if (output.trim() === "" && spill === undefined)
    return;
  const folder = `${await logFolder($)}/runs`;
  const path = `${folder}/${await $.session.id()}-${todoId}-${await $.clock.now()}.log`;
  const text = output.endsWith(`
`) ? output : `${output}
`;
  if (typeof spill !== "string" || !await joinSpill($, spill, text, path)) {
    await $.fs.write(path, spill === undefined ? text : `${DROPPED}${text}`);
  }
  await pruneLogs($);
  return path;
}
async function pruneLogs($) {
  try {
    const root = await logFolder($);
    const folder = `${root}/runs`;
    const logs = (await $.fs.list(folder).catch(() => [])).filter((entry) => entry.kind === "file" && entry.name.endsWith(".log"));
    const now = await $.clock.now();
    const newest = [...logs].sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    const old = newest.filter((entry, n) => n >= KEPT_RUN_LOGS || now - entry.mtimeMs > STALE_LOG_MS);
    const maxAge = (name) => name.endsWith(".spill") ? STALE_SPILL_MS : name.endsWith(".log") ? STALE_LOG_MS : Number.POSITIVE_INFINITY;
    const stale = (await $.fs.list(root)).filter((entry) => entry.kind === "file" && now - entry.mtimeMs > maxAge(entry.name));
    const gone = [...old.map((entry) => `${folder}/${entry.name}`), ...stale.map((entry) => `${root}/${entry.name}`)];
    if (gone.length > 0)
      await $.process.run(["rm", "-f", "--", ...gone]);
  } catch {}
}

// mods/human-todos/src/wrapper.ts
function wrapped(token, script, cwd) {
  const wrapper = `trap : INT; printf "__todo_pid_${token} %s\\n" $$; builtin cd -qP -- "$2" && zsh -lc "$1"; printf "\\n__todo_exit_${token} %s\\n" $?`;
  return `zsh -c ${quote(wrapper)} todo ${quote(script)} ${quote(cwd)}`;
}
var killGroup = (pgid) => ["/bin/sh", "-c", `kill -KILL -- -${pgid}`];

// mods/human-todos/src/store.ts
import { atom, read, update } from "claude-code";

// mods/human-todos/src/spinner.ts
var FRAME_MS = 100;
var timer;
function stop() {
  timer?.cancel();
  timer = undefined;
}
async function hasRunning($) {
  return (await peekTodos($)).some((t) => t.status === "running");
}
async function syncSpinner($) {
  if (!await hasRunning($))
    return stop();
  if (timer)
    return;
  timer = $.clock.every(FRAME_MS, () => {
    (async () => {
      try {
        if (await hasRunning($))
          await bumpFrame($);
        else
          stop();
      } catch {}
    })();
  });
}

// mods/human-todos/src/store.ts
var todos = atom({ plugin: "human-todos", key: "todos" }, [], { shape: "todos-1" });
var nextId = atom({ plugin: "human-todos", key: "nextId" }, 1);
var notices = atom({ plugin: "human-todos", key: "notices" }, []);
var expanded = atom({ plugin: "human-todos", key: "expanded" }, []);
var composing = atom({ plugin: "human-todos", key: "composing" }, null);
var frame = atom({ plugin: "human-todos", key: "frame" }, 0);
var workspace = atom({ plugin: "human-todos", key: "herdrWorkspace" }, null);
var loadedFor = atom({ plugin: "human-todos", key: "loadedFor" }, null);
var isSaveFailed = atom({ plugin: "human-todos", key: "isSaveFailed" }, false);
var runnerPref = atom({ plugin: "human-todos", key: "runnerPref" }, "auto");
var drafts = new Map;
var LIST_PREFIX = "list:";
var MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
var saving = Promise.resolve();
function saveList($) {
  const run = saving.then(() => saveNow($));
  saving = run.catch(() => {});
  return run;
}
async function saveNow($) {
  try {
    const entry = {
      todos: await read($, todos),
      nextId: await read($, nextId),
      notices: await read($, notices),
      savedAt: await $.clock.now()
    };
    const owner = await read($, loadedFor);
    if (owner === null)
      return false;
    await $.store.set(`${LIST_PREFIX}${owner}`, entry);
    await update($, isSaveFailed, () => false);
    return true;
  } catch {
    if (await read($, isSaveFailed))
      return false;
    await update($, isSaveFailed, () => true);
    $.ui.toast("Could not save the to-do list; it will not survive a restart");
    return false;
  }
}
async function isListSaved($) {
  return !await read($, isSaveFailed);
}
function savedOrSave($) {
  return saveList($);
}
var loading;
var leaving;
var owner = null;
function isLeaving(id) {
  return id === leaving;
}
async function ensureLoaded($) {
  for (;; ) {
    const id = await $.session.id();
    if (await read($, loadedFor) === id || id === leaving)
      return;
    const pending = loading;
    if (pending) {
      await pending.done.catch(() => {});
      continue;
    }
    if (owner === id)
      return;
    const done = restoreList($).finally(() => {
      if (loading?.done === done)
        loading = undefined;
    });
    loading = { id, done };
    await done;
    await resumeWatching($);
    await syncSpinner($);
    return;
  }
}
async function boundWrite($, write) {
  for (let tries = 0;tries < 3; tries++) {
    await ensureLoaded($);
    const session = await $.session.id();
    if (await write(() => owner === session && session !== leaving))
      return;
  }
  throw new Error("no to-do list is loaded for this session");
}
async function addTodo($, input, extra = {}) {
  let todo;
  await boundWrite($, async (isMine) => {
    let id = 0;
    let isNumbered = false;
    await update($, nextId, (n) => {
      if (!isMine())
        return n;
      isNumbered = true;
      id = n;
      return n + 1;
    });
    if (!isNumbered)
      return false;
    const made = { ...toTodo(String(id), input), ...extra };
    let isAdded = false;
    await update($, todos, (list) => {
      if (!isMine())
        return list;
      isAdded = true;
      return [...list, made];
    });
    if (isAdded)
      todo = made;
    return isAdded;
  });
  await saveList($);
  return todo;
}
async function listTodos($) {
  await ensureLoaded($);
  return read($, todos);
}
async function patchTodo($, id, change) {
  await boundWrite($, async (isMine) => {
    let isApplied = false;
    await update($, todos, (list) => {
      if (!isMine())
        return list;
      isApplied = true;
      return list.map((t) => t.id === id ? { ...t, ...change } : t);
    });
    return isApplied;
  });
  await saveList($);
}
async function addNotice($, text) {
  await boundWrite($, async (isMine) => {
    let isApplied = false;
    await update($, notices, (list) => {
      if (!isMine())
        return list;
      isApplied = true;
      return list.includes(text) ? list : [...list, text];
    });
    return isApplied;
  });
  return saveList($);
}
async function addNoticeIn($, session, text) {
  let isAdded = false;
  await update($, notices, (list) => {
    if (owner !== session || session === leaving)
      return list;
    isAdded = true;
    return list.includes(text) ? list : [...list, text];
  });
  return isAdded && await saveList($) && owner === session;
}
async function patchSame($, session, was, change, also = () => true) {
  const isSame = (t) => t.id === was.id && t.title === was.title && t.forwardedTo === was.forwardedTo && t.from?.session === was.from?.session && t.from?.itemId === was.from?.itemId;
  let isChanged = false;
  await update($, todos, (list) => {
    if (owner !== session || session === leaving)
      return list;
    return list.map((t) => {
      if (!isSame(t) || !also(t))
        return t;
      isChanged = true;
      return { ...t, ...typeof change === "function" ? change(t) : change };
    });
  });
  return isChanged && await saveList($);
}
async function listNotices($) {
  await ensureLoaded($);
  return read($, notices);
}
async function dropNotices($, sent) {
  if (sent.length === 0)
    return;
  await update($, notices, (list) => list.filter((n) => !sent.includes(n)));
  await saveList($);
}
async function removeTodos($, pick) {
  const removed = [];
  await boundWrite($, async (isMine) => {
    let isApplied = false;
    await update($, todos, (list) => {
      if (!isMine())
        return list;
      isApplied = true;
      removed.length = 0;
      for (const t of list)
        if (pick(t))
          removed.push(t);
      return list.filter((t) => !pick(t));
    });
    return isApplied;
  });
  await saveList($);
  return removed;
}
function isFresh(entry, now) {
  return typeof entry?.savedAt === "number" && now - entry.savedAt <= MAX_AGE_MS;
}
function resume(t) {
  if (t.status === "confirming")
    return { ...t, status: "open" };
  if (t.status === "running" && !(t.runner === "herdr" && t.token && t.paneId && t.herdrSession)) {
    const { liveTail: _tail, isStopping: _stopping, ...rest } = t;
    return { ...rest, status: "open", note: "Ended without an exit code." };
  }
  return t;
}
async function restoreList($) {
  leaving = undefined;
  drafts.clear();
  const now = await $.clock.now();
  for (const key of await $.store.keys()) {
    if (!key.startsWith(LIST_PREFIX))
      continue;
    const entry = await $.store.get(key);
    if (!isFresh(entry, now))
      await $.store.delete(key);
  }
  const id = await $.session.id();
  owner = null;
  await update($, loadedFor, () => null);
  const mine = await $.store.get(`${LIST_PREFIX}${id}`);
  if (mine) {
    await update($, todos, () => mine.todos.map(resume));
    await update($, expanded, () => []);
    await update($, nextId, () => mine.nextId);
    await update($, notices, () => mine.notices ?? []);
  } else {
    await resetList($);
  }
  await update($, loadedFor, () => id);
  owner = id;
}
async function leaveList($) {
  owner = null;
  await saveList($);
  leaving = await $.session.id();
  await update($, loadedFor, () => null);
  await resetList($);
}
async function resetList($) {
  owner = null;
  await update($, todos, () => []);
  await update($, expanded, () => []);
  await update($, composing, () => null);
  await update($, nextId, () => 1);
  await update($, notices, () => []);
  drafts.clear();
}
function peekTodos($) {
  return read($, todos);
}
async function readPane($) {
  const list = await read($, todos);
  const open = await read($, composing);
  const isLive = open !== null && list.some((t) => t.id === open && t.status === "open");
  return { list, openIds: await read($, expanded), spin: await read($, frame), composing: isLive ? open : null };
}
async function toggleComposing($, id) {
  const open = await read($, composing);
  if (open !== null)
    drafts.delete(open);
  await update($, composing, () => open === id ? null : id);
}
async function closeComposing($) {
  const open = await read($, composing);
  if (open !== null)
    drafts.delete(open);
  await update($, composing, () => null);
}
async function bumpFrame($) {
  await update($, frame, (n) => n + 1);
}
function getRunnerPref($) {
  return read($, runnerPref);
}
async function setRunnerPref($, pref) {
  await update($, runnerPref, () => pref);
}
async function getWorkspace($, session) {
  const stored = await read($, workspace);
  return stored?.session === session ? stored.id : null;
}
async function setWorkspace($, session, id) {
  await update($, workspace, () => ({ session, id }));
}
async function toggleExpanded($, id) {
  await update($, expanded, (ids) => ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id]);
}

// mods/human-todos/src/herdr.ts
var POLL_MS = 1000;
var SCAN_LINES = 400;
var SHOW_LINES = 5000;
var LABEL_MAX = 40;
var POLLS_TO_END = 2;
var HERDR_MS = 15000;
var BG_SESSION = "mattstack-bg";
var OWN_SESSION = "human-todos";
var START_MS = 1e4;
var START_POLL_MS = 250;
var runs = new Map;
var placing = Promise.resolve();
var picking;
function sh($, command) {
  return $.process.run(["/bin/zsh", "-lc", command], { timeoutMs: HERDR_MS });
}
function herdrCommand(session, args) {
  return `env -u HERDR_SOCKET_PATH HERDR_SESSION=${quote(session)} herdr ${args}`;
}
function herdr($, session, args) {
  return sh($, herdrCommand(session, args));
}
async function herdrJson($, session, args) {
  const ran = await herdr($, session, args);
  if (ran.exitCode !== 0)
    return null;
  try {
    return JSON.parse(ran.stdout).result ?? null;
  } catch {
    return null;
  }
}
async function runningSessions($) {
  try {
    const ran = await sh($, "env -u HERDR_SOCKET_PATH herdr session list --json");
    if (ran.exitCode !== 0)
      return null;
    const listed = JSON.parse(ran.stdout).sessions ?? [];
    return listed.flatMap((s) => s.running && s.name ? [s.name] : []);
  } catch {
    return null;
  }
}
async function pickSession($) {
  const running = await runningSessions($);
  if (!running)
    return null;
  if (running.includes(BG_SESSION))
    return BG_SESSION;
  if (running.includes(OWN_SESSION))
    return OWN_SESSION;
  await sh($, `env -u HERDR_SOCKET_PATH HERDR_SESSION=${quote(OWN_SESSION)} nohup herdr --session ${quote(OWN_SESSION)} server >/dev/null 2>&1 </dev/null &!`);
  for (let waited = 0;; waited += START_POLL_MS) {
    if ((await runningSessions($))?.includes(OWN_SESSION))
      return OWN_SESSION;
    if (waited >= START_MS)
      return null;
    await $.clock.sleep(START_POLL_MS);
  }
}
function herdrSession($) {
  if (!picking) {
    picking = pickSession($).finally(() => {
      picking = undefined;
    });
  }
  return picking;
}
async function sharedWorkspace($, session) {
  const known = await getWorkspace($, session);
  if (known && await herdrJson($, session, `workspace get ${quote(known)}`))
    return known;
  const found = (await herdrJson($, session, "workspace list"))?.workspaces?.find((w) => w.label === TITLE)?.workspace_id;
  if (found)
    await setWorkspace($, session, found);
  return found;
}
async function repoName($) {
  const cwd = (await $.session.cwd()).replace(/\/+$/, "");
  try {
    const ran = await sh($, `cd ${quote(cwd)} && git rev-parse --path-format=absolute --git-common-dir`);
    const common = ran.stdout.trim().replace(/\/+$/, "");
    if (ran.exitCode === 0 && common.startsWith("/"))
      return fileName(common.slice(0, common.lastIndexOf("/")));
  } catch {}
  return fileName(cwd);
}
async function tabLabel($, todo) {
  const repo = await repoName($);
  return quote(`${repo ? `${repo} ` : ""}#${todo.id} ${todo.title}`.slice(0, LABEL_MAX));
}
async function paneFor($, session, todo, cwd) {
  if (todo.paneId && todo.herdrSession === session && await herdrJson($, session, `pane get ${quote(todo.paneId)}`))
    return { paneId: todo.paneId, tabId: todo.tabId };
  const label = await tabLabel($, todo);
  const shared = await sharedWorkspace($, session);
  if (shared) {
    const made = await herdrJson($, session, `tab create --workspace ${quote(shared)} --cwd ${quote(cwd)} --label ${label} --no-focus`);
    if (made?.root_pane?.pane_id)
      return { paneId: made.root_pane.pane_id, tabId: made.tab?.tab_id ?? made.root_pane.tab_id };
  }
  const made = await herdrJson($, session, `workspace create --cwd ${quote(cwd)} --label ${quote(TITLE)} --no-focus`);
  if (!made?.root_pane?.pane_id || !made.workspace?.workspace_id)
    return null;
  await setWorkspace($, session, made.workspace.workspace_id);
  if (made.root_pane.tab_id)
    await herdr($, session, `tab rename ${quote(made.root_pane.tab_id)} ${label}`);
  return { paneId: made.root_pane.pane_id, tabId: made.root_pane.tab_id };
}
function placeTab($, session, todo, cwd) {
  const placed = placing.then(() => paneFor($, session, todo, cwd));
  placing = placed.catch(() => {
    return;
  });
  return placed;
}
async function processInfo($, session, paneId) {
  return (await herdrJson($, session, `pane process-info --pane ${quote(paneId)}`))?.process_info;
}
async function paneIsIdle($, session, paneId) {
  const info = await processInfo($, session, paneId);
  return Boolean(info?.shell_pid && info.foreground_process_group_id === info.shell_pid);
}
async function foregroundGroup($, session, paneId) {
  const info = await processInfo($, session, paneId);
  const group = info?.foreground_process_group_id;
  return info?.shell_pid && group && group !== info.shell_pid ? group : undefined;
}
async function readPane2($, session, paneId, lines = SCAN_LINES) {
  try {
    const ran = await herdr($, session, `pane read ${quote(paneId)} --source recent-unwrapped --lines ${lines}`);
    return ran.exitCode === 0 ? ran.stdout : null;
  } catch {
    return null;
  }
}
function scanPane(text, token, script) {
  const lines = text.split(`
`);
  const marker = `__todo_exit_${token}`;
  const pidMarker = `__todo_pid_${token} `;
  const echoed = lines.findLastIndex((line) => line.includes(marker) && line.includes("%s"));
  const body = lines.slice(echoed === -1 ? 0 : echoed + script.split(`
`).length);
  const pidLine = body.findIndex((line) => /^\d+$/.test(line.trim().slice(pidMarker.length)) && line.trimStart().startsWith(pidMarker));
  const pgid = pidLine === -1 ? undefined : Number((body[pidLine] ?? "").trim().slice(pidMarker.length));
  const end = body.findIndex((line) => line.trimStart().startsWith(`${marker} `));
  const output = (end === -1 ? body : body.slice(0, end)).filter((line, i) => i !== pidLine && line.trim() !== "");
  if (end === -1)
    return { isEchoed: echoed !== -1, output, pgid };
  const code = Number.parseInt((body[end] ?? "").trimStart().slice(marker.length + 1), 10);
  return { isEchoed: echoed !== -1, output, exitCode: Number.isNaN(code) ? -1 : code, pgid };
}
function end(token) {
  runs.get(token)?.poller?.cancel();
  runs.delete(token);
}
async function conclude($, token, todo, outcome) {
  await report($, todo, outcome);
  end(token);
}
async function pollOnce($, token, run) {
  const todo = (await listTodos($)).find((t) => t.id === run.id);
  if (!todo || todo.status !== "running" || todo.token !== token || !todo.paneId || !todo.herdrSession)
    return end(token);
  const text = await readPane2($, todo.herdrSession, todo.paneId);
  if (run.isGone)
    return;
  if (text === null) {
    run.unreadPolls += 1;
    if (run.unreadPolls >= POLLS_TO_END)
      await conclude($, token, todo, { kind: "ended", outputTail: run.output.join(`
`) });
    return;
  }
  run.unreadPolls = 0;
  const scan = scanPane(text, token, todo.script ?? "");
  run.output = scan.output;
  if (scan.pgid !== undefined && scan.pgid !== todo.pgid) {
    await patchTodo($, todo.id, { pgid: scan.pgid });
    if (run.isGone)
      return;
  }
  const outputTail = scan.output.join(`
`);
  if (scan.exitCode !== undefined) {
    await conclude($, token, todo, todo.isStopping ? { kind: "stopped", outputTail } : { kind: "ran", exitCode: scan.exitCode, outputTail });
    return;
  }
  const isIdle = scan.isEchoed && await paneIsIdle($, todo.herdrSession, todo.paneId);
  if (run.isGone)
    return;
  run.idlePolls = isIdle ? run.idlePolls + 1 : 0;
  if (run.idlePolls >= POLLS_TO_END) {
    await conclude($, token, todo, { kind: "ended", outputTail });
    return;
  }
  const liveTail = clipLines(scan.output.slice(-LIVE_LINES_HERDR));
  if (JSON.stringify(liveTail) !== JSON.stringify(todo.liveTail))
    await patchTodo($, todo.id, { liveTail });
}
async function poll($, token) {
  const run = runs.get(token);
  if (!run || run.isBusy)
    return;
  run.isBusy = true;
  try {
    await pollOnce($, token, run);
  } catch {} finally {
    run.isBusy = false;
  }
}
function watch($, token) {
  const run = runs.get(token);
  if (!run || run.poller)
    return;
  run.poller = $.clock.every(POLL_MS, () => {
    poll($, token);
  });
}
async function startHerdr($, todo) {
  const session = todo.herdrSession;
  if (!session)
    throw new Error("no herdr server for the run");
  let token = "";
  do
    token = newToken();
  while (runs.has(token));
  const run = { id: todo.id, isGone: false, isBusy: false, idlePolls: 0, unreadPolls: 0, output: [] };
  runs.set(token, run);
  try {
    const cwd = todo.cwd ?? await $.session.cwd();
    const placed = await placeTab($, session, todo, cwd);
    if (!placed)
      throw new Error("herdr made no tab");
    const still = run.isGone ? undefined : (await listTodos($)).find((t) => t.id === todo.id);
    if (run.isGone || still?.status !== "running") {
      run.isGone = true;
      if (placed.tabId)
        await herdr($, session, `tab close ${quote(placed.tabId)}`);
      return end(token);
    }
    await patchTodo($, todo.id, { token, paneId: placed.paneId, tabId: placed.tabId, herdrSession: session, liveTail: [], isStopping: false, pgid: undefined });
    const typed = await herdr($, session, `pane run ${quote(placed.paneId)} ${quote(wrapped(token, todo.script ?? "", cwd))}`);
    if (typed.exitCode !== 0)
      throw new Error("herdr would not run the script");
  } catch (err) {
    end(token);
    if (run.isGone)
      return;
    await patchTodo($, todo.id, { token: undefined }).catch(() => {
      return;
    });
    throw err;
  }
  if (!run.isGone)
    watch($, token);
}
async function stopHerdr($, todo) {
  let isSent = false;
  try {
    isSent = todo.paneId !== undefined && todo.herdrSession !== undefined && (await herdr($, todo.herdrSession, `pane send-keys ${quote(todo.paneId)} ctrl+c`)).exitCode === 0;
  } catch {
    isSent = false;
  }
  if (isSent)
    return;
  await patchTodo($, todo.id, { isStopping: false });
  $.ui.toast(`Could not stop #${todo.id}`);
}
async function stillRunning($, todo, token) {
  if (runs.get(token)?.isGone)
    return;
  const current = (await listTodos($)).find((t) => t.id === todo.id);
  return current?.status === "running" && current.token === token ? current : undefined;
}
async function forceStopHerdr($, todo) {
  const token = todo.token;
  if (!token || !todo.paneId || !todo.herdrSession)
    return;
  const text = await readPane2($, todo.herdrSession, todo.paneId);
  const scan = text === null ? undefined : scanPane(text, token, todo.script ?? "");
  const recorded = todo.pgid ?? scan?.pgid;
  const group = await foregroundGroup($, todo.herdrSession, todo.paneId).catch(() => {
    return;
  });
  if (!await stillRunning($, todo, token))
    return;
  if (group === undefined || recorded !== undefined && recorded !== group) {
    $.ui.toast(`No process found for #${todo.id}, so Force stop sent ctrl+c again`);
    return stopHerdr($, todo);
  }
  const killed = await $.process.run(killGroup(group)).catch(() => null);
  if (killed?.exitCode !== 0) {
    $.ui.toast(`Could not force stop #${todo.id}`);
    return;
  }
  const current = await stillRunning($, todo, token);
  if (!current)
    return;
  const run = runs.get(token);
  if (run)
    run.isGone = true;
  await conclude($, token, current, { kind: "stopped", outputTail: (scan?.output ?? run?.output ?? []).join(`
`) });
}
async function showLog($, todo) {
  return `${await logFolder($)}/${await $.session.id()}-${todo.id}-herdr.log`;
}
async function showHerdr($, todo) {
  let step = "find the run's pane";
  try {
    if (!todo.paneId || !todo.herdrSession)
      throw new Error(`pane ${todo.paneId ?? "none"} on ${todo.herdrSession ?? "no server"}`);
    step = "read the pane";
    const text = await readPane2($, todo.herdrSession, todo.paneId, SHOW_LINES);
    if (text === null)
      throw new Error(`herdr would not read ${todo.paneId} on ${todo.herdrSession}`);
    step = "write the log";
    const path = await showLog($, todo);
    await $.fs.write(path, text);
    if (todo.logPath !== path)
      await patchTodo($, todo.id, { logPath: path });
    step = "open the log";
    const opened = await $.process.run(["open", "-t", path]);
    if (opened.exitCode !== 0)
      throw new Error(`open exited ${opened.exitCode}: ${opened.stderr.trim()}`);
  } catch (err) {
    $.ui.log(`human-todos: Show for #${todo.id} could not ${step}: ${err instanceof Error ? err.message : String(err)}`, { to: "debug" });
    $.ui.toast(`Could not show the output of #${todo.id}: could not ${step}`);
  }
}
async function cleanupHerdr($, todo) {
  const run = todo.token ? runs.get(todo.token) : undefined;
  if (todo.token && run) {
    run.isGone = true;
    end(todo.token);
  }
  if (todo.tabId && todo.herdrSession) {
    const closed = await herdr($, todo.herdrSession, `tab close ${quote(todo.tabId)}`);
    if (closed.exitCode !== 0)
      throw new Error(`herdr could not close tab ${todo.tabId}`);
  }
  if (todo.runner === "herdr" && todo.logPath)
    await $.process.run(["rm", "-f", "--", todo.logPath]).catch(() => {
      return;
    });
}
function releaseHerdr() {
  for (const [token, run] of [...runs]) {
    run.isGone = true;
    end(token);
  }
}
async function resumeWatching($) {
  for (const todo of await listTodos($)) {
    if (todo.status !== "running" || todo.runner !== "herdr" || !todo.token || !todo.paneId || !todo.herdrSession || runs.has(todo.token))
      continue;
    runs.set(todo.token, { id: todo.id, isGone: false, isBusy: false, idlePolls: 0, unreadPolls: 0, output: [] });
    watch($, todo.token);
  }
}

// mods/human-todos/src/forward.ts
var POLL_MS2 = 1000;
var BEAT_MS = 5000;
var STALE_MS = 15000;
var ALIVE = ".alive";
async function inboxRoot($) {
  const home = await $.env.get("HOME");
  if (!home)
    throw new Error("no home folder for the inbox");
  return `${home}/Library/Caches/human-todos/inbox`;
}
var isSessionId = (id) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
async function inboxOf($, session) {
  if (!isSessionId(session))
    throw new Error(`not a session id: ${JSON.stringify(session)}`);
  return `${await inboxRoot($)}/${session}`;
}
async function run($, argv) {
  const ran = await $.process.run(argv);
  if (ran.exitCode !== 0)
    throw new Error(`${argv[0]} failed: ${ran.stderr.trim()}`);
}
var lastStamp = 0;
async function send($, toSession, message) {
  const folder = await inboxOf($, toSession);
  lastStamp = Math.max(await $.clock.now(), lastStamp + 1);
  const name = `${String(lastStamp).padStart(15, "0")}-${newToken()}.json`;
  const temp = `${folder}/.${name}.tmp`;
  await $.fs.write(temp, JSON.stringify(message));
  try {
    await run($, ["mv", "-f", "--", temp, `${folder}/${name}`]);
  } catch (err) {
    await run($, ["rm", "-f", "--", temp]).catch(() => {});
    throw err;
  }
}
var isRecord = (v) => typeof v === "object" && v !== null;
function isAddInput(v) {
  if (!isRecord(v) || typeof v.kind !== "string" || typeof v.title !== "string")
    return false;
  const isOptionalText = (key) => v[key] === undefined || typeof v[key] === "string";
  const isPaths = v.paths === undefined || Array.isArray(v.paths) && v.paths.every((p) => typeof p === "string");
  return isPaths && ["detail", "script", "url", "cwd", "doneLabel"].every(isOptionalText);
}
function isOutcome(v) {
  if (!isRecord(v))
    return false;
  switch (v.kind) {
    case "done":
    case "skipped":
      return true;
    case "message":
      return typeof v.text === "string" && typeof v.done === "boolean";
    case "ran":
      return typeof v.exitCode === "number" && typeof v.outputTail === "string";
    case "stopped":
    case "ended":
      return typeof v.outputTail === "string";
    default:
      return false;
  }
}
function isMessage(v) {
  if (!isRecord(v))
    return false;
  const isText = (key) => typeof v[key] === "string";
  const isSender = typeof v.from === "string" && isSessionId(v.from);
  switch (v.kind) {
    case "add":
      return isSender && isText("label") && isText("itemId") && isAddInput(v.input);
    case "withdraw":
      return isSender && isText("itemId");
    case "reply":
      return isText("itemId") && isOutcome(v.outcome) && (v.log === undefined || v.log === null || typeof v.log === "string") && (v.id === undefined || typeof v.id === "string");
    case "returned":
      return isText("itemId");
    default:
      return false;
  }
}
async function readInbox($, session) {
  const folder = await inboxOf($, session);
  const entries = await $.fs.list(folder).catch(() => []);
  const names = entries.filter((e) => e.kind === "file" && e.name.endsWith(".json") && !e.name.startsWith(".")).map((e) => e.name).sort();
  const read = [];
  for (const name of names) {
    let text;
    try {
      text = await $.fs.read(`${folder}/${name}`);
    } catch {
      continue;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      message = undefined;
    }
    if (isMessage(message)) {
      read.push({ name, message });
      continue;
    }
    await quarantine($, session, name);
  }
  return read;
}
async function quarantine($, session, name) {
  const folder = await inboxOf($, session);
  $.ui.log(`moved unreadable message ${name} to bad/`, { to: "debug" });
  await run($, ["mkdir", "-p", "--", `${folder}/bad`]).then(() => run($, ["mv", "-f", "--", `${folder}/${name}`, `${folder}/bad/${name}`])).catch(() => {});
}
async function consume($, session, name) {
  const folder = await inboxOf($, session);
  await run($, ["rm", "-f", "--", `${folder}/${name}`]);
}
async function beat($, session) {
  const folder = await inboxOf($, session);
  await $.fs.write(`${folder}/${ALIVE}`, String(await $.clock.now()));
}
async function dropBeat($, session) {
  await $.fs.write(`${await inboxOf($, session)}/${ALIVE}`, "0");
}
async function handBack($, list) {
  const waiting = list.filter((t) => t.from && (t.status === "open" || t.status === "confirming" || t.status === "running"));
  const sent = await Promise.all(waiting.map((t) => send($, t.from?.session ?? "", { kind: "returned", itemId: t.from?.itemId ?? "" }).then(() => true, () => {
    $.ui.log(`could not hand #${t.id} back to ${t.from?.session}`, { to: "debug" });
    return false;
  })));
  return waiting.filter((_, n) => sent[n]);
}
async function forwardSetting($) {
  const to = (await $.env.get("HUMAN_TODOS_FORWARD_TO").catch(() => {
    return;
  }))?.trim();
  if (!to || !isSessionId(to) || to === await $.session.id())
    return null;
  return to;
}
async function forwardLabel($) {
  return (await $.env.get("HUMAN_TODOS_FORWARD_LABEL").catch(() => {
    return;
  }))?.trim() || repoName($);
}
async function isAlive($, session) {
  try {
    const at = Number((await $.fs.read(`${await inboxOf($, session)}/${ALIVE}`)).trim());
    return Number.isFinite(at) && await $.clock.now() - at <= STALE_MS;
  } catch {
    return false;
  }
}

// mods/human-todos/src/report.ts
var SETTLED = { liveTail: undefined, isStopping: false };
var outputLine = (log) => log === undefined ? "(no output)" : log ?? "(the output could not be saved)";
function settle(todo, outcome, log) {
  const who = `#${todo.id} ${JSON.stringify(todo.title)}`;
  const output = `Output: ${outputLine(log)}`;
  switch (outcome.kind) {
    case "done":
      return { patch: { status: "done" }, text: todo.kind !== "run" && todo.doneLabel ? `${who}: the user pressed ${JSON.stringify(todo.doneLabel)} (done).` : `${who}: the user marked it done.` };
    case "skipped":
      return { patch: { status: "skipped" }, text: `${who}: the user dismissed it.` };
    case "message":
      return outcome.done ? { patch: { status: "done" }, text: `${who}: the user marked it done and says: ${outcome.text}` } : { patch: {}, text: `${who}: the user says: ${outcome.text}` };
    case "ran": {
      const outputTail = tail(outcome.outputTail);
      return {
        patch: { ...SETTLED, status: outcome.exitCode === 0 ? "done" : "failed", exitCode: outcome.exitCode, outputTail },
        text: `The user ran ${who} from the pane: exit ${outcome.exitCode}. ${output}`
      };
    }
    case "stopped":
      return {
        patch: { ...SETTLED, status: "open", outputTail: tail(outcome.outputTail), note: "Stopped" },
        text: `The user stopped ${who} before it finished. It is open again. ${output}`
      };
    case "ended":
      return {
        patch: { ...SETTLED, status: "open", outputTail: tail(outcome.outputTail), note: "Ended without an exit code." },
        text: `${who} ended in its tab without reporting an exit code (most likely stopped). It is open again. ${output}`
      };
  }
}
async function savedOutput($, todo, outcome) {
  if (!("outputTail" in outcome))
    return;
  try {
    return await writeRunLog($, todo.id, outcome.outputTail, "spill" in outcome ? outcome.spill : undefined);
  } catch {
    return null;
  }
}
function submitWithNotices($, e, next) {
  if (e.command)
    return next(e);
  return carrying($, (waiting) => next(waiting.length ? { ...e, context: [...e.context ?? [], ...waiting] } : e));
}
function submit($, text) {
  return carrying($, (waiting) => $.prompt.submit({ text: [`[${TITLE}] ${text}`, ...waiting].join(`
`) }));
}
var inFlight = new Set;
async function carrying($, send) {
  const waiting = (await listNotices($)).filter((n) => !inFlight.has(n));
  for (const n of waiting)
    inFlight.add(n);
  try {
    const result = await send(waiting);
    if (result.drop === undefined)
      await dropNotices($, waiting);
    return result;
  } finally {
    for (const n of waiting)
      inFlight.delete(n);
  }
}
var replying = new Set;
async function replyTo($, session, todo, from, outcome, log) {
  const claim = `${session}:${todo.id}`;
  if (replying.has(claim))
    return false;
  replying.add(claim);
  try {
    const { spill: _spill, ...rest } = outcome;
    const sent = rest;
    const replyId = newToken();
    const isRunOutcome = outcome.kind === "ran" || outcome.kind === "stopped" || outcome.kind === "ended";
    let isSent = true;
    try {
      await sendReply($, from, replyId, sent, log);
    } catch {
      isSent = false;
      $.ui.log(`could not reply to ${from.session} about #${todo.id}`, { to: "debug" });
      if (!isRunOutcome) {
        $.ui.toast(`Could not tell the worker about #${todo.id}`);
        return false;
      }
    }
    const queued = { id: replyId, outcome: sent, ...log !== undefined && { log } };
    const pending = (t) => isSent ? {} : { pendingReplies: [...t.pendingReplies ?? [], queued] };
    await patchSame($, session, todo, (now) => ({ ...settle(todo, outcome, log).patch, ...pending(now) }));
    await syncSpinner($);
    return isSent;
  } finally {
    replying.delete(claim);
  }
}
function sendReply($, from, id, outcome, log) {
  return send($, from.session, { kind: "reply", itemId: from.itemId, id, outcome, ...log !== undefined && { log } });
}
var resending = new Set;
async function retryReplies($, session, list) {
  for (const t of list) {
    const from = t.from;
    const claim = `${session}:${t.id}`;
    if (!from || !t.pendingReplies?.length || resending.has(claim))
      continue;
    resending.add(claim);
    try {
      for (const reply of t.pendingReplies) {
        await sendReply($, from, reply.id, reply.outcome, reply.log);
        await patchSame($, session, t, (now) => ({ pendingReplies: (now.pendingReplies ?? []).filter((r) => r.id !== reply.id) }));
      }
    } catch {} finally {
      resending.delete(claim);
    }
  }
}
async function deliver($, todo, outcome, log, told, replyId) {
  const session = await $.session.id();
  const { patch, text } = settle(todo, outcome, log);
  if (!told.isTold) {
    if (outcome.kind === "skipped") {
      if (!await addNoticeIn($, session, `[${TITLE}] ${text}`))
        return false;
    } else if (!await tell($, text)) {
      return false;
    }
    told.mark();
  }
  const seen = replyId ? { seenReplies: [...todo.seenReplies ?? [], replyId] } : {};
  return patchSame($, session, todo, { ...patch, ...seen });
}
async function tell($, text) {
  const sent = await submit($, text).catch(() => ({ drop: "failed" }));
  return !(("drop" in sent) && sent.drop !== undefined);
}
async function report($, todo, outcome) {
  const session = await $.session.id();
  const log = await savedOutput($, todo, outcome);
  if (await $.session.id() !== session)
    return false;
  if (todo.from)
    return replyTo($, session, todo, todo.from, outcome, log);
  const { patch, text } = settle(todo, outcome, log);
  const warn = () => {
    $.ui.log(`could not send #${todo.id} to the agent`, { to: "debug" });
    $.ui.toast(`Could not tell the agent about #${todo.id}`);
  };
  if (outcome.kind === "message" && !outcome.done) {
    const sent = await submit($, text).catch(() => ({ drop: "failed" }));
    if ("drop" in sent && sent.drop !== undefined) {
      warn();
      return false;
    }
    await patchTodo($, todo.id, patch);
    await syncSpinner($);
    return true;
  }
  await patchTodo($, todo.id, patch);
  await syncSpinner($);
  if (outcome.kind === "skipped") {
    await addNotice($, `[${TITLE}] ${text}`);
    return true;
  }
  if (outcome.kind === "message") {
    tell($, text).then(async (isTold) => {
      if (isTold)
        return;
      $.ui.log(`could not send #${todo.id} to the agent`, { to: "debug" });
      await addNotice($, `[${TITLE}] ${text}`);
      $.ui.toast(`Could not tell the agent about #${todo.id} yet; your message goes with the next prompt`);
    }).catch(warn);
    return true;
  }
  submit($, text).then((sent) => {
    if (sent.drop !== undefined)
      warn();
  }).catch(warn);
  return true;
}

// mods/human-todos/src/local.ts
var PID_LINE = /^__human_todo_pid__(\d+)$/;
var FLUSH_MS = 1000;
var WINDOW = 1024 * 1024;
var SLACK = WINDOW;
var SPILL_CAP = 20 * 1024 * 1024;
var TAIL_SCAN = 64 * 1024;
var jobs = new Map;
function signal($, pid, sig = "TERM") {
  const walk = 'walk() { for c in $(pgrep -P "$1"); do walk "$c"; done; echo "$1"; }';
  return $.process.run(["/bin/sh", "-c", `${walk}; kill -${sig} $(walk ${pid}) 2>/dev/null`]);
}
function scanStderr(held, text) {
  const buffered = held + text;
  const cut = buffered.lastIndexOf(`
`) + 1;
  let passed = "";
  let pid;
  for (const line of buffered.slice(0, cut).split(`
`).slice(0, -1)) {
    const marker = pid === undefined ? PID_LINE.exec(line) : null;
    if (marker)
      pid = Number(marker[1]);
    else
      passed += `${line}
`;
  }
  const rest = buffered.slice(cut);
  return pid === undefined ? { held: rest, passed } : { held: "", passed: passed + rest, pid };
}
function liveLines(output) {
  return output.split(`
`).filter((line) => line.trim() !== "").slice(-LIVE_LINES_LOCAL);
}
async function startLocal($, todo) {
  let token = newToken();
  while (jobs.has(token))
    token = newToken();
  const job = { isStopped: false, isGone: false };
  jobs.set(token, job);
  const logPath = `${await logFolder($)}/${await $.session.id()}-${todo.id}-${token}.log`;
  const spillPath = logPath.replace(/\.log$/, ".spill");
  const abandon = async () => {
    jobs.delete(token);
    await $.process.run(["rm", "-f", "--", logPath]).catch(() => {
      return;
    });
  };
  await $.fs.write(logPath, "");
  if (job.isGone)
    return abandon();
  if (todo.logPath)
    await $.process.run(["rm", "-f", "--", todo.logPath]).catch(() => {
      return;
    });
  if (job.isGone)
    return abandon();
  await patchTodo($, todo.id, { token, logPath, liveTail: [], isStopping: false });
  const still = job.isGone ? undefined : (await listTodos($)).find((t) => t.id === todo.id);
  if (job.isGone || still?.status !== "running" || still.token !== token) {
    await abandon();
    if (!job.isGone && still?.token === token)
      await patchTodo($, todo.id, { token: undefined, logPath: undefined }).catch(() => {
        return;
      });
    return;
  }
  let output = "";
  let isTrimmed = false;
  let held = "";
  let revision = 0;
  let written = 0;
  let isWriteFailed = false;
  let spilled = Promise.resolve();
  let isSpillFailed = false;
  let spilledLength = 0;
  let isSpillFull = false;
  let endsLine = true;
  const spill = (whole) => {
    if (isSpillFull)
      return;
    const room = SPILL_CAP - spilledLength;
    isSpillFull = whole.length > room;
    const head = isSpillFull ? whole.slice(0, room) : whole;
    spilledLength += head.length;
    if (head !== "")
      endsLine = head.endsWith(`
`);
    const text = isSpillFull ? `${head}${endsLine ? "" : `
`}${DROPPED}` : head;
    spilled = spilled.then(async () => {
      if (isSpillFailed)
        return;
      const appended = await $.process.run(["/bin/sh", "-c", 'cat >> "$1"', "sh", spillPath], { stdin: text });
      if (appended.exitCode !== 0)
        isSpillFailed = true;
    }).catch(() => {
      isSpillFailed = true;
    });
  };
  const cut = () => {
    spill(output.slice(0, -WINDOW));
    output = output.slice(-WINDOW);
    isTrimmed = true;
  };
  const append = (text) => {
    output += text;
    if (output.length > WINDOW + SLACK)
      cut();
    revision += 1;
  };
  const kept = () => output.length > WINDOW ? output.slice(-WINDOW) : output;
  const isCut = () => isTrimmed || output.length > WINDOW;
  let queue = Promise.resolve();
  const writeOut = async () => {
    if (job.isGone || revision === written)
      return;
    written = revision;
    try {
      await $.fs.write(logPath, isCut() ? `${DROPPED}${kept()}` : output);
    } catch {
      if (!isWriteFailed)
        $.ui.toast(`Could not save the output of #${todo.id}`);
      isWriteFailed = true;
    }
    if (job.isGone)
      return;
    await patchTodo($, todo.id, { liveTail: clipLines(liveLines(output.slice(-TAIL_SCAN))) }).catch(() => {
      return;
    });
  };
  const flush = () => queue = queue.then(writeOut);
  const ticker = $.clock.every(FLUSH_MS, () => {
    flush();
  });
  const child = $.process.spawn({
    argv: ["/bin/zsh", "-lc", `print -u2 "__human_todo_pid__$$"; ${todo.script ?? ""}`],
    cwd: todo.cwd
  });
  let step;
  try {
    step = await child.next();
  } catch (err) {
    ticker.cancel();
    jobs.delete(token);
    await $.process.run(["rm", "-f", "--", logPath]).catch(() => {
      return;
    });
    await patchTodo($, todo.id, { token: undefined, logPath: undefined }).catch(() => {
      return;
    });
    throw err;
  }
  let exitCode = -1;
  try {
    while (!step.done) {
      if (job.pid === undefined && step.value.stream === "stderr") {
        const scanned = scanStderr(held, step.value.text);
        held = scanned.held;
        append(scanned.passed);
        if (scanned.pid !== undefined) {
          job.pid = scanned.pid;
          if (job.isGone)
            await signal($, job.pid);
        }
      } else {
        append(step.value.text);
      }
      step = await child.next();
    }
    exitCode = step.value.code ?? (step.value.signal ? 130 : -1);
  } catch (err) {
    append(`
${String(err)}`);
  }
  append(held);
  if (output.length > WINDOW)
    cut();
  ticker.cancel();
  await spilled;
  const dropSpill = async () => {
    if (isTrimmed)
      await $.process.run(["rm", "-f", "--", spillPath]).catch(() => {
        return;
      });
  };
  if (job.isGone) {
    jobs.delete(token);
    return dropSpill();
  }
  await flush();
  jobs.delete(token);
  if (job.isGone)
    return dropSpill();
  const saved = { outputTail: output, spill: isTrimmed ? isSpillFailed ? null : spillPath : undefined };
  try {
    await report($, todo, job.isStopped ? { kind: "stopped", ...saved } : { kind: "ran", exitCode, ...saved });
  } finally {
    await dropSpill();
  }
}
async function stopLocal($, todo) {
  const job = todo.token ? jobs.get(todo.token) : undefined;
  if (job?.pid === undefined) {
    await patchTodo($, todo.id, { isStopping: false });
    $.ui.toast("Still starting; try Stop again in a moment");
    return;
  }
  job.isStopped = true;
  try {
    await signal($, job.pid);
  } catch {
    job.isStopped = false;
    await patchTodo($, todo.id, { isStopping: false });
    $.ui.toast(`Could not stop #${todo.id}`);
  }
}
async function forceStopLocal($, todo) {
  const job = todo.token ? jobs.get(todo.token) : undefined;
  if (job?.pid === undefined)
    return;
  try {
    await signal($, job.pid, "KILL");
  } catch {
    $.ui.toast(`Could not force stop #${todo.id}`);
  }
}
async function showLocal(_$, _todo) {}
async function releaseLocal($) {
  const held = [...jobs.values()];
  for (const job of held)
    job.isGone = true;
  let isFailed = false;
  for (const job of held) {
    if (job.pid === undefined)
      continue;
    await signal($, job.pid).catch(() => {
      isFailed = true;
    });
  }
  if (isFailed)
    throw new Error("A local run could not be stopped");
}
async function cleanupLocal($, todo) {
  const job = todo.token ? jobs.get(todo.token) : undefined;
  try {
    if (job) {
      job.isGone = true;
      if (job.pid !== undefined)
        await signal($, job.pid);
    }
  } finally {
    if (todo.logPath)
      await $.process.run(["rm", "-f", "--", todo.logPath]);
  }
}

// mods/human-todos/src/runners.ts
function startRun($, todo) {
  return todo.runner === "herdr" ? startHerdr($, todo) : startLocal($, todo);
}
function stopRun($, todo) {
  return todo.runner === "herdr" ? stopHerdr($, todo) : stopLocal($, todo);
}
function forceStopRun($, todo) {
  return todo.runner === "herdr" ? forceStopHerdr($, todo) : forceStopLocal($, todo);
}
function showRun($, todo) {
  return todo.runner === "herdr" ? showHerdr($, todo) : showLocal($, todo);
}
function cleanupRun($, todo) {
  return todo.runner === "herdr" ? cleanupHerdr($, todo) : cleanupLocal($, todo);
}

// mods/human-todos/src/actions.ts
var confirmingIds = new Set;
async function chooseRunner($) {
  const pref = await getRunnerPref($);
  if (pref === "local")
    return { runner: "local" };
  const session = await herdrSession($);
  if (session)
    return { runner: "herdr", session };
  return pref === "herdr" ? null : { runner: "local" };
}
async function launch($, todo) {
  try {
    await startRun($, todo);
    return;
  } catch {}
  try {
    const held = (await listTodos($)).find((t) => t.id === todo.id);
    if (held?.tabId)
      await cleanupHerdr($, held).catch(() => {
        return;
      });
    const gone = { runner: undefined, token: undefined, paneId: undefined, tabId: undefined };
    await patchTodo($, todo.id, { ...gone, status: "open", liveTail: undefined, note: "Could not start" });
    await syncSpinner($);
  } catch {}
  $.ui.toast(`Could not start #${todo.id}`);
}
async function confirm($, todo) {
  const fresh = { runner: undefined, liveTail: [], isStopping: false, note: undefined, exitCode: undefined, outputTail: undefined };
  await patchTodo($, todo.id, { ...fresh, status: "running" });
  await syncSpinner($);
  const chosen = await chooseRunner($);
  const still = (await listTodos($)).find((t) => t.id === todo.id);
  if (still?.status !== "running")
    return;
  if (!chosen) {
    await patchTodo($, todo.id, { status: "open", liveTail: undefined, note: "herdr is not running" });
    await syncSpinner($);
    $.ui.toast(`herdr is not running and could not be started, so #${todo.id} did not run`);
    return;
  }
  const where = chosen.runner === "herdr" ? { runner: chosen.runner, herdrSession: chosen.session } : { runner: chosen.runner };
  await patchTodo($, todo.id, where);
  launch($, { ...still, ...where });
}
async function stop2($, todo) {
  if (todo.isStopping)
    return;
  if (!todo.runner) {
    await patchTodo($, todo.id, { status: "open", liveTail: undefined, note: "Stopped" });
    await syncSpinner($);
    return;
  }
  await patchTodo($, todo.id, { isStopping: true });
  $.ui.toast(`Stopping #${todo.id}`);
  await stopRun($, { ...todo, isStopping: true });
}
async function forceStop($, todo) {
  $.ui.toast(`Force stopping #${todo.id}`);
  await forceStopRun($, todo);
}
async function openLink($, url) {
  if (!/^https?:\/\//.test(url))
    return $.ui.toast("Only http and https links open from here");
  await $.process.run(["open", url]);
}
async function openImages($, todo) {
  const real = [];
  for (const path of todo.paths ?? []) {
    const stat = path.startsWith("/") ? await $.fs.stat(path, { resolve: true }).catch(() => {
      return;
    }) : undefined;
    const landed = stat?.realPath;
    if (stat?.kind !== "file" || landed === undefined || !landed.startsWith("/") || !isImageName(landed)) {
      return $.ui.toast(`Could not open #${todo.id}: ${fileName(path)} is not an image file`);
    }
    real.push(landed);
  }
  if (real.length === 0)
    return $.ui.toast(`#${todo.id} has no images to open`);
  const opened = await $.process.run(["open", ...real]);
  if (opened.exitCode !== 0)
    $.ui.toast(`Could not open the images for #${todo.id}`);
}
var USES = new Set(["run", "confirm", "copy", "open"]);
async function askFirst($, todo) {
  const cwd = todo.cwd?.trim() ? todo.cwd : await $.session.cwd();
  if (!cwd.startsWith("/"))
    return $.ui.toast(`#${todo.id} has no absolute folder to run in, so it cannot be run`);
  if (unseenField({ ...todo, cwd }))
    return $.ui.toast(`#${todo.id} has hidden characters in its cwd, so it cannot be used`);
  await patchTodo($, todo.id, { status: "confirming", cwd });
}
async function press($, todo, button, surface) {
  const current = (await listTodos($)).find((t) => t.id === todo.id);
  if (!current)
    return;
  const unseen = USES.has(button) ? unseenField(current) : undefined;
  if (unseen)
    return $.ui.toast(`#${current.id} has hidden characters in its ${unseen}, so it cannot be used`);
  switch (button) {
    case "run":
      if (current.status === "open")
        await askFirst($, current);
      return;
    case "cancel":
      if (current.status === "confirming")
        await patchTodo($, current.id, { status: "open" });
      return;
    case "confirm":
      if (current.status !== "confirming" || confirmingIds.has(current.id))
        return;
      confirmingIds.add(current.id);
      try {
        await confirm($, current);
      } finally {
        confirmingIds.delete(current.id);
      }
      return;
    case "done":
    case "skip":
      if (current.status === "open")
        await report($, current, { kind: button === "done" ? "done" : "skipped" });
      return;
    case "stop":
      if (current.status === "running")
        await stop2($, current);
      return;
    case "forceStop":
      if (current.status === "running" && current.isStopping && current.runner)
        await forceStop($, current);
      return;
    case "show":
      if (current.status === "running" && current.runner)
        await showRun($, current);
      else
        $.ui.log(`human-todos: Show for #${current.id} came after its run ended (${current.status})`, { to: "debug" });
      return;
    case "open":
      return current.kind === "image" ? openImages($, current) : openLink($, current.url ?? "");
    case "copy":
      if (current.script)
        await $.ui.copy({ text: current.script, surface });
      return;
    case "openLog":
      if (current.logPath)
        await $.process.run(["open", "-t", current.logPath]);
      return;
  }
}
async function cleanup($, gone) {
  let isFailed = false;
  for (const t of gone) {
    try {
      if (t.runner)
        await cleanupRun($, t);
    } catch {
      isFailed = true;
    }
    try {
      if (t.tabId && t.runner !== "herdr")
        await cleanupHerdr($, t);
    } catch {
      isFailed = true;
    }
  }
  await syncSpinner($);
  if (isFailed)
    throw new Error("A runner could not tidy up");
}
async function release($) {
  let isFailed = false;
  releaseHerdr();
  try {
    await releaseLocal($);
  } catch {
    isFailed = true;
  }
  await syncSpinner($);
  if (isFailed)
    throw new Error("A runner could not let go");
}
function registerActions(on) {
  on("command.run", { command: "todos-runner" }, async ($, e) => {
    const choice = e.args.trim();
    if (choice !== "auto" && choice !== "herdr" && choice !== "local") {
      return { text: `Runner is ${await getRunnerPref($)}. Use /todos-runner auto, herdr or local.` };
    }
    await setRunnerPref($, choice);
    return { text: `Run now uses ${choice === "auto" ? "herdr when it is available, else the plugin itself" : choice}.` };
  });
}

// mods/human-todos/src/pane.tsx
import { atom as atom2, read as read2, update as update2 } from "claude-code";

// mods/human-todos/src/pane/model.ts
var SCRIPT_ROWS = 2;
var FINISHED_SHOWN = 8;
var LABELS = {
  run: "Run",
  open: "Open",
  copy: "Copy",
  done: "Done",
  skip: "Dismiss",
  confirm: "Confirm",
  cancel: "Cancel",
  show: "Show",
  stop: "Stop",
  forceStop: "Force stop",
  openLog: "Open log",
  message: "",
  send: "Send",
  sendDone: "Send & Done",
  cancelMessage: "Cancel"
};
var RUN_DONE_LABEL = "Done without running";
var TONES = {
  run: "primary",
  open: "primary",
  confirm: "primary",
  show: "primary",
  done: "secondary",
  skip: "secondary",
  cancel: "neutral",
  copy: "neutral",
  openLog: "neutral",
  stop: "caution",
  forceStop: "caution",
  message: "thread",
  send: "neutral",
  sendDone: "plain",
  cancelMessage: "plain"
};
var ESCAPES = new RegExp("\\x1b\\[[0-?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)?|\\x1b[@-_]", "g");
var CONTROLS = new RegExp("[\\x00-\\x08\\x0b-\\x1f\\x7f]", "g");
var TAB_STOP = 8;
function cleanLine(line) {
  const text = line.replace(ESCAPES, "").replace(/\r+$/, "");
  const [first = "", ...rest] = text.slice(text.lastIndexOf("\r") + 1).replace(CONTROLS, "").split("\t");
  let out = first;
  for (const piece of rest)
    out += " ".repeat(TAB_STOP - cellWidth(out) % TAB_STOP) + piece;
  return out;
}
function markFor(todo) {
  if (todo.status === "failed")
    return { mark: "✗", tone: "error" };
  if (todo.status === "skipped")
    return { mark: "–", tone: "inactive" };
  return { mark: "✓", tone: "success" };
}
function buttonsOf(todo, messages, isComposing = false) {
  const ids = buttonsFor(todo);
  const main = ids.find((id) => id === "stop" || id === "forceStop") ?? ids[0];
  const label = (id) => id !== "done" ? LABELS[id] : todo.kind === "run" ? RUN_DONE_LABEL : todo.doneLabel ?? LABELS.done;
  const own = ids.map((id) => ({ id, label: label(id), tone: id === main || id === "done" ? TONES[id] : "quiet", todoId: todo.id }));
  return messages && todo.status === "open" ? [...own, { id: "message", label: `${LABELS.message} ${isComposing ? ICON.collapse : ICON.next}`, tone: TONES.message, todoId: todo.id }] : own;
}
function paneModel(input) {
  const { expanded, spin, width } = input;
  const list = input.list.filter(isShown);
  const messages = input.messages === true;
  const inner = width + 2;
  const actionable = list.filter(isActionable);
  const finished = list.filter((t) => !isActionable(t));
  const rows = [];
  const spans = [];
  const blank = () => rows.push({ kind: "blank" });
  const lines = (text, w, tone, indent) => {
    for (const line of wrapWords(text, w))
      rows.push({ kind: "text", text: line, tone, indent });
  };
  if (actionable.length === 0) {
    rows.push({ kind: "text", text: "Nothing for you right now.", tone: "dim", indent: false });
    if (finished.length > 0)
      blank();
  }
  for (const todo of actionable) {
    const first = rows.length;
    const script = todo.script ? hardWrap(`$ ${todo.script}`.split(`
`).map(cleanLine).join(`
`), width) : [];
    const isConfirming = todo.status === "confirming";
    const isOpen = expanded.includes(todo.id) || isConfirming;
    const shown = isOpen ? script : script.slice(0, SCRIPT_ROWS);
    const hidden = script.length - SCRIPT_ROWS;
    const tail = (todo.liveTail ?? []).slice(todo.runner === "local" ? -LIVE_LINES_LOCAL : -LIVE_LINES_HERDR).map(cleanLine);
    const isRunning = todo.status === "running";
    wrapWords(todo.isSenderGone ? `${todo.title} (worker gone)` : todo.title, inner - 2).forEach((line, n) => rows.push(n === 0 ? { kind: "text", text: `${isRunning ? `${spin} ` : "☐ "}${line}`, tone: "title", indent: false, ...isRunning && { spin: true } } : { kind: "text", text: line, tone: "title", indent: true }));
    if (todo.detail)
      lines(todo.detail, width, "dim", true);
    if (!isRunning && todo.note)
      lines(todo.note, width, "warning", true);
    for (const row of shown)
      rows.push({ kind: "text", text: row, tone: "script", indent: true });
    if (hidden > 0 && !isConfirming) {
      const more = { id: "more", label: isOpen ? "Show less" : "Show all", tone: "quiet", todoId: todo.id };
      rows.push({ kind: "buttons", buttons: [more], ...!isOpen && { lead: { text: `… +${hidden} more`, tone: "dim" } } });
    }
    if (todo.kind === "run" && todo.cwd)
      for (const row of hardWrap(`in ${todo.cwd}`, width))
        rows.push({ kind: "text", text: row, tone: "dim", indent: true });
    if (todo.url)
      lines(todo.url, width, "link", true);
    if (todo.paths?.length)
      lines(todo.paths.map(fileName).join(", "), width, "link", true);
    if (isRunning) {
      blank();
      for (const line of tail)
        rows.push({ kind: "text", text: line, tone: "dim", indent: true });
      if (tail.length > 0)
        blank();
      const lead = {
        text: `${spin} ${todo.isStopping ? "Stopping…" : "Running"}`,
        tone: todo.isStopping ? "error" : "warning",
        spin: true,
        pad: true
      };
      rows.push({ kind: "buttons", lead, buttons: buttonsOf(todo, messages) });
    } else {
      blank();
      rows.push({ kind: "buttons", buttons: buttonsOf(todo, messages, input.composing === todo.id) });
      if (isConfirming)
        lines("Are you sure you want to run this script?", width, "plain", true);
    }
    spans.push({ first, last: rows.length - 1 });
    blank();
  }
  if (finished.length > 0) {
    for (const todo of finished.slice(-FINISHED_SHOWN)) {
      const { mark, tone } = markFor(todo);
      spans.push({ first: rows.length, last: rows.length });
      rows.push({
        kind: "finished",
        mark,
        tone,
        title: todo.title,
        ...todo.exitCode !== undefined && todo.exitCode !== 0 && { exit: todo.exitCode }
      });
    }
    blank();
    rows.push({ kind: "buttons", flush: true, buttons: [{ id: "clear", label: "Clear finished", tone: "quiet" }] });
  }
  return { rows, spans, hasFinished: finished.length > 0 };
}
function messageOf(button) {
  if (button.id === "clear")
    return { type: "clear" };
  if (button.id === "more")
    return { type: "toggle", id: button.todoId ?? "" };
  return { type: "press", id: button.todoId ?? "", button: button.id };
}
function endRows(model) {
  const end = { kind: "text", text: "You've reached the end of the list.", tone: "dim", indent: false };
  return model.hasFinished ? [{ kind: "blank" }, end] : [end];
}
var isShown = (t) => !t.forwardedTo;
function bandModel(list) {
  const waiting = list.filter((t) => isShown(t) && (t.status === "open" || t.status === "confirming")).length;
  if (waiting === 0)
    return;
  return { waiting, title: `${waiting} ${waiting === 1 ? "to-do" : "to-dos"}` };
}

// mods/human-todos/src/pane/act.ts
async function pressTodo($, todoId, button, surface) {
  const todo = (await peekTodos($)).find((t) => t.id === todoId);
  if (!todo)
    return;
  try {
    await press($, todo, button, surface);
  } catch {
    $.ui.toast(`Could not ${LABELS[button].toLowerCase()} #${todo.id}`);
  }
}
var sending = new Set;
async function sendMessage($, todoId, text, done) {
  const key = `${await $.session.id()}:${todoId}`;
  if (sending.has(key))
    return $.ui.toast(`#${todoId} is already on its way to the agent; it goes in when the current turn ends`);
  sending.add(key);
  try {
    const todo = (await peekTodos($)).find((t) => t.id === todoId);
    if (!todo || todo.status !== "open" || text.trim() === "")
      return await closeComposing($);
    if (await report($, todo, { kind: "message", text: text.trim(), done }))
      await closeComposing($);
  } finally {
    sending.delete(key);
  }
}
async function clearFinished($) {
  const gone = await removeTodos($, (t) => !isActionable(t) && !t.pendingReplies?.length);
  await clampScroll($);
  cleanup($, gone).catch(() => $.ui.toast("Could not tidy up after the cleared items"));
}
async function act($, message, surface) {
  try {
    if (message.type === "press" && message.button === "message")
      return await toggleComposing($, message.id);
    if (message.type === "press" && message.button === "cancelMessage")
      return await closeComposing($);
    if (message.type === "send")
      return await sendMessage($, message.id, message.text, message.done);
    if (message.type === "press") {
      await closeComposing($);
      return await pressTodo($, message.id, message.button, surface);
    }
    if (message.type === "toggle")
      return await toggleExpanded($, message.id);
    if (message.type === "clear")
      return await clearFinished($);
  } catch {
    $.ui.toast(`Could not update ${TITLE}`);
  }
}

// mods/human-todos/src/pane/kit-layout.ts
var GUTTER = 2;
var INDENT = 2;
var BAR = 3;
var BAR_ROWS = 2;
var modelWidth = (width) => Math.max(1, width - GUTTER - BAR - INDENT);
var STYLE = {
  title: { bold: true },
  dim: DIM,
  warning: WARN,
  script: ACCENT,
  link: ACCENT,
  success: DONE,
  error: { color: "red" },
  inactive: GRAY,
  plain: {}
};
var roomOf = (width) => Math.max(1, width - GUTTER - BAR);
function buttonLines(row, room) {
  const lead = row.lead ? [sp(row.lead.pad ? `${row.lead.text} ` : row.lead.text, STYLE[row.lead.tone])] : [];
  return wrappedButtons(lead, row.buttons.map((b) => ({ label: b.label, tone: b.tone, action: messageOf(b) })), room, INDENT);
}
function rowLines(row, room) {
  switch (row.kind) {
    case "blank":
      return [[]];
    case "text": {
      const indent = row.indent ? INDENT : 0;
      const cells = Math.max(1, room - indent);
      const pieces = cellWidth(row.text) > cells ? wrap(row.text, cells) : [row.text];
      return pieces.map((piece) => [sp(" ".repeat(indent)), sp(piece, STYLE[row.tone])]);
    }
    case "finished": {
      const mark = `${row.mark} `;
      const exit = row.exit === undefined ? "" : ` (exit ${row.exit})`;
      const title = ellipsize(row.title, room - cellWidth(mark) - cellWidth(exit));
      return [[sp(mark, STYLE[row.tone]), sp(title, DIM), ...exit ? [sp(exit, DIM)] : []]];
    }
    case "buttons":
      return buttonLines(row, room);
  }
}
function kitLayout(model, width, bodyRows) {
  const room = roomOf(width);
  const windowRows = Math.max(1, bodyRows - BAR_ROWS);
  const rows = [];
  const lines = [];
  const add = (row) => {
    const laid = rowLines(row, room);
    rows.push({ row, first: lines.length, count: laid.length });
    lines.push(...laid);
  };
  model.rows.forEach(add);
  const spans = model.spans.map((s) => ({ first: rows[s.first]?.first ?? 0, last: (rows[s.last + 1]?.first ?? lines.length) - 1 }));
  if (lines.length > windowRows)
    endRows(model).forEach(add);
  return { lines, spans, windowRows, rows };
}
function maxOffset(layout) {
  return maxScroll(layout.lines.length, layout.windowRows);
}
function stopMessage(stop, col) {
  const id = stop.ids[col];
  return id === undefined ? undefined : messageOf({ id, todoId: stop.isItem ? stop.key : undefined });
}
function keyStops(model, layout) {
  const stops = new Map;
  model.rows.forEach((row, r) => {
    if (row.kind !== "buttons")
      return;
    const laid = layout.rows[r];
    for (const button of row.buttons) {
      const offsetInRow = lineOfAction(layout.lines.slice(laid.first, laid.first + laid.count), messageOf(button));
      const line = laid.first + Math.max(0, offsetInRow);
      const key = button.todoId ?? button.id;
      const stop = stops.get(key);
      if (stop) {
        stop.ids.push(button.id);
        stop.tones.push(button.tone);
        stop.lines.push(line);
      } else
        stops.set(key, { key, ids: [button.id], tones: [button.tone], lines: [line], main: 0, first: line, last: line, isItem: button.todoId !== undefined });
    }
  });
  let item = 0;
  return [...stops.values()].map(({ tones, ...stop }) => {
    const span = stop.isItem ? layout.spans[item++] : undefined;
    return { ...stop, main: Math.max(0, tones.findIndex((t) => t !== "quiet")), first: span?.first ?? stop.first, last: span?.last ?? stop.last };
  });
}
function kitView(model, width, bodyRows, offset) {
  const layout = kitLayout(model, width, bodyRows);
  const top = Math.min(Math.max(0, offset), maxOffset(layout));
  const touched = layout.rows.filter((r) => r.first + r.count > top && r.first < top + layout.windowRows);
  return {
    rows: touched.map((r) => r.row),
    skip: top - (touched[0]?.first ?? top),
    top,
    total: layout.lines.length,
    windowRows: layout.windowRows,
    stops: keyStops(model, layout)
  };
}
function viewLines(view, width, focus = {}) {
  const room = roomOf(width);
  const shown = view.rows.flatMap((row) => rowLines(row, room)).slice(view.skip, view.skip + view.windowRows);
  const bar = scrollBar(view.windowRows, view.total, view.top);
  return windowLines({ shown, top: view.top, width, gutter: GUTTER, bar, barCells: BAR, focus });
}

// mods/human-todos/src/pane/compose-head.tsx
function composeHeadRows(title, width) {
  const lead = `  ${LABELS.message}  `;
  const name = ellipsize(title, Math.max(1, width - cellWidth(lead) - 1));
  const used = cellWidth(lead) + cellWidth(name);
  const band = [sp(lead, FILL.thread), sp(name, { ...FILL.thread, bold: true }), sp(" ".repeat(Math.max(0, width - used)), { bg: FILL.thread.bg })];
  return [band, [sp(" ".repeat(width), { bg: CURSOR_ROW })]];
}
var compose_head_default = kitClient((props) => /* @__PURE__ */ h(Panel, {
  width: props.width
}, /* @__PURE__ */ h(Lines, {
  lines: composeHeadRows(props.title, props.width)
})));

// mods/human-todos/src/pane/plain-view.tsx
var HEADER_ROWS = 3;
var PRIMARY = new Set(["run", "open", "confirm", "show"]);
var TEXT_PROPS = {
  title: { bold: true },
  dim: { dimColor: true },
  warning: { color: "warning" },
  script: { color: "cyan" },
  link: { color: "cyan" },
  success: { color: "success" },
  error: { color: "error" },
  inactive: { color: "inactive" },
  plain: {}
};
function paneColumns(e) {
  return e.props.bodyColumns ?? 60;
}
async function closePane($, paneId) {
  await $.ui.close({ id: paneId });
  $.ui.invalidate("ui.render");
}
function drawPlainPane($, e, model, scroll, paneId) {
  const { Box, Text, Button } = $.ui.resolve(e);
  const rows = [];
  const blank = (key) => rows.push(/* @__PURE__ */ h(Text, {
    key
  }, " "));
  const button = (b) => {
    const key = b.id === "clear" ? "clear" : b.id === "more" ? `more-${b.todoId}` : `${b.id}-${b.todoId}`;
    return /* @__PURE__ */ h(Button, {
      key,
      plain: b.id === "more" ? true : undefined,
      variant: PRIMARY.has(b.id) ? "primary" : undefined,
      label: b.label,
      onPress: (p) => void act($, messageOf(b), p.surface)
    });
  };
  const draw = (row, key) => {
    switch (row.kind) {
      case "blank":
        return blank(key);
      case "text": {
        const text = /* @__PURE__ */ h(Text, {
          key: `${key}-text`,
          wrap: "truncate-end",
          ...TEXT_PROPS[row.tone]
        }, row.text);
        return rows.push(row.indent ? /* @__PURE__ */ h(Box, {
          key,
          marginLeft: 2
        }, text) : text);
      }
      case "finished":
        return rows.push(/* @__PURE__ */ h(Box, {
          key,
          flexDirection: "row"
        }, /* @__PURE__ */ h(Text, {
          ...TEXT_PROPS[row.tone]
        }, `${row.mark} `), /* @__PURE__ */ h(Text, {
          dimColor: true,
          wrap: "truncate-end"
        }, row.title), row.exit !== undefined && /* @__PURE__ */ h(Text, {
          dimColor: true
        }, ` (exit ${row.exit})`)));
      case "buttons": {
        return rows.push(/* @__PURE__ */ h(Box, {
          key,
          flexDirection: "row",
          gap: row.flush ? undefined : 1,
          marginLeft: row.flush ? undefined : 2
        }, row.lead && /* @__PURE__ */ h(Text, {
          ...TEXT_PROPS[row.lead.tone]
        }, row.lead.pad ? `${row.lead.text} ` : row.lead.text), row.buttons.map(button)));
      }
    }
  };
  blank("pad-top");
  rows.push(/* @__PURE__ */ h(Box, {
    key: "header",
    flexDirection: "row",
    justifyContent: "space-between"
  }, /* @__PURE__ */ h(Text, {
    bold: true
  }, TITLE), /* @__PURE__ */ h(Button, {
    key: "close",
    role: "dismiss",
    label: "Close",
    onPress: () => closePane($, paneId)
  })));
  blank("pad-header");
  model.rows.forEach((row, i) => draw(row, `row-${i}`));
  const overflows = HEADER_ROWS + model.rows.length + 1 > scroll.bodyRows;
  if (overflows)
    endRows(model).forEach((row, i) => draw(row, `end-${i}`));
  blank("pad-bottom");
  return /* @__PURE__ */ h(Box, {
    flexDirection: "column",
    paddingX: 2
  }, rows);
}

// mods/human-todos/src/pane.tsx
var PANE = "human-todos";
var SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
var TODO_PANE = { id: PANE, label: "Human Todos waiting" };
var keysAtom = atom2({ plugin: "human-todos", key: "keysInPane" }, false);
var scrollAtom = atom2({ plugin: "human-todos", key: "scrollOffset" }, 0);
var kitSizes = new Map;
async function openPane($) {
  await $.ui.open({ id: PANE, title: TITLE });
  $.ui.invalidate("ui.render");
}
function modelOf(pane, width, messages = true) {
  return paneModel({ list: pane.list, expanded: pane.openIds, spin: SPIN[pane.spin % SPIN.length] ?? "", width, messages, composing: pane.composing });
}
async function waitingBand($) {
  const band = bandModel(await peekTodos($));
  return band && { formId: PANE, title: band.title };
}
async function setKeysInPane($, value) {
  if (await read2($, keysAtom) !== value)
    await update2($, keysAtom, () => value);
}
async function scrollKit($, to) {
  if (kitSizes.size === 0)
    return;
  const pane = await readPane($);
  const most = Math.max(...[...kitSizes.values()].map(({ columns, bodyRows }) => maxOffset(kitLayout(modelOf(pane, modelWidth(columns)), columns, bodyRows))));
  const from = Math.min(await read2($, scrollAtom), most);
  const next = Math.min(Math.max(0, to(from)), most);
  if (next !== await read2($, scrollAtom))
    await update2($, scrollAtom, () => next);
}
async function clampScroll($) {
  await scrollKit($, (from) => from);
}
function registerPane(on) {
  registerPaneRedraw(on);
  on("command.run", { command: "todos" }, async ($) => {
    await openPane($);
    return { text: `${TITLE} pane opened.` };
  });
  on("prompt.edit", async ($, e, next) => {
    await setKeysInPane($, false);
    return next(e);
  });
  on("prompt.submit", async ($, e, next) => {
    await setKeysInPane($, false);
    return submitWithNotices($, e, next);
  });
  on("ui.focus", async ($, e, next) => {
    await setKeysInPane($, false);
    return next(e);
  });
  on("ui.message", async ($, e, next) => {
    if (isEngaged(e))
      await setKeysInPane($, true);
    await paneMessage($, e, TODO_PANE, await waitingBand($));
    const reveal = e.data;
    if (e.requestId === PANE && reveal.type === "scrollTo" && typeof reveal.offset === "number") {
      const offset = reveal.offset;
      await scrollKit($, () => offset);
    }
    const message = e.data;
    if (e.requestId === PANE && message)
      act($, message, e.surface);
    return next(e);
  });
  on("ui.scroll", { component: "Pane", requestId: "human-todos" }, async ($, e, next) => {
    if (e.contentRows > e.bodyRows || kitSizes.size === 0)
      return next(e);
    await scrollKit($, (from) => from + e.by);
    return {};
  });
  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props.hasSurvey)
      return next(e);
    if (await isPlaced($, TODO_PANE))
      return next(e);
    const band = bandModel(await peekTodos($));
    if (!band)
      return next(e);
    if (e.surface === "terminal" || e.surface === "desktop")
      return bandAbovePrompt($, e, await next(e), { formId: PANE, title: band.title }, TODO_PANE, { engineShow: true });
    const { waiting } = band;
    const { Box, Text, Button } = $.ui.resolve(e);
    return /* @__PURE__ */ h(Box, {
      flexDirection: "row",
      gap: 2
    }, /* @__PURE__ */ h(Text, {
      color: "warning"
    }, `○ ${waiting} ${waiting === 1 ? TITLE.replace(/s$/, "") : TITLE}`), /* @__PURE__ */ h(Button, {
      key: "open-pane",
      label: "Open",
      onPress: () => openPane($)
    }));
  });
  on("ui.render", { component: "UserMessage", props: { origin: { kind: "plugin" } } }, async ($, e, next) => {
    const origin = e.props.origin;
    if (e.props.isExpanded || origin.name !== PLUGIN)
      return next(e);
    const { Box, Text } = $.ui.resolve(e);
    const [first, ...rest] = e.props.text.split(`
`);
    const extra = rest.filter((line) => line.trim() !== "" && !line.startsWith("```")).length;
    const summary = (first ?? "").replace(`[${TITLE}] `, "");
    return /* @__PURE__ */ h(Box, {
      flexDirection: "row"
    }, /* @__PURE__ */ h(Text, {
      color: "suggestion"
    }, `${TITLE} `), /* @__PURE__ */ h(Text, {
      dimColor: true,
      wrap: "truncate-end"
    }, summary, extra > 0 ? `  (+${extra} ${extra === 1 ? "line" : "lines"}, ctrl+o)` : ""));
  });
  on("ui.render", { component: "Pane", requestId: "human-todos" }, async ($, e) => {
    const pane = await readPane($);
    if (e.surface !== "terminal" && e.surface !== "desktop") {
      const inner = Math.max(22, paneColumns(e) - 4);
      return drawPlainPane($, e, modelOf(pane, inner - 2, false), e.props.scroll ?? { offset: 0, bodyRows: Number.POSITIVE_INFINITY }, PANE);
    }
    const { Box, Button, Client, Input } = $.ui.resolve(e);
    const width = paneColumns(e);
    const paneBody = paneRows(e);
    const todo = pane.composing === null ? undefined : pane.list.find((t) => t.id === pane.composing);
    const draft = todo ? drafts.get(todo.id) ?? "" : "";
    const headRows = todo ? composeHeadRows(todo.title, width).length : 0;
    const fieldRoom = Math.max(1, paneBody - MIN_LIST_ROWS - DOCK_FIXED_ROWS - headRows);
    const fieldRows = Math.min(fieldRoom, draftFieldRows(draft, width));
    const dockRows = todo ? DOCK_FIXED_ROWS + headRows + fieldRows : 0;
    const bodyRows = Math.max(MIN_LIST_ROWS, paneBody - dockRows);
    kitSizes.set(e.surface, { columns: width, bodyRows });
    const props = {
      view: kitView(modelOf(pane, modelWidth(width)), width, bodyRows, await read2($, scrollAtom)),
      focused: e.props.isFocused || await read2($, keysAtom),
      width
    };
    const list = /* @__PURE__ */ h(Client, {
      key: "human-todos-pane",
      module: "./pane/kit-view.js",
      height: bodyRows,
      props
    });
    if (!todo)
      return list;
    const id = todo.id;
    return /* @__PURE__ */ h(Box, {
      flexDirection: "column"
    }, list, /* @__PURE__ */ h(Box, {
      marginTop: 1
    }, /* @__PURE__ */ h(Client, {
      key: `message-head-${id}`,
      module: "./pane/compose-head.js",
      height: headRows,
      props: { width, title: todo.title }
    })), /* @__PURE__ */ h(Box, {
      flexDirection: "column",
      backgroundColor: CURSOR_ROW,
      paddingBottom: 1
    }, /* @__PURE__ */ h(Input, {
      key: `message-${id}`,
      rows: fieldRows,
      autoFocus: true,
      placeholder: "Message the agent",
      submitLabel: "send",
      onInput: (value) => {
        drafts.set(id, value);
        if (Math.min(fieldRoom, draftFieldRows(value, width)) !== fieldRows)
          $.ui.invalidate("ui.render");
      },
      onSubmit: (value) => {
        drafts.set(id, value);
        sendDraft($, id, false, e.surface);
      }
    })), /* @__PURE__ */ h(Box, {
      flexDirection: "row",
      justifyContent: "flex-end",
      gap: 2,
      backgroundColor: CURSOR_ROW,
      paddingBottom: 1
    }, /* @__PURE__ */ h(Button, {
      key: `message-cancel-${id}`,
      label: LABELS.cancelMessage,
      onPress: () => void act($, { type: "press", id, button: "cancelMessage" }, e.surface)
    }), /* @__PURE__ */ h(Button, {
      key: `message-done-${id}`,
      label: LABELS.sendDone,
      onPress: () => sendDraft($, id, true, e.surface)
    }), /* @__PURE__ */ h(Button, {
      key: `message-send-${id}`,
      label: LABELS.send,
      onPress: () => sendDraft($, id, false, e.surface)
    })));
  });
}
var MAX_FIELD_ROWS = 8;
var MIN_LIST_ROWS = 3;
var DOCK_FIXED_ROWS = 4;
var ONE_ROW_HINT = "⏎ send  ";
var MULTI_ROW_HINT = "⏎ send · \\⏎ new line  ";
function draftFieldRows(text, width) {
  const rowsBeside = (hint) => {
    const textWidth = Math.max(4, width - cellWidth(hint));
    return text.split(`
`).reduce((n, line) => n + wrapKeeping(line, textWidth).length, 0);
  };
  if (rowsBeside(ONE_ROW_HINT) <= 1)
    return 1;
  return Math.min(MAX_FIELD_ROWS, Math.max(2, rowsBeside(MULTI_ROW_HINT)));
}
function sendDraft($, id, done, surface) {
  const text = drafts.get(id) ?? "";
  if (text.trim() === "")
    return;
  act($, { type: "send", id, text, done }, surface);
}
// mods/human-todos/src/intake.ts
var timers = [];
var isPolling = false;
async function startForwarding($) {
  if (timers.length > 0)
    return;
  timers = [
    $.clock.every(POLL_MS2, () => {
      pollInbox($);
    }),
    $.clock.every(BEAT_MS, () => {
      beatHere($);
    })
  ];
  await beatHere($);
  await pollInbox($);
}
async function beatHere($) {
  const session = await $.session.id();
  if (!isLeaving(session))
    await beat($, session).catch(() => {});
}
var isSame = (t, session, itemId) => t.from?.session === session && t.from.itemId === itemId;
var delivering = new Set;
var taken = new Set;
var told = new Set;
var toldFor = (name) => ({ isTold: told.has(name), mark: () => void told.add(name) });
var busyStubs = new Set;
function inBackground($, session, name, stubId, deliver) {
  const stub = `${session}:${stubId}`;
  if (delivering.has(name) || busyStubs.has(stub))
    return;
  delivering.add(name);
  busyStubs.add(stub);
  deliver().then(async (isTaken) => {
    if (!isTaken)
      return;
    taken.add(name);
    await consume($, session, name);
  }).catch(() => {}).finally(() => {
    delivering.delete(name);
    busyStubs.delete(stub);
  });
}
async function handle($, session, name, message) {
  if (taken.has(name))
    return true;
  switch (message.kind) {
    case "reply": {
      const stub = (await listTodos($)).find((t) => t.id === message.itemId && t.forwardedTo);
      if (!stub || stub.status === "done" || stub.status === "skipped" || stub.status === "failed")
        return savedOrSave($);
      if (message.id && stub.seenReplies?.includes(message.id))
        return savedOrSave($);
      inBackground($, session, name, stub.id, () => deliver($, stub, message.outcome, message.log, toldFor(name), message.id));
      return false;
    }
    case "returned": {
      const stub = (await listTodos($)).find((t) => t.id === message.itemId && t.forwardedTo);
      if (!stub)
        return savedOrSave($);
      const text = `#${stub.id} ${JSON.stringify(stub.title)}: the session that started you ended, so this step is back in your own ${TITLE} pane.`;
      inBackground($, session, name, stub.id, async () => {
        const told = toldFor(name);
        if (!told.isTold) {
          if (!await tell($, text))
            return false;
          told.mark();
        }
        if (!await patchSame($, session, stub, { forwardedTo: undefined }))
          return false;
        await openPane($);
        return true;
      });
      return false;
    }
    case "add": {
      const { from, itemId, label, input } = message;
      if ((await listTodos($)).some((t) => isSame(t, from, itemId)))
        return savedOrSave($);
      const missing = checkKind(input);
      if (missing) {
        $.ui.log(`dropped #${itemId} from ${from}: ${missing}`, { to: "debug" });
        return true;
      }
      await addTodo($, { ...input, title: `[${label}] ${input.title}` }, { from: { session: from, itemId, label } });
      await openPane($);
      return isListSaved($);
    }
    case "withdraw": {
      const match = (await listTodos($)).filter((t) => isSame(t, message.from, message.itemId));
      if (match.length === 0)
        return savedOrSave($);
      try {
        await cleanup($, match);
      } catch {
        $.ui.log(`could not stop #${match[0]?.id} for its withdraw; trying again next tick`, { to: "debug" });
        return false;
      }
      await removeTodos($, (t) => isSame(t, message.from, message.itemId));
      await clampScroll($);
      return isListSaved($);
    }
    default:
      return false;
  }
}
async function markSenders($) {
  const forwarded = (await listTodos($)).filter((t) => t.from);
  const alive = new Map;
  for (const t of forwarded) {
    const session = t.from?.session ?? "";
    if (!alive.has(session))
      alive.set(session, await isAlive($, session));
    const isGone = !alive.get(session);
    if ((t.isSenderGone ?? false) !== isGone)
      await patchTodo($, t.id, { isSenderGone: isGone });
  }
}
var GONE_MS = 60000;
var goneSince = new Map;
function noteAlive(session) {
  goneSince.delete(session);
}
async function reclaimStubs($, session) {
  const stubs = (await listTodos($)).filter((t) => t.forwardedTo && (t.status === "open" || t.status === "confirming"));
  const now = await $.clock.now();
  const checked = new Map;
  for (const t of stubs) {
    const to = t.forwardedTo ?? "";
    if (!checked.has(to))
      checked.set(to, await isAlive($, to));
    if (checked.get(to))
      continue;
    const since = goneSince.get(to) ?? now;
    goneSince.set(to, since);
    const stub = `${session}:${t.id}`;
    if (now - since < GONE_MS || busyStubs.has(stub))
      continue;
    busyStubs.add(stub);
    const text = `#${t.id} ${JSON.stringify(t.title)}: the session that started you has stopped, so this step is back in your own ${TITLE} pane.`;
    send($, to, { kind: "withdraw", from: session, itemId: t.id }).then(async () => {
      if (!await patchSame($, session, t, { forwardedTo: undefined }))
        return;
      await openPane($);
      if (!await tell($, text))
        await addNotice($, `[${TITLE}] ${text}`);
    }).catch(() => {}).finally(() => busyStubs.delete(stub));
  }
  for (const to of goneSince.keys())
    if (checked.get(to) !== false)
      goneSince.delete(to);
}
async function pollInbox($) {
  if (isPolling)
    return;
  isPolling = true;
  try {
    const session = await $.session.id();
    const isHere = async () => !isLeaving(session) && await $.session.id() === session;
    if (!await isHere())
      return;
    for (const { name, message } of await readInbox($, session)) {
      if (!await isHere())
        return;
      const isHandled = await handle($, session, name, message).catch(() => {
        $.ui.log(`could not handle message ${name}; trying again next tick`, { to: "debug" });
        return false;
      });
      if (isHandled)
        await consume($, session, name).catch(() => $.ui.log(`could not remove message ${name}`, { to: "debug" }));
    }
    await markSenders($);
    await retryReplies($, session, await listTodos($));
    await reclaimStubs($, session);
  } catch {} finally {
    isPolling = false;
  }
}

// mods/human-todos/src/contract.ts
var PREFIX = "mcp__human-todos__";
function addDescription(paneTitle) {
  return `Add a step only the user can do to their "${paneTitle}" pane, which stays beside the transcript while replies scroll away. Use it whenever you need the user to act: a command that needs sudo, a TTY, a login or a credential, a step in a browser or another app, or an account or physical action. Add the step as soon as you hit the wall, instead of only writing it in your reply, and keep working on anything else meanwhile. Never use it to get a refused command run: if a permission or policy refused a command, say so in your reply instead. Pick the kind: task (by hand), run (a command the pane runs for them and reports back), terminal (needs their terminal: sudo, password or login prompts), link (a web page), image (screenshots or other images for them to look at, opened in their default image app). You get a message when they finish, stop or run it, or write to you about it from the pane, and a dismissal comes with the next message, so never ask them to type "done".`;
}
function guidance(names) {
  return `# To-dos for the user
When you need the user to do something you cannot do yourself (a command that needs their terminal, sudo, an interactive login or a credential; a step in a browser or another app; a physical or account action), add it with ${names.add} instead of only writing it in your reply. Long replies scroll away; the list stays in a "${TITLE}" pane beside the transcript. Never use it to get a refused command run: if a permission or policy refused a command, say so in your reply instead.
- Every item has a \`kind\`, which decides the buttons the user gets:
  - \`task\`: something they do by hand (an account setting, a physical step, a decision). Done or Dismiss.
  - \`run\`: a shell command that runs without a TTY. Give \`script\`; the pane offers Run and sends you the exit code and output.
  - \`terminal\`: a command that needs their terminal (sudo, a login or password prompt). Give \`script\`; the pane offers Copy.
  - \`link\`: a step on a web page. Give \`url\`; the pane offers Open.
  - \`image\`: images for the user to look at (screenshots, captures). Give \`paths\`, one absolute path per image; the pane offers Open, which opens them all in their default image app. Use it instead of running \`open\` yourself or wrapping \`open\` in a run script.
- Give \`doneLabel\` when finishing the step has a natural name ("I've signed in", "Approved it"); it replaces the Done button's word. It does not apply to \`run\` items, whose Done always reads "Done without running".
- When the user ticks or runs an item, or writes to you about it from the pane (optionally marking it done), you receive a message saying so. When they dismiss one, you hear it with the next message rather than right away. Do not ask them to type "done".
- Use ${names.list} to see what is still open.
- The pane holds only what the user still needs to act on. As soon as the work moves past an open item, withdraw it with ${names.withdraw}, without being asked: newer screenshots or a newer build stand in for the ones it shows, you did the step yourself, the user answered it in chat, or the plan changed so it no longer matters. Never leave a stale item for the user to dismiss.
- When an item is still needed but out of date (new screenshots of the same thing, new wording, a fixed script, a different kind), use ${names.replace}: it withdraws the old item and adds the new one in one call.`;
}
function replaceDescription(paneTitle) {
  return `Replace an item in the user's "${paneTitle}" pane: withdraw the item named by id and add a new one in its place, in one call. Use it instead of withdraw followed by add when a step needs new wording, a fixed script or another kind. Takes the same fields as add. The new item gets a new id. If the new item is not valid, or the old one cannot be withdrawn, nothing changes.`;
}
var INPUT_KEYS = ["kind", "title", "detail", "script", "url", "paths", "cwd", "doneLabel"];
function addInput(event) {
  return Object.fromEntries(INPUT_KEYS.filter((k) => event[k] !== undefined).map((k) => [k, event[k]]));
}
var ITEM_PROPERTIES = {
  kind: {
    type: "string",
    enum: [...KINDS],
    description: "task: done by hand. run: script the pane can Run (needs script). terminal: script that needs a TTY, offered as Copy (needs script). link: a web page step (needs url). image: images to look at, offered as Open (needs paths)."
  },
  title: { type: "string", description: 'Short imperative, e.g. "Sign in to gcloud"' },
  detail: { type: "string", description: "Optional one or two lines of context" },
  script: { type: "string", description: "The shell command, for kind run or terminal (run uses zsh -lc)" },
  url: { type: "string", description: "The http(s) page, for kind link" },
  paths: {
    type: "array",
    items: { type: "string" },
    description: "For kind image: one absolute path per image file (png, jpg, gif, webp, heic, tiff, bmp); Open opens them all in the default image app"
  },
  cwd: { type: "string", description: "For kind run: absolute path of the directory to run in; defaults to the session cwd" },
  doneLabel: {
    type: "string",
    description: `Optional words for the Done button, saying what finishing this step means, e.g. "I've signed in" or "Approved it". Two to four words; plain Done when left out. Ignored for kind run, whose Done always reads "Done without running".`
  }
};
var AFTER = "You will get a message when they act on it; carry on with other work meanwhile.";
async function prepare($, asked) {
  const input = asked.kind === "run" && !asked.cwd?.trim() ? { ...asked, cwd: await $.session.cwd() } : asked;
  const missing = checkKind(input);
  return missing ? { deny: missing } : { input };
}
async function place($, input) {
  const here = `the user's ${TITLE} pane`;
  const setting = await forwardSetting($);
  const target = setting && await isAlive($, setting) ? setting : null;
  if (target) {
    const label = await forwardLabel($);
    noteAlive(target);
    const stub = await addTodo($, input, { forwardedTo: target });
    if (!await isListSaved($)) {
      await patchTodo($, stub.id, { forwardedTo: undefined });
      await openPane($);
      return { id: stub.id, pane: here, why: "" };
    }
    try {
      await send($, target, { kind: "add", from: await $.session.id(), label, itemId: stub.id, input: addInput(input) });
      return { id: stub.id, pane: `the ${TITLE} pane of the session that started you (it shows there as ${JSON.stringify(`[${label}] ${stub.title}`)})`, why: "" };
    } catch {
      await patchTodo($, stub.id, { forwardedTo: undefined });
      await openPane($);
      return { id: stub.id, pane: here, why: " The session that started you could not take it, so it is in this pane." };
    }
  }
  const todo = await addTodo($, input);
  await openPane($);
  return { id: todo.id, pane: here, why: setting ? " The session that started you is not running, so it is in this pane." : "" };
}
async function withdrawItem($, id) {
  let gone = await removeTodos($, (t) => t.id === id && !t.forwardedTo);
  if (gone.length === 0) {
    const stub = (await listTodos($)).find((t) => t.id === id && t.forwardedTo);
    if (!stub?.forwardedTo)
      return "missing";
    try {
      await send($, stub.forwardedTo, { kind: "withdraw", from: await $.session.id(), itemId: stub.id });
    } catch {
      return "unsent";
    }
    gone = await removeTodos($, (t) => t.id === id);
    if (gone.length === 0)
      return "missing";
  }
  await clampScroll($);
  await cleanup($, gone).catch(() => $.ui.toast(`Could not tidy up after #${id}`));
  return "withdrew";
}
var idOf = (e) => String(e.id).replace(/^#/, "");
async function stopForwardedRuns($, list) {
  const runs = list.filter((t) => t.from && t.status === "running");
  try {
    await cleanup($, runs);
    return [...list];
  } catch {
    $.ui.toast("Could not stop the forwarded runs");
    return list.filter((t) => !runs.includes(t));
  }
}
function registerContract(on) {
  let names = { add: `${PREFIX}add`, list: `${PREFIX}list`, withdraw: `${PREFIX}withdraw`, replace: `${PREFIX}replace` };
  on("session.start", async ($, e, next) => {
    const add = await $.tool.register({
      name: "add",
      description: addDescription(TITLE),
      isDeferred: false,
      inputSchema: { type: "object", properties: ITEM_PROPERTIES, required: ["kind", "title"] }
    });
    const list = await $.tool.register({
      name: "list",
      description: `List the items in the user's "${TITLE}" pane with their status.`,
      isDeferred: false
    });
    const withdraw = await $.tool.register({
      name: "withdraw",
      description: `Remove an item from the user's "${TITLE}" pane once the work has moved past it: you did it yourself, the user answered it in chat, newer screenshots or results stand in for it, or it no longer matters. Withdraw it unasked; the pane holds only what the user still needs to act on.`,
      isDeferred: false,
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"]
      }
    });
    const replace = await $.tool.register({
      name: "replace",
      description: replaceDescription(TITLE),
      isDeferred: false,
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: 'The id of the item to replace, e.g. "3"' }, ...ITEM_PROPERTIES },
        required: ["id", "kind", "title"]
      }
    });
    names = { add: add.tool, list: list.tool, withdraw: withdraw.tool, replace: replace.tool };
    await $.command.register({ name: "todos", description: `Open the ${TITLE} pane` });
    await $.command.register({
      name: "todos-runner",
      description: "Choose where Run executes scripts: auto, herdr or local",
      argumentHint: "auto|herdr|local"
    });
    const started = await next(e);
    await restoreList($);
    await pruneLogs($);
    await resumeWatching($);
    await syncSpinner($);
    await startForwarding($);
    return started;
  });
  on("session.end", async ($, e, next) => {
    const ended = await next(e);
    await dropBeat($, e.sessionId).catch(() => {});
    if (e.reason === "clear") {
      const dropped = await listTodos($);
      await retryReplies($, e.sessionId, dropped).catch(() => {});
      await resetList($);
      await clampScroll($);
      await release($).catch(() => $.ui.toast("Could not stop the runs of the cleared items"));
      await handBack($, await stopForwardedRuns($, dropped));
      await cleanup($, dropped).catch(() => $.ui.toast("Could not tidy up after the cleared items"));
    } else if (e.reason === "resume" && e.resume?.id !== e.sessionId) {
      const left = await listTodos($);
      await release($).catch(() => $.ui.toast("Could not stop the runs of the session you left"));
      const handed = await handBack($, await stopForwardedRuns($, left));
      await removeTodos($, (t) => handed.some((h2) => h2.id === t.id));
      await leaveList($);
      await clampScroll($);
    }
    return ended;
  });
  on("prompt.compose", async ($, e, next) => {
    const composed = await next(e);
    return {
      sections: [...composed.sections, { id: "human-todos:guidance", text: guidance(names), scope: "session" }]
    };
  });
  on("tool.check", { tool: "mcp__human-todos__add" }, () => ({ decision: "allow" }));
  on("tool.check", { tool: "mcp__human-todos__list" }, () => ({ decision: "allow" }));
  on("tool.check", { tool: "mcp__human-todos__withdraw" }, () => ({ decision: "allow" }));
  on("tool.check", { tool: "mcp__human-todos__replace" }, () => ({ decision: "allow" }));
  for (const tool of ["mcp__human-todos__add", "mcp__human-todos__replace"]) {
    on("ui.render", { component: "ToolUse", props: { tool } }, (_, e, next) => {
      const { id, kind, title } = e.props.input ?? {};
      if (e.props.isExpanded || typeof kind !== "string" || typeof title !== "string")
        return next(e);
      return next({ ...e, props: { ...e.props, input: { ...id !== undefined && { id }, kind, title } } });
    });
  }
  on("tool.call", { tool: "mcp__human-todos__add" }, async ($, e) => {
    const prepared = await prepare($, e);
    if ("deny" in prepared)
      return prepared;
    const { id, pane, why } = await place($, prepared.input);
    return { result: `Added #${id} to ${pane}.${why} ${AFTER}` };
  });
  on("tool.call", { tool: "mcp__human-todos__list" }, async ($) => {
    return { result: describe(await listTodos($)) };
  });
  on("tool.call", { tool: "mcp__human-todos__withdraw" }, async ($, e) => {
    const id = idOf(e);
    switch (await withdrawItem($, id)) {
      case "missing":
        return { result: `No to-do #${id}.` };
      case "unsent":
        return { result: `Could not withdraw #${id} from the session that started you, so it is still there. Try again.` };
      case "withdrew":
        return { result: `Withdrew #${id}.` };
    }
  });
  on("tool.call", { tool: "mcp__human-todos__replace" }, async ($, e) => {
    const old = idOf(e);
    const prepared = await prepare($, addInput(e));
    if ("deny" in prepared)
      return prepared;
    switch (await withdrawItem($, old)) {
      case "missing":
        return { result: `No to-do #${old}, so nothing was added. Use ${names.add} for a new step.` };
      case "unsent":
        return { result: `Could not withdraw #${old} from the session that started you, so it is still there and nothing was added. Try again.` };
      case "withdrew": {
        const { id, pane, why } = await place($, prepared.input);
        return { result: `Replaced #${old} with #${id} in ${pane}.${why} ${AFTER}` };
      }
    }
  });
}

// mods/human-todos/src/register.tsx
function register(on) {
  registerContract(on);
  registerPane(on);
  registerActions(on);
}
export {
  register
};

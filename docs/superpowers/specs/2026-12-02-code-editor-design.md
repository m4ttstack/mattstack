# Code settings editor (short design)

## Intent

Owners write the board's team functions (ready, ready actions, author turn,
reviewer turn) in the console. Matt wants a top-notch in-browser editing
experience for that one function: type-aware autocomplete, hover docs, and
an error indicator the moment something has invalid syntax or an unknown
type or field.

Builds on `docs/superpowers/specs/2026-12-01-code-settings-design.md` and
its plan, which supply `/code/types`, the console's load, check, preview,
save and delete endpoints, and the board's preview.

## Goals

- Monaco (VS Code's editor) for one function per setting, with the code API
  types loaded silently from the board's `/code/types`.
- Live errors: squiggles, a hover with the message and its quick fix, a
  problems list that jumps to the line, Save off while there are errors.
- Preview tab: the rows whose answer changes, before and after.
- Members see it read only, and can still preview.

## Non-goals

- Go to definition, peek, rename, the minimap and other navigation: it is a
  single function.
- A hand-rolled theme.

## Approaches

- **Monaco** (picked by Matt): the full TypeScript experience out of the
  box; about 5 MB more, loaded only when a code setting opens.
- **The kit's CodeMirror plus TypeScript in a worker**: matches the
  console's look; more assembly for hover and signature help.
- **CodeMirror now, Monaco later**: two builds of one editor.

## Decided with Matt

- Monaco, with the built-in Visual Studio themes: `vs` in light, `vs-dark`
  in dark, following the console's colour scheme.
- No navigation features.
- The layout in the pen.dev mock, `docs/apps/design/console/settings.pen`:
  frames `C1 · Code setting, open: Code tab with an error` (and its dark
  copy), `C2 · Autocomplete from the board's types`,
  `C3 · Preview tab: which rows change`, `C4 · A member sees it read only`.
- Built live with Matt once #1308 (code settings plan 1) has merged.

## My calls

- The code setting opens in place on the approved B4 open row, with tabs
  Code, Preview and Where it's set.
- Monaco and its TypeScript worker are bundled (no CDN)
  and lazy-loaded the way the kit lazy-loads CodeMirror.
- The return type is checked against the setting's declared signature even
  when the author deletes the annotation (the spike only checked it while
  the annotation stayed), for example by checking a hidden line that
  assigns the default export to the declared function type.
- The server's check on save is authoritative; Monaco's bundled TypeScript
  version may differ slightly.

## Spike findings (editor-spike branch, Storybook story `Spikes/Code editor (Monaco)`)

- Autocomplete, hover types, "did you mean" hints, wrong return values and
  unreachable code all work with the real `api.d.ts`.
- Problem text needs a higher-contrast colour in dark mode.
- Vite needs Monaco's editor and TypeScript workers wired through
  `MonacoEnvironment.getWorker` with `?worker` imports.

## Decided while building it with Matt

- The open code row stays flat in the list: no lift, shadow or margin.
- The panel follows the page's own JSON editor: the description under the
  tabs, Reset to default in the toolbar slot, problems inside the editor's
  frame, and a "Saves to team (x), signed by you" / Cancel / Save footer.
  A member sees one muted line with a lock instead of the buttons.
- Monaco keeps VS Code's `vs` / `vs-dark` syntax colours on the kit's
  surfaces, font and lint tokens, with a CodeMirror-style gutter edge.
- Monaco lives in the kit, as `Monaco` in `@mattstack/app-kit/lazy`, and
  the import wall keeps apps on that loader.
- The board shows each team code warning as a banner: a short title, the
  detail under it. Owners-only notes reach owners alone.
- The old `board.ready`, `board.readyActions` and `board.turn` rows say when
  team code replaces them.

## Built

- Hidden signature check: a model the editor never shows assigns the
  default export to the declared function type; its errors are drawn on the
  bad literal (or the export line) in the visible model.
- Components: `CodeSettingRows` (the Board group's rows), `CodeSettingPanel`,
  `CodeEditor` (the code-setting logic over the kit's `Monaco`), `codeList`
  (one shared, refreshable read of `GET /api/settings/code`) and
  `ReplacedNote`.
- `board.code.ready` and `board.code.readyActions` are one function,
  `board.code.ready`, returning `{ ready, actions }` (`ReadyConfig`), so the
  Board group shows three Team code rows.

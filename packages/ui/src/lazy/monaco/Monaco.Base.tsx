import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

import { useLightDark } from '../../hooks';
import classes from './Monaco.module.css';

export type MonacoApi = typeof monaco;
export type MonacoEditor = monaco.editor.IStandaloneCodeEditor;

export interface MonacoBaseProps {
  value: string;
  onChange?: (value: string) => void;
  /** Monaco language id; `typescript` gets the TypeScript worker. */
  language?: string;
  /** The model's URI. Models are kept per path, so a remount reuses one. */
  path?: string;
  readOnly?: boolean;
  /** The editor grows with its content between these heights, in px. */
  minHeight?: number;
  maxHeight?: number;
  /** Runs before the model and editor exist: compiler options, extra libs. */
  beforeMount?: (api: MonacoApi) => void;
  /** Runs once the editor exists; a returned function runs on unmount. */
  onMount?: (editor: MonacoEditor, api: MonacoApi) => void | (() => void);
}

const MONO_FONT =
  '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

let workersSet = false;
function setWorkers() {
  if (workersSet) return;
  workersSet = true;
  (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
    getWorker: (_id: string, label: string) =>
      label === 'typescript' || label === 'javascript'
        ? new tsWorker()
        : new editorWorker(),
  };
}

/** A CSS colour as the hex Monaco's theme API requires. */
function hex(css: string, alpha = 1): string {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return '#000000';
  ctx.fillStyle = css;
  const v = ctx.fillStyle;
  const rgba = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(v);
  const [r, g, b, a] = rgba
    ? [+rgba[1]!, +rgba[2]!, +rgba[3]!, rgba[4] === undefined ? 1 : +rgba[4]]
    : [
        parseInt(v.slice(1, 3), 16),
        parseInt(v.slice(3, 5), 16),
        parseInt(v.slice(5, 7), 16),
        1,
      ];
  const to = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}${to(a * alpha * 255)}`;
}

/**
 * VS Code's own `vs` / `vs-dark` syntax colours on the kit's surfaces: the
 * editor, gutter, active line and lint marks take the page's tokens, read
 * from the live CSS, so the editor reads like the kit's other inputs.
 */
function themeFor(dark: boolean): string {
  const css = getComputedStyle(document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim();
  const body = hex(read('--mantine-color-body'));
  const dimmed = hex(read('--mantine-color-dimmed'));
  const name = dark ? 'kit-dark' : 'kit-light';
  monaco.editor.defineTheme(name, {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': body,
      'editorGutter.background': body,
      'editorLineNumber.foreground': dimmed,
      'editorLineNumber.activeForeground': hex(read('--mantine-color-text')),
      'editor.lineHighlightBackground': hex(
        read('--mantine-primary-color-filled'),
        dark ? 0.1 : 0.06
      ),
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': hex(dimmed, 0.25),
      'editorIndentGuide.activeBackground1': hex(dimmed, 0.5),
      'editorWidget.background': body,
      'editorHoverWidget.background': body,
      'editorSuggestWidget.background': body,
      focusBorder: '#00000000',
      // The kit's CodeMirror draws lint marks on the same role tokens.
      'editorError.foreground': hex(read('--tk-text-bad-vivid')),
      'editorWarning.foreground': hex(read('--tk-text-warn-vivid')),
    },
  });
  return name;
}

/** Monaco, VS Code's editor; loaded only through `Monaco` (React.lazy). */
export default function MonacoBase({
  value,
  onChange,
  language = 'typescript',
  path,
  readOnly = false,
  minHeight = 200,
  maxHeight = 560,
  beforeMount,
  onMount,
}: MonacoBaseProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<MonacoEditor | null>(null);
  const [height, setHeight] = useState(minHeight);
  const dark = useLightDark()(false, true);
  const latest = useRef({ onChange });
  latest.current = { onChange };

  useEffect(() => {
    if (!host.current) return;
    setWorkers();
    beforeMount?.(monaco);
    const uri = path ? monaco.Uri.parse(path) : undefined;
    const model =
      (uri && monaco.editor.getModel(uri)) ||
      monaco.editor.createModel(value, language, uri);
    if (model.getValue() !== value) model.setValue(value);
    const e = monaco.editor.create(host.current, {
      model,
      theme: themeFor(dark),
      readOnly,
      domReadOnly: readOnly,
      automaticLayout: true,
      fontFamily: MONO_FONT,
      fontSize: 13,
      lineHeight: 20,
      lineNumbersMinChars: 4,
      lineDecorationsWidth: 20,
      glyphMargin: false,
      folding: false,
      minimap: { enabled: false },
      overviewRulerLanes: 0,
      overviewRulerBorder: false,
      hideCursorInOverviewRuler: true,
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      tabSize: 2,
      renderLineHighlight: readOnly ? 'none' : 'line',
      padding: { top: 10, bottom: 10 },
      scrollbar: {
        useShadows: false,
        verticalScrollbarSize: 10,
        horizontalScrollbarSize: 10,
        alwaysConsumeMouseWheel: false,
      },
    });
    editor.current = e;
    const fit = () =>
      setHeight(Math.min(maxHeight, Math.max(minHeight, e.getContentHeight())));
    fit();
    const subs = [
      e.onDidContentSizeChange(fit),
      model.onDidChangeContent(() =>
        latest.current.onChange?.(model.getValue())
      ),
    ];
    const cleanup = onMount?.(e, monaco);
    // Monaco measures glyphs once; the kit's mono font may land after that.
    void document.fonts?.ready.then(() => monaco.editor.remeasureFonts());
    return () => {
      cleanup?.();
      subs.forEach(s => s.dispose());
      e.dispose();
      editor.current = null;
    };
    // Built once per path; value, theme and readOnly follow below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    monaco.editor.setTheme(themeFor(dark));
  }, [dark]);

  useEffect(() => {
    editor.current?.updateOptions({
      readOnly,
      domReadOnly: readOnly,
      renderLineHighlight: readOnly ? 'none' : 'line',
    });
  }, [readOnly]);

  useEffect(() => {
    const model = editor.current?.getModel();
    if (model && model.getValue() !== value) model.setValue(value);
  }, [value]);

  return <div ref={host} className={classes.host} style={{ height }} />;
}

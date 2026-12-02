import { useEffect, useRef, useState } from 'react';
import { useLightDark } from '@mattstack/app-kit/hooks';

import type { Signature } from './codeApi';
import { modelsFor, monaco, MONO_FONT, setTypes, themeFor } from './monaco';

export type Problem = {
  line: number;
  column: number;
  message: string;
  error: boolean;
  endColumn?: number;
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export type EditorHandle = { jump: (p: Problem) => void };

/** Where the default export starts, which the signature problem points at. */
function exportLine(model: monaco.editor.ITextModel): {
  line: number;
  column: number;
} | null {
  const found = model.findMatches(
    '^\\s*export\\s+default\\b',
    false,
    true,
    false,
    null,
    false
  )[0];
  return found
    ? {
        line: found.range.startLineNumber,
        column: found.range.startColumn,
      }
    : null;
}

export function CodeEditor({
  settingKey,
  signature,
  types,
  value,
  onChange,
  readOnly,
  onProblems,
  handle,
  minHeight = 200,
  maxHeight = 560,
}: {
  settingKey: string;
  signature: Signature;
  types: string;
  value: string;
  onChange: (ts: string) => void;
  readOnly: boolean;
  onProblems: (problems: Problem[]) => void;
  handle?: React.RefObject<EditorHandle | null>;
  minHeight?: number;
  maxHeight?: number;
}) {
  const [height, setHeight] = useState(minHeight);
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const dark = useLightDark()(false, true);
  const latest = useRef({ onChange, onProblems });
  latest.current = { onChange, onProblems };

  useEffect(() => {
    if (!host.current) return;
    setTypes(types);
    const { model, checkUri } = modelsFor(settingKey, signature, value);
    if (model.getValue() !== value) model.setValue(value);
    const e = monaco.editor.create(host.current, {
      model,
      theme: themeFor(dark),
      readOnly,
      domReadOnly: readOnly,
      automaticLayout: true,
      minimap: { enabled: false },
      fontFamily: MONO_FONT,
      fontSize: 13,
      lineHeight: 20,
      lineNumbersMinChars: 4,
      lineDecorationsWidth: 20,
      glyphMargin: false,
      folding: false,
      overviewRulerBorder: false,
      hideCursorInOverviewRuler: true,
      scrollbar: {
        useShadows: false,
        verticalScrollbarSize: 10,
        horizontalScrollbarSize: 10,
        alwaysConsumeMouseWheel: false,
      },
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      tabSize: 2,
      renderLineHighlight: readOnly ? 'none' : 'line',
      overviewRulerLanes: 0,
      padding: { top: 10, bottom: 10 },
    });
    editor.current = e;
    const fit = () =>
      setHeight(Math.min(maxHeight, Math.max(minHeight, e.getContentHeight())));
    fit();

    let lastSig = '';
    const read = () => {
      const own = monaco.editor
        .getModelMarkers({ resource: model.uri })
        .filter(
          m =>
            m.owner !== 'signature' &&
            m.severity >= monaco.MarkerSeverity.Warning
        )
        .map(m => ({
          line: m.startLineNumber,
          column: m.startColumn,
          message: m.message,
          error: m.severity === monaco.MarkerSeverity.Error,
        }));
      const at = exportLine(model);
      const sig = monaco.editor
        .getModelMarkers({ resource: checkUri })
        .filter(m => m.severity === monaco.MarkerSeverity.Error)
        .flatMap(m => {
          // TypeScript's chain ends with the line that names the bad value.
          const last = m.message.split('\n').at(-1)?.trim() ?? '';
          const message = `Must return ${signature.returns}. ${last}`;
          const literal = /^Type '"([^"]*)"'/.exec(last)?.[1];
          const spots = literal
            ? model
                .findMatches(
                  `(['"\`])${escapeRe(literal)}\\1`,
                  false,
                  true,
                  true,
                  null,
                  false
                )
                .filter(f => !at || f.range.startLineNumber >= at.line)
            : [];
          return spots.length
            ? spots.map(f => ({
                line: f.range.startLineNumber,
                column: f.range.startColumn,
                endColumn: f.range.endColumn,
                message,
                error: true,
              }))
            : [
                {
                  line: at?.line ?? 1,
                  column: at?.column ?? 1,
                  message,
                  error: true,
                },
              ];
        });
      const missing = at
        ? []
        : [
            {
              line: 1,
              column: 1,
              message: 'Team code needs an export default function.',
              error: true,
            },
          ];
      // Squiggles for problems the visible model's own check cannot see. Set
      // only on a change: setting markers fires the listener that calls this.
      const sigKey = JSON.stringify([...missing, ...sig]);
      if (sigKey !== lastSig) {
        lastSig = sigKey;
        monaco.editor.setModelMarkers(
          model,
          'signature',
          [...missing, ...sig].map((p: Problem) => ({
            severity: monaco.MarkerSeverity.Error,
            message: p.message,
            startLineNumber: p.line,
            startColumn: p.column,
            endLineNumber: p.line,
            endColumn: p.endColumn ?? model.getLineMaxColumn(p.line),
          }))
        );
      }
      latest.current.onProblems(
        [...own, ...missing, ...sig].sort(
          (a, b) => a.line - b.line || a.column - b.column
        )
      );
    };
    const subs = [
      monaco.editor.onDidChangeMarkers(uris => {
        if (
          uris.some(
            u =>
              u.toString() === checkUri.toString() ||
              u.toString() === model.uri.toString()
          )
        )
          read();
      }),
      model.onDidChangeContent(() => latest.current.onChange(model.getValue())),
      e.onDidContentSizeChange(fit),
    ];
    read();
    if (handle)
      handle.current = {
        jump: p => {
          e.setPosition({ lineNumber: p.line, column: p.column });
          e.revealLineInCenter(p.line);
          e.focus();
        },
      };
    return () => {
      subs.forEach(s => s.dispose());
      e.dispose();
      if (handle) handle.current = null;
    };
    // The editor is built once per key; value, theme and readOnly follow below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingKey]);

  useEffect(() => {
    monaco.editor.setTheme(themeFor(dark));
  }, [dark]);

  useEffect(() => {
    // Monaco measures glyphs once; JetBrains Mono may land after that.
    void document.fonts?.ready.then(() => monaco.editor.remeasureFonts());
  }, []);

  useEffect(() => {
    editor.current?.updateOptions({ readOnly, domReadOnly: readOnly });
  }, [readOnly]);

  useEffect(() => {
    const model = editor.current?.getModel();
    if (model && model.getValue() !== value) model.setValue(value);
  }, [value]);

  useEffect(() => {
    setTypes(types);
  }, [types]);

  return <div ref={host} style={{ height }} />;
}

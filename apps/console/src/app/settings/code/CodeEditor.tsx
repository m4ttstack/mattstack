import { useEffect, useRef } from 'react';
import {
  Monaco,
  type MonacoApi,
  type MonacoEditor,
} from '@mattstack/app-kit/lazy';

import type { Signature } from './codeApi';
import {
  codePath,
  configureTypeScript,
  recheckSignatureOnEdit,
  setTypes,
  signatureModel,
} from './monaco';

export type Problem = {
  line: number;
  column: number;
  message: string;
  error: boolean;
  endColumn?: number;
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export type EditorHandle = { jump: (p: Problem) => void };

type Model = NonNullable<ReturnType<MonacoEditor['getModel']>>;

/** Where the default export starts, which the signature problem points at. */
function exportLine(model: Model): { line: number; column: number } | null {
  const found = model.findMatches(
    '^\\s*export\\s+default\\b',
    false,
    true,
    false,
    null,
    false
  )[0];
  return found
    ? { line: found.range.startLineNumber, column: found.range.startColumn }
    : null;
}

/** The problems the server's check would report, read from Monaco's markers
    plus the hidden signature model's, with squiggles for the latter. */
function watchProblems(
  api: MonacoApi,
  model: Model,
  checkUri: ReturnType<MonacoApi['Uri']['parse']>,
  signature: Signature,
  onProblems: (problems: Problem[]) => void
) {
  let lastSig = '';
  const read = () => {
    const own = api.editor
      .getModelMarkers({ resource: model.uri })
      .filter(
        m => m.owner !== 'signature' && m.severity >= api.MarkerSeverity.Warning
      )
      .map(m => ({
        line: m.startLineNumber,
        column: m.startColumn,
        message: m.message,
        error: m.severity === api.MarkerSeverity.Error,
      }));
    const at = exportLine(model);
    const sig = api.editor
      .getModelMarkers({ resource: checkUri })
      .filter(m => m.severity === api.MarkerSeverity.Error)
      .flatMap((m): Problem[] => {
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
    const missing: Problem[] = at
      ? []
      : [
          {
            line: 1,
            column: 1,
            message: 'Team code needs an export default function.',
            error: true,
          },
        ];
    // Set only on a change: setting markers fires the listener that calls this.
    const sigKey = JSON.stringify([...missing, ...sig]);
    if (sigKey !== lastSig) {
      lastSig = sigKey;
      api.editor.setModelMarkers(
        model,
        'signature',
        [...missing, ...sig].map(p => ({
          severity: api.MarkerSeverity.Error,
          message: p.message,
          startLineNumber: p.line,
          startColumn: p.column,
          endLineNumber: p.line,
          endColumn: p.endColumn ?? model.getLineMaxColumn(p.line),
        }))
      );
    }
    onProblems(
      [...own, ...missing, ...sig].sort(
        (a, b) => a.line - b.line || a.column - b.column
      )
    );
  };
  const sub = api.editor.onDidChangeMarkers(uris => {
    const watched = [checkUri.toString(), model.uri.toString()];
    if (uris.some(u => watched.includes(u.toString()))) read();
  });
  read();
  return () => sub.dispose();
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
}: {
  settingKey: string;
  signature: Signature;
  types: string;
  value: string;
  onChange: (ts: string) => void;
  readOnly: boolean;
  onProblems: (problems: Problem[]) => void;
  handle?: React.RefObject<EditorHandle | null>;
}) {
  const api = useRef<MonacoApi | null>(null);
  const latest = useRef(onProblems);
  latest.current = onProblems;

  useEffect(() => {
    if (api.current) setTypes(api.current, types);
  }, [types]);

  return (
    <Monaco
      path={codePath(settingKey)}
      language="typescript"
      value={value}
      onChange={onChange}
      readOnly={readOnly}
      beforeMount={m => {
        api.current = m;
        configureTypeScript(m);
        setTypes(m, types);
      }}
      onMount={(e, m) => {
        const model = e.getModel();
        if (!model) return;
        const checkUri = signatureModel(m, settingKey, signature);
        const stopWatch = watchProblems(m, model, checkUri, signature, p =>
          latest.current(p)
        );
        const stopRecheck = recheckSignatureOnEdit(m, model, checkUri);
        const stop = () => {
          stopRecheck();
          stopWatch();
        };
        if (handle)
          handle.current = {
            jump: p => {
              e.setPosition({ lineNumber: p.line, column: p.column });
              e.revealLineInCenter(p.line);
              e.focus();
            },
          };
        return () => {
          stop();
          if (handle) handle.current = null;
        };
      }}
    />
  );
}

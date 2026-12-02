import { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Group,
  Paper,
  SegmentedControl,
  Stack,
  Text,
} from '@mattstack/app-kit/core';
import { useLightDark } from '@mattstack/app-kit/hooks';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

import API_TEXT from './api.d.ts.txt?raw';
import { DEFAULTS, LABELS, PREVIEW, type SpikeKey } from './fixtures';

let configured = false;
function configure() {
  if (configured) return;
  configured = true;
  (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
    getWorker: (_id: string, label: string) =>
      label === 'typescript' || label === 'javascript'
        ? new tsWorker()
        : new editorWorker(),
  };
  const ts = monaco.languages.typescript.typescriptDefaults;
  ts.setCompilerOptions({
    target: monaco.languages.typescript.ScriptTarget.ES2020,
    module: monaco.languages.typescript.ModuleKind.ESNext,
    strict: true,
    noEmit: true,
    allowNonTsExtensions: true,
    lib: ['es2020'],
  });
  ts.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
  });
  ts.addExtraLib(API_TEXT, 'file:///code-api.d.ts');
}

const models = new Map<SpikeKey, monaco.editor.ITextModel>();
function modelFor(key: SpikeKey) {
  let m = models.get(key);
  if (!m) {
    m = monaco.editor.createModel(
      DEFAULTS[key],
      'typescript',
      monaco.Uri.parse(`file:///team/${key}.ts`)
    );
    models.set(key, m);
  }
  return m;
}

type Problem = { line: number; col: number; message: string; error: boolean };

export function CodeEditorSpike() {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [key, setKey] = useState<SpikeKey>('authorTurn');
  const [problems, setProblems] = useState<Problem[]>([]);
  const [previewed, setPreviewed] = useState(false);
  const theme = useLightDark()('vs', 'vs-dark');

  useEffect(() => {
    configure();
    if (!host.current) return;
    const e = monaco.editor.create(host.current, {
      model: modelFor('authorTurn'),
      theme,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      tabSize: 2,
      renderLineHighlight: 'line',
    });
    editor.current = e;
    const read = () => {
      const model = e.getModel();
      if (!model) return;
      setProblems(
        monaco.editor
          .getModelMarkers({ resource: model.uri })
          .filter(m => m.severity >= monaco.MarkerSeverity.Warning)
          .map(m => ({
            line: m.startLineNumber,
            col: m.startColumn,
            message: m.message,
            error: m.severity === monaco.MarkerSeverity.Error,
          }))
      );
    };
    const sub = monaco.editor.onDidChangeMarkers(read);
    const sub2 = e.onDidChangeModel(read);
    return () => {
      sub.dispose();
      sub2.dispose();
      e.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    monaco.editor.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    editor.current?.setModel(modelFor(key));
    setPreviewed(false);
  }, [key]);

  const errors = problems.filter(p => p.error).length;
  const jump = (p: Problem) => {
    const e = editor.current;
    if (!e) return;
    e.setPosition({ lineNumber: p.line, column: p.col });
    e.revealLineInCenter(p.line);
    e.focus();
  };

  return (
    <Stack gap="md" p="md" maw={1200}>
      <Group justify="space-between">
        <Stack gap={2}>
          <Text fw={600}>Team code</Text>
          <Text size="sm" c="dimmed">
            Runs on every teammate's board. Changes are signed by you when you
            save.
          </Text>
        </Stack>
        <Group gap="xs">
          <Button variant="default" onClick={() => modelFor(key).setValue(DEFAULTS[key])}>
            Reset to default
          </Button>
          <Button variant="default" onClick={() => setPreviewed(true)}>
            Preview
          </Button>
          <Button disabled={errors > 0}>Save</Button>
        </Group>
      </Group>

      <SegmentedControl
        value={key}
        onChange={v => setKey(v as SpikeKey)}
        data={(Object.keys(LABELS) as SpikeKey[]).map(k => ({
          value: k,
          label: LABELS[k],
        }))}
      />

      <Group align="flex-start" gap="md" wrap="nowrap">
        <Stack gap="xs" style={{ flex: 3, minWidth: 0 }}>
          <Paper withBorder radius="sm" style={{ overflow: 'hidden' }}>
            <div ref={host} style={{ height: 420 }} />
          </Paper>
          <Paper withBorder radius="sm" p="sm">
            <Group justify="space-between" mb={problems.length ? 'xs' : 0}>
              <Text size="sm" fw={600}>
                Problems
              </Text>
              {errors > 0 ? (
                <Badge color="red" variant="light">
                  {errors} {errors === 1 ? 'error' : 'errors'}
                </Badge>
              ) : (
                <Badge color="green" variant="light">
                  No problems
                </Badge>
              )}
            </Group>
            <Stack gap={4}>
              {problems.map(p => (
                <Text
                  key={`${p.line}:${p.col}:${p.message}`}
                  size="sm"
                  style={{ cursor: 'pointer' }}
                  c={p.error ? 'red' : 'yellow'}
                  onClick={() => jump(p)}
                >
                  Line {p.line}: {p.message}
                </Text>
              ))}
            </Stack>
          </Paper>
        </Stack>

        <Paper withBorder radius="sm" p="sm" style={{ flex: 2, minWidth: 0 }}>
          <Text size="sm" fw={600} mb="xs">
            Preview on the board's open MRs
          </Text>
          {previewed ? (
            <Stack gap="xs">
              <Text size="sm">2 rows become Ready, 1 stops being Ready.</Text>
              {PREVIEW.map(r => (
                <Paper key={r.title} withBorder radius="sm" p="xs">
                  <Text size="sm" fw={500}>
                    {r.title}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {r.author}: {r.before} → {r.after}
                  </Text>
                </Paper>
              ))}
            </Stack>
          ) : (
            <Text size="sm" c="dimmed">
              Run Preview to see which rows your edit changes before you save.
            </Text>
          )}
        </Paper>
      </Group>
    </Stack>
  );
}

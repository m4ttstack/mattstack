import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Group,
  Loader,
  Paper,
  SegmentedControl,
  Stack,
  Text,
  UnstyledButton,
} from '@mattstack/app-kit/core';
import { modals } from '@mattstack/app-kit/modals';
import { notifications } from '@mattstack/app-kit/notifications';

import type {
  CodeLoad,
  CodeSettingApi,
  PreviewAnswer,
  Signature,
} from './codeApi';
import { CodeEditor, type EditorHandle, type Problem } from './CodeEditor';

export type CodeTab = 'code' | 'preview' | 'where';

/** Server reasons come from several writers, some lowercase or unpunctuated. */
const sentence = (s: string) => {
  const t = s.trim();
  const up = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(up) ? up : `${up}.`;
};

const suffix = (key: string) => key.slice(key.lastIndexOf('.') + 1);

/** One cell of a preview row, in the board's own words. */
export function answerText(key: string, v: unknown): string {
  const k = suffix(key);
  if (k === 'ready') return v === null ? 'not ready' : `Ready: ${String(v)}`;
  if (k === 'readyActions') {
    if (!Array.isArray(v) || v.length === 0) return 'no actions';
    return v
      .map(a =>
        typeof a === 'string'
          ? a
          : typeof a === 'object' && a && 'kind' in a
            ? String((a as { kind: unknown }).kind)
            : JSON.stringify(a)
      )
      .join(', ');
  }
  return v === null ? 'not their turn' : String(v);
}

function Problems({
  problems,
  onJump,
}: {
  problems: Problem[];
  onJump: (p: Problem) => void;
}) {
  const errors = problems.filter(p => p.error).length;
  const warnings = problems.length - errors;
  return (
    <Paper withBorder radius="sm" px="sm" py={8}>
      <Group justify="space-between" mb={problems.length ? 6 : 0}>
        <Text size="sm" fw={600}>
          Problems
        </Text>
        {problems.length === 0 ? (
          <Badge color="green" variant="light">
            No problems
          </Badge>
        ) : (
          <Group gap={6}>
            {errors > 0 && (
              <Badge color="red" variant="light">
                {errors} {errors === 1 ? 'error' : 'errors'}
              </Badge>
            )}
            {warnings > 0 && (
              <Badge color="yellow" variant="light">
                {warnings} {warnings === 1 ? 'warning' : 'warnings'}
              </Badge>
            )}
          </Group>
        )}
      </Group>
      <Stack gap={2}>
        {problems.map(p => (
          <UnstyledButton
            key={`${p.line}:${p.column}:${p.message}`}
            onClick={() => onJump(p)}
          >
            <Text
              size="sm"
              c={
                p.error
                  ? 'var(--tk-text-bad-small)'
                  : 'var(--tk-text-warn-small)'
              }
            >
              <Text span inherit ff="monospace">
                Line {p.line}
              </Text>
              {'  '}
              {p.message}
            </Text>
          </UnstyledButton>
        ))}
      </Stack>
    </Paper>
  );
}

function PreviewView({
  settingKey,
  answer,
  running,
  error,
  onRun,
}: {
  settingKey: string;
  answer: PreviewAnswer | null;
  running: boolean;
  error: string | null;
  onRun: () => void;
}) {
  if (running && !answer)
    return (
      <Group gap={8} py="md">
        <Loader size="xs" />
        <Text size="sm" c="dimmed">
          Running your code on the board's open MRs...
        </Text>
      </Group>
    );
  if (error)
    return (
      <Alert color="red" variant="light" title="Preview failed">
        {error}
      </Alert>
    );
  if (!answer) return null;
  if (answer.kind === 'diagnostics')
    return (
      <Text size="sm" c="var(--tk-text-bad-small)">
        Fix the problems on the Code tab to preview.
      </Text>
    );
  if (answer.kind === 'failed')
    return (
      <Alert color="red" variant="light" title="Your code did not run">
        {answer.message}
      </Alert>
    );
  const { changed, unchanged } = answer;
  return (
    <Stack gap={8}>
      <Group justify="space-between">
        <Text size="sm">
          {changed.length === 0
            ? `No rows change. ${unchanged} ${unchanged === 1 ? 'row stays' : 'rows stay'} the same.`
            : `${changed.length} ${changed.length === 1 ? 'row changes' : 'rows change'}, ${unchanged} ${unchanged === 1 ? 'stays' : 'stay'} the same.`}
        </Text>
        <Button size="xs" variant="default" onClick={onRun} loading={running}>
          Run again
        </Button>
      </Group>
      {changed.map(r => (
        <Paper key={r.url || r.title} withBorder radius="sm" px="sm" py={8}>
          {r.url ? (
            <Anchor href={r.url} target="_blank" size="sm" fw={500}>
              {r.title}
            </Anchor>
          ) : (
            <Text size="sm" fw={500}>
              {r.title}
            </Text>
          )}
          <Group gap={6} mt={2}>
            <Text size="xs" c="dimmed" td="line-through">
              {answerText(settingKey, r.before)}
            </Text>
            <Text size="xs" c="dimmed">
              →
            </Text>
            <Text size="xs">{answerText(settingKey, r.after)}</Text>
          </Group>
        </Paper>
      ))}
    </Stack>
  );
}

export function CodeSettingPanel({
  settingKey,
  signature,
  api,
  team,
  tab: tabProp,
  onTab,
}: {
  settingKey: string;
  signature: Signature;
  api: CodeSettingApi;
  team: string | null;
  tab?: CodeTab;
  onTab?: (tab: CodeTab) => void;
}) {
  const [ownTab, setOwnTab] = useState<CodeTab>('code');
  const tab = tabProp ?? ownTab;
  const setTab = (t: CodeTab) => (onTab ? onTab(t) : setOwnTab(t));
  const [loaded, setLoaded] = useState<CodeLoad | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [problems, setProblems] = useState<Problem[]>([]);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<PreviewAnswer | null>(null);
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const editor = useRef<EditorHandle | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    api.load(settingKey).then(
      got => {
        setLoaded(got);
        setDraft(got.ts);
      },
      (err: Error) => setLoadError(err.message)
    );
  }, [api, settingKey]);
  useEffect(load, [load]);

  const runPreview = useCallback(() => {
    setPreviewing(true);
    setPreviewError(null);
    setPreviewFor(draft);
    api.preview(settingKey, draft).then(
      got => {
        setPreview(got);
        setPreviewing(false);
      },
      (err: Error) => {
        setPreviewError(err.message);
        setPreviewing(false);
      }
    );
  }, [api, settingKey, draft]);

  useEffect(() => {
    if (tab === 'preview' && previewFor !== draft && !previewing) runPreview();
  }, [tab, draft, previewFor, previewing, runPreview]);

  if (loadError)
    return (
      <Alert color="red" variant="light" title="Could not load this setting">
        <Stack gap={8} align="flex-start">
          <Text size="sm">{loadError}</Text>
          <Button size="xs" variant="default" onClick={load}>
            Try again
          </Button>
        </Stack>
      </Alert>
    );
  if (!loaded)
    return (
      <Group gap={8} py="md">
        <Loader size="xs" />
        <Text size="sm" c="dimmed">
          Loading the board's types...
        </Text>
      </Group>
    );

  const errors = problems.filter(p => p.error).length;
  const dirty = draft !== loaded.ts;
  const hasTeamCode = loaded.state === 'ok' || loaded.state === 'incomplete';
  const isDefault = draft === loaded.defaultTs;

  const save = () => {
    setSaving(true);
    api.save(settingKey, draft).then(
      got => {
        setSaving(false);
        if (got.kind === 'diagnostics') {
          setProblems(
            got.diagnostics.map(d => ({
              line: d.line,
              column: d.column,
              message: d.message,
              error: true,
            }))
          );
          setTab('code');
          return;
        }
        notifications.success('Saved, signed and pushed to your team.');
        setLoaded({ ...loaded, ts: draft, state: 'ok' });
      },
      (err: Error) => {
        setSaving(false);
        notifications.error({ title: 'Save failed', message: err.message });
      }
    );
  };

  const reset = () =>
    modals.confirm({
      title: 'Go back to the built-in function?',
      message: hasTeamCode
        ? "This removes your team's code for this setting. Every teammate's board goes back to the built-in function."
        : 'This puts the built-in function back in the editor.',
      labels: { confirm: hasTeamCode ? 'Remove team code' : 'Reset' },
      destructive: hasTeamCode,
      onConfirm: () => {
        if (!hasTeamCode) {
          setDraft(loaded.defaultTs);
          return;
        }
        api.reset(settingKey).then(
          () => {
            notifications.success('Team code removed and pushed.');
            setLoaded({ ...loaded, ts: loaded.defaultTs, state: 'missing' });
            setDraft(loaded.defaultTs);
          },
          (err: Error) =>
            notifications.error({ title: 'Reset failed', message: err.message })
        );
      },
    });

  return (
    <Stack gap={10}>
      <Group justify="space-between" wrap="nowrap" gap={12}>
        <SegmentedControl
          size="sm"
          aria-label={`${settingKey} panel`}
          value={tab}
          onChange={v => setTab(v as CodeTab)}
          data={[
            { value: 'code', label: 'Code' },
            { value: 'preview', label: 'Preview' },
            { value: 'where', label: "Where it's set" },
          ]}
        />
        <Group gap={8} wrap="nowrap">
          {dirty && (
            <Badge color="yellow" variant="light">
              Unsaved
            </Badge>
          )}
          {loaded.canEdit && (
            <>
              <Button
                size="xs"
                variant="default"
                onClick={reset}
                disabled={!hasTeamCode && isDefault}
              >
                Reset to default
              </Button>
              <Button
                size="xs"
                onClick={save}
                loading={saving}
                disabled={!dirty || errors > 0}
              >
                Save
              </Button>
            </>
          )}
        </Group>
      </Group>

      {!loaded.canEdit && loaded.readOnlyReason && (
        <Alert color="gray" variant="light" py={8}>
          <Text size="sm">
            {sentence(loaded.readOnlyReason)} You can still preview what an edit
            would change.
          </Text>
        </Alert>
      )}

      <Stack gap={8} display={tab === 'code' ? undefined : 'none'}>
        <Paper withBorder radius="sm" style={{ overflow: 'hidden' }}>
          <CodeEditor
            settingKey={settingKey}
            signature={signature}
            types={loaded.types}
            value={draft}
            onChange={setDraft}
            readOnly={!loaded.canEdit}
            onProblems={setProblems}
            handle={editor}
          />
        </Paper>
        <Problems problems={problems} onJump={p => editor.current?.jump(p)} />
      </Stack>

      {tab === 'preview' && (
        <PreviewView
          settingKey={settingKey}
          answer={preview}
          running={previewing}
          error={previewError}
          onRun={runPreview}
        />
      )}

      {tab === 'where' && (
        <Paper withBorder radius="sm" px="sm" py={10}>
          <Text size="sm">
            {hasTeamCode
              ? `Set by ${team ? `the ${team} team's` : "your team's"} code, signed by an owner. Every teammate's board runs it.`
              : "Not set. Every teammate's board runs the built-in function."}
          </Text>
          {loaded.state === 'incomplete' && (
            <Text size="sm" mt={6} c="var(--tk-text-warn-small)">
              The team's compiled copy is missing or stale, so boards run the
              built-in function until an owner saves again.
            </Text>
          )}
        </Paper>
      )}
    </Stack>
  );
}

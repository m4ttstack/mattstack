import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Anchor,
  Box,
  Button,
  Group,
  Loader,
  SegmentedControl,
  Stack,
  Text,
  UnstyledButton,
} from '@mattstack/app-kit/core';
import { useSchemeColors } from '@mattstack/app-kit/hooks';
import { Icons } from '@mattstack/app-kit/icons';
import { modals } from '@mattstack/app-kit/modals';
import { notifications } from '@mattstack/app-kit/notifications';

import type {
  CodeLoad,
  CodeSettingApi,
  PreviewAnswer,
  Signature,
} from './codeApi';
import { CodeEditor, type EditorHandle, type Problem } from './CodeEditor';
import { refreshCodeList } from './codeList';
import classes from './CodeSettingPanel.module.css';
import { keyName } from './keyName';

export type CodeTab = 'code' | 'preview' | 'where';

/** Server reasons come from several writers, some lowercase or unpunctuated. */
const sentence = (s: string) => {
  const t = s.trim();
  const up = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(up) ? up : `${up}.`;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** An action with its arguments, so an edit that changes only those shows. */
function actionText(a: unknown): string {
  if (typeof a === 'string') return a;
  if (!isRecord(a) || typeof a.kind !== 'string') return JSON.stringify(a);
  const arg = a.names ?? a.usernames ?? a.slug;
  if (arg === undefined) return a.kind;
  return `${a.kind}(${Array.isArray(arg) ? arg.join(', ') : String(arg)})`;
}

/** One cell of a preview row, in the board's own words. */
export function answerText(key: string, v: unknown): string {
  const k = keyName(key);
  if (k === 'ready') {
    // Anything but a ReadyConfig is shown as it came, never as "not ready".
    if (
      !isRecord(v) ||
      (v.ready !== null && typeof v.ready !== 'string') ||
      !Array.isArray(v.actions)
    )
      return JSON.stringify(v);
    const head = v.ready === null ? 'not ready' : `Ready: ${v.ready}`;
    const actions = v.actions.map(actionText);
    return actions.length === 0 ? head : `${head}; then ${actions.join(', ')}`;
  }
  // Anything but a TurnConfig is shown as it came, never as "nobody's turn".
  const side = (s: unknown) => s === null || typeof s === 'string';
  if (!isRecord(v) || !side(v.author) || !side(v.reviewer))
    return JSON.stringify(v);
  const parts = [
    ...(v.author === null ? [] : [`author: ${v.author}`]),
    ...(v.reviewer === null ? [] : [`reviewer: ${v.reviewer}`]),
  ];
  return parts.length === 0 ? "nobody's turn" : parts.join('; ');
}

/** The strip under the code, inside the editor's frame. */
function ProblemStrip({
  problems,
  onJump,
}: {
  problems: Problem[];
  onJump: (p: Problem) => void;
}) {
  const { text } = useSchemeColors();
  if (problems.length === 0)
    return (
      <Group gap={6} className={classes.status}>
        <Icons.checkCircle size={14} color="var(--tk-text-ok-small)" />
        <Text fz={12} c={text.muted}>
          No problems
        </Text>
      </Group>
    );
  return (
    <Stack gap={0} className={classes.status}>
      {problems.map(p => {
        const Mark = p.error ? Icons.error : Icons.warning;
        return (
          <UnstyledButton
            key={`${p.line}:${p.column}:${p.message}`}
            className={classes.problem}
            onClick={() => onJump(p)}
          >
            <Mark
              size={14}
              style={{ flex: 'none', alignSelf: 'center' }}
              color={
                p.error
                  ? 'var(--tk-text-bad-small)'
                  : 'var(--tk-text-warn-small)'
              }
            />
            <Text
              fz={12}
              ff="monospace"
              c={text.muted}
              style={{ flex: 'none' }}
            >
              Ln {p.line}
            </Text>
            <Text fz={12} className={classes.message}>
              {p.message}
            </Text>
          </UnstyledButton>
        );
      })}
    </Stack>
  );
}

function PreviewView({
  settingKey,
  answer,
  running,
  error,
}: {
  settingKey: string;
  answer: PreviewAnswer | null;
  running: boolean;
  error: string | null;
}) {
  const { text } = useSchemeColors();
  if (running && !answer)
    return (
      <Group gap={8} px={8} py={6}>
        <Loader size={14} />
        <Text fz={13} c={text.muted}>
          Running your code on the board's open MRs...
        </Text>
      </Group>
    );
  if (error)
    return (
      <Alert variant="tint" color="bad" py={6} px={10}>
        <Text fz={13}>Preview failed: {error}</Text>
      </Alert>
    );
  if (!answer) return null;
  if (answer.kind === 'diagnostics')
    return (
      <Text fz={13} px={8} c="var(--tk-text-bad-small)">
        Fix the problems on the Code tab to preview.
      </Text>
    );
  if (answer.kind === 'failed')
    return (
      <Alert variant="tint" color="bad" py={6} px={10}>
        <Text fz={13}>Your code did not run: {answer.message}</Text>
      </Alert>
    );
  const { changed, unchanged } = answer;
  return (
    <Stack gap={8}>
      <Text fz={12} c={text.muted} px={8}>
        {changed.length === 0
          ? `Nothing changes on this Mac's board (${unchanged} open ${unchanged === 1 ? 'MR' : 'MRs'}, as you see them).`
          : `${changed.length} of ${changed.length + unchanged} open MRs on this Mac's board change, as you see them.`}
      </Text>
      {changed.length > 0 && (
        <Box className={classes.list}>
          {changed.map(r => (
            <Stack key={r.url || r.title} gap={2} className={classes.change}>
              {r.url ? (
                <Anchor href={r.url} target="_blank" fz={13} fw={500}>
                  {r.title}
                </Anchor>
              ) : (
                <Text fz={13} fw={500}>
                  {r.title}
                </Text>
              )}
              <Group gap={6} wrap="nowrap">
                <Text fz={12} c={text.muted}>
                  {answerText(settingKey, r.before)}
                </Text>
                <Icons.arrowRight size={12} color={text.muted} />
                <Text fz={12}>{answerText(settingKey, r.after)}</Text>
              </Group>
            </Stack>
          ))}
        </Box>
      )}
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
  description,
}: {
  description?: string;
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
  // Tagged with the api that read it: a panel kept open across a team
  // change must never show, or save, the team before's code.
  const [slot, setSlot] = useState<{
    api: CodeSettingApi;
    key: string;
    value: CodeLoad;
  } | null>(null);
  const loaded =
    slot && slot.api === api && slot.key === settingKey ? slot.value : null;
  const [resetting, setResetting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [problems, setProblems] = useState<Problem[]>([]);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<PreviewAnswer | null>(null);
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const editor = useRef<EditorHandle | null>(null);
  const colors = useSchemeColors();

  const currentApi = useRef(api);
  useEffect(() => {
    currentApi.current = api;
  }, [api]);
  const loadId = useRef(0);
  const load = useCallback(() => {
    const id = ++loadId.current;
    setLoadError(null);
    api.load(settingKey).then(
      got => {
        if (id !== loadId.current) return;
        setSlot({ api, key: settingKey, value: got });
        setDraft(got.ts);
      },
      (err: Error) => {
        if (id === loadId.current) setLoadError(err.message);
      }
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
    // Not before the load: the draft is empty until then.
    if (!loaded) return;
    if (tab === 'preview' && previewFor !== draft && !previewing) runPreview();
  }, [loaded, tab, draft, previewFor, previewing, runPreview]);

  if (loadError)
    return (
      <Alert variant="tint" color="bad" py={6} px={10}>
        <Group justify="space-between" wrap="nowrap">
          <Text fz={13}>Could not load this setting: {loadError}</Text>
          <Button size="compact-sm" variant="default" onClick={load}>
            Try again
          </Button>
        </Group>
      </Alert>
    );
  if (!loaded)
    return (
      <Group gap={8} px={8} py={6}>
        <Loader size={14} />
        <Text fz={13} c="dimmed">
          Loading the board's types...
        </Text>
      </Group>
    );

  const errors = problems.filter(p => p.error).length;
  const muted = colors.text.muted;
  const dirty = draft !== loaded.ts;
  const hasTeamCode = loaded.state === 'ok' || loaded.state === 'incomplete';
  const isDefault = draft === loaded.defaultTs;
  const unpublished = loaded.unpublished;
  // A save that never reached teammates lives only in the clone; only the
  // server's DELETE takes it out.
  const unpushedSave = !hasTeamCode && unpublished !== null;
  // The open code is saved here but its push failed: saving it again retries.
  const pushAgain = !dirty && unpublished !== null && unpublished.ts === draft;

  // A write that lands after the team changed must not touch the new
  // team's state: replacing its slot would leave the panel loading forever.
  const keep = (by: CodeSettingApi, value: CodeLoad) => {
    if (by === currentApi.current) setSlot({ api: by, key: settingKey, value });
  };

  const save = () => {
    const by = api;
    setSaving(true);
    by.save(settingKey, draft).then(
      got => {
        setSaving(false);
        if (got.kind === 'diagnostics') {
          // Problems and the tab belong to whichever team is open now.
          if (by !== currentApi.current) return;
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
        refreshCodeList();
        if (got.pushError === null) {
          notifications.success('Saved and pushed to your team.');
          keep(by, { ...loaded, ts: draft, state: 'ok', unpublished: null });
          return;
        }
        notifications.warning({
          title: 'Saved on this Mac, not pushed',
          message: got.pushError,
        });
        keep(by, {
          ...loaded,
          ts: draft,
          state: 'ok',
          unpublished: { ts: draft },
        });
      },
      (err: Error) => {
        setSaving(false);
        notifications.error({ title: 'Save failed', message: err.message });
      }
    );
  };

  const reset = () =>
    modals.confirm({
      title: hasTeamCode
        ? "Remove the team's code?"
        : unpushedSave
          ? 'Discard the unpushed code?'
          : 'Go back to the built-in function?',
      message: hasTeamCode
        ? "This removes your team's code for this setting. Every teammate's board goes back to the team's old settings, or the built-in function when none are set."
        : unpushedSave
          ? 'This discards the code saved on this Mac that was never pushed, and puts the built-in function back in the editor.'
          : 'This puts the built-in function back in the editor.',
      labels: {
        confirm: hasTeamCode
          ? 'Remove team code'
          : unpushedSave
            ? 'Discard unpushed code'
            : 'Reset',
      },
      destructive: hasTeamCode || unpushedSave,
      onConfirm: () => {
        if (!hasTeamCode && !unpushedSave) {
          setDraft(loaded.defaultTs);
          return;
        }
        const by = api;
        setResetting(true);
        by.reset(settingKey).then(
          got => {
            setResetting(false);
            refreshCodeList();
            // A removal its push did not publish: other Macs still run the
            // pushed code, and Reset stays to push the removal again.
            const pending = hasTeamCode && got.pushError !== null;
            if (pending)
              notifications.warning({
                title: 'Removed on this Mac, not pushed',
                message: got.pushError,
              });
            else
              notifications.success(
                hasTeamCode
                  ? 'Team code removed and pushed.'
                  : 'Unpushed code discarded.'
              );
            if (by !== currentApi.current) return;
            keep(
              by,
              pending
                ? { ...loaded, ts: loaded.defaultTs, unpublished: { ts: null } }
                : {
                    ...loaded,
                    ts: loaded.defaultTs,
                    state: 'none',
                    unpublished: null,
                  }
            );
            setDraft(loaded.defaultTs);
          },
          (err: Error) => {
            setResetting(false);
            notifications.error({
              title: 'Reset failed',
              message: err.message,
            });
          }
        );
      },
    });

  const toolbar =
    tab === 'code' && loaded.canEdit ? (
      <Button
        size="compact-sm"
        variant="subtle"
        leftSection={<Icons.rotateCcw size={14} />}
        onClick={reset}
        disabled={
          (!hasTeamCode && !unpushedSave && isDefault) || resetting || saving
        }
      >
        Reset to default
      </Button>
    ) : tab === 'preview' && (preview || previewError) ? (
      <Button
        size="compact-sm"
        variant="subtle"
        leftSection={<Icons.refresh size={14} />}
        onClick={runPreview}
        loading={previewing}
      >
        Run again
      </Button>
    ) : null;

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
        {toolbar}
      </Group>

      {description && tab !== 'where' && (
        <Text fz={12} c={muted} px={8}>
          {description}
        </Text>
      )}

      <Stack gap={10} display={tab === 'code' ? undefined : 'none'}>
        <Box className={classes.frame}>
          <CodeEditor
            settingKey={settingKey}
            signature={signature}
            types={loaded.types}
            value={draft}
            onChange={setDraft}
            readOnly={!loaded.canEdit || resetting}
            onProblems={setProblems}
            handle={editor}
          />
          <ProblemStrip
            problems={problems}
            onJump={p => editor.current?.jump(p)}
          />
        </Box>
        {unpublished && (
          <Group gap={6} wrap="nowrap" px={8}>
            <Icons.warning size={13} color="var(--tk-text-warn-small)" />
            <Text fz={12} c="var(--tk-text-warn-small)">
              {unpublished.ts === null
                ? 'Removed on this Mac, not pushed yet. Teammates keep the code until a push.'
                : 'Saved on this Mac, not pushed yet. Teammates get it after a push.'}
            </Text>
          </Group>
        )}
        <Group justify="flex-end" gap={8} wrap="nowrap">
          {loaded.canEdit ? (
            <>
              <Text fz={12} c={muted}>
                {`Saves to team${team ? ` (${team})` : ''}`}
              </Text>
              <Button
                size="compact-sm"
                variant="default"
                disabled={!dirty || saving || resetting}
                onClick={() => setDraft(loaded.ts)}
              >
                Cancel
              </Button>
              <Button
                size="compact-sm"
                onClick={save}
                loading={saving}
                disabled={(!dirty && !pushAgain) || errors > 0 || resetting}
              >
                {pushAgain ? 'Push again' : 'Save'}
              </Button>
            </>
          ) : (
            loaded.readOnlyReason && (
              <Group gap={6} wrap="nowrap">
                <Icons.lock size={13} color={muted} />
                <Text fz={12} c={muted}>
                  {sentence(loaded.readOnlyReason)} You can still preview an
                  edit.
                </Text>
              </Group>
            )
          )}
        </Group>
      </Stack>

      {tab === 'preview' && (
        <PreviewView
          settingKey={settingKey}
          answer={preview}
          running={previewing}
          error={previewError}
        />
      )}

      {tab === 'where' && (
        <Stack gap={6} px={8}>
          <Text fz={13}>
            {hasTeamCode
              ? `Set by ${team ? `the ${team} team's` : "your team's"} code. Every teammate's board runs it.`
              : "Not set. Every teammate's board falls back to the old board settings."}
          </Text>
          {hasTeamCode && team && (
            <Text fz={12} c={muted} ff="monospace">
              {loaded.file}
            </Text>
          )}
          {loaded.state === 'incomplete' && (
            <Text fz={12} c="var(--tk-text-warn-small)">
              The team's compiled copy is missing or stale, so boards fall back
              to the old board settings until an owner saves again.
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  );
}

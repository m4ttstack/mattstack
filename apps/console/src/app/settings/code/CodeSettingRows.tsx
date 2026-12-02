import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  ActionIcon,
  Box,
  Collapse,
  Group,
  Loader,
  Stack,
  Text,
} from '@mattstack/app-kit/core';
import { useSchemeColors } from '@mattstack/app-kit/hooks';
import { Icons } from '@mattstack/app-kit/icons';

import rowClasses from '../SettingRow.module.css';
import { useSettingsTeam, useSettingsViewTeam } from '../useConsoleSettings';
import { liveCodeApi, type Signature } from './codeApi';
import classes from './CodeSettingRows.module.css';

/** Monaco and its TypeScript worker load only once a code setting opens. */
const CodeSettingPanel = lazy(() =>
  import('./CodeSettingPanel').then(m => ({ default: m.CodeSettingPanel }))
);

type CodeRow = {
  key: string;
  description: string;
  signature: Signature;
  state: string | null;
};

function stateText(state: string | null): string {
  if (state === 'ok') return 'team code';
  if (state === 'incomplete') return 'team code, needs a save';
  if (state === 'unsigned') return 'needs signed org data';
  if (state === 'held') return 'held';
  return 'built-in';
}

function Row({
  row,
  team,
  open,
  onOpen,
}: {
  row: CodeRow;
  team: string | null;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const { text } = useSchemeColors();
  const api = useMemo(() => liveCodeApi(team), [team]);
  const dot = row.key.lastIndexOf('.');
  return (
    <Box
      data-key={row.key}
      className={`${rowClasses.item} ${classes.flat}`}
      mod={{ open }}
    >
      <Group
        gap={24}
        wrap="nowrap"
        className={rowClasses.header}
        onClick={() => onOpen(!open)}
      >
        <ActionIcon
          size="sm"
          variant="subtle"
          color="gray"
          className={rowClasses.disclosure}
          aria-expanded={open}
          aria-label={`${open ? 'close' : 'open'} ${row.key}`}
          onClick={e => {
            e.stopPropagation();
            onOpen(!open);
          }}
        >
          <Icons.chevronRight size={16} />
        </ActionIcon>
        <Stack gap={4} className={rowClasses.text}>
          <Group gap={8} wrap="nowrap">
            <Text fz={14} lh="18px" ff="monospace" span>
              <Text span inherit c={text.muted}>
                {row.key.slice(0, dot + 1)}
              </Text>
              <Text span inherit fw={500}>
                {row.key.slice(dot + 1)}
              </Text>
            </Text>
            <Text fz={12} lh="15px" c={text.muted}>
              {stateText(row.state)}
            </Text>
          </Group>
          {/* The open panel carries the description under its tabs. */}
          {!open && (
            <Text fz={12} lh="15px" c={text.muted} lineClamp={1}>
              {row.description}
            </Text>
          )}
        </Stack>
      </Group>
      <Collapse expanded={open} keepMounted={false}>
        {open && (
          <Box className={rowClasses.panel}>
            <Suspense
              fallback={
                <Group gap={8} px={8} py={6}>
                  <Loader size={14} />
                  <Text fz={13} c="dimmed">
                    Loading the editor...
                  </Text>
                </Group>
              }
            >
              <CodeSettingPanel
                settingKey={row.key}
                description={row.description}
                signature={row.signature}
                api={api}
                team={team}
              />
            </Suspense>
          </Box>
        )}
      </Collapse>
    </Box>
  );
}

/** The board's team code, one row per function, under the Board group. */
export function CodeSettingRows({ query }: { query: string }) {
  const viewTeam = useSettingsViewTeam();
  const ownTeam = useSettingsTeam();
  const team = viewTeam ?? ownTeam;
  const [rows, setRows] = useState<CodeRow[] | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);

  useEffect(() => {
    const q = team ? `?team=${encodeURIComponent(team)}` : '';
    fetch(`/api/settings/code${q}`)
      .then(r => (r.ok ? r.json() : null))
      .then((body: { settings: CodeRow[] } | null) =>
        setRows(body?.settings ?? [])
      )
      .catch(() => setRows([]));
  }, [team]);

  const needle = query.trim().toLowerCase();
  const shown = (rows ?? []).filter(
    r =>
      !needle ||
      r.key.toLowerCase().includes(needle) ||
      r.description.toLowerCase().includes(needle)
  );
  if (shown.length === 0) return null;
  return (
    <Box data-testid="code-setting-rows">
      {shown.map(r => (
        <Row
          key={r.key}
          row={r}
          team={team}
          open={openKey === r.key}
          onOpen={o => setOpenKey(o ? r.key : null)}
        />
      ))}
    </Box>
  );
}

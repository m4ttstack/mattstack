import { Box } from '@mattstack/app-kit/core';
import type { Meta, StoryObj } from '@storybook/react-vite';

import type { CodeLoad, CodeSettingApi } from './codeApi';
import { CodeSettingPanel } from './CodeSettingPanel';
import TYPES from './fixture-api.d.ts.txt?raw';
import { DEFAULTS, PREVIEW, type SpikeKey } from './fixtures';

const SIGNATURES: Record<SpikeKey, string> = {
  ready: 'string | null',
  readyActions: 'ReadyPlan',
  authorTurn: 'AuthorReason | null',
  reviewerTurn: 'ReviewerReason | null',
};

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

function fakeApi(
  over: Partial<CodeLoad> & { ts?: string } = {}
): CodeSettingApi {
  return {
    async load(key) {
      await wait(250);
      const k = key.slice(key.lastIndexOf('.') + 1) as SpikeKey;
      return {
        state: 'ok',
        ts: DEFAULTS[k],
        defaultTs: DEFAULTS[k],
        types: TYPES,
        canEdit: true,
        readOnlyReason: null,
        diagnostics: [],
        file: `teams/web/code/${key}.ts`,
        unpublished: null,
        ...over,
      };
    },
    async preview() {
      await wait(600);
      return { kind: 'changes', changed: PREVIEW, unchanged: 14 };
    },
    async save() {
      await wait(500);
      return { kind: 'saved', pushError: null };
    },
    async reset() {
      await wait(300);
      return { pushError: null };
    },
  };
}

const meta: Meta<typeof CodeSettingPanel> = {
  title: 'Settings/Code setting',
  component: CodeSettingPanel,
  parameters: { layout: 'fullscreen' },
  decorators: [
    Story => (
      <Box p="md" maw={960}>
        <Story />
      </Box>
    ),
  ],
};
export default meta;

type Story = StoryObj<typeof CodeSettingPanel>;

const base = (k: SpikeKey) => ({
  settingKey: `board.code.${k}`,
  signature: { params: ['CodeMR', 'CodeCtx'], returns: SIGNATURES[k] },
  team: 'web',
});

export const OwnerEditing: Story = {
  args: { ...base('authorTurn'), api: fakeApi() },
};

export const WithAnError: Story = {
  args: {
    ...base('authorTurn'),
    api: fakeApi({
      ts: DEFAULTS.authorTurn
        .replace("return 'conflicts';", "return 'conflict';")
        .replace(': AuthorReason | null {', ' {')
        .replace('mr.blockers.needsRebase', 'mr.blockers.needRebase'),
    }),
  },
};

export const PreviewTab: Story = {
  args: { ...base('ready'), api: fakeApi(), tab: 'preview' },
};

export const MemberReadOnly: Story = {
  args: {
    ...base('reviewerTurn'),
    api: fakeApi({
      canEdit: false,
      readOnlyReason: "Only the web team's owners can change team code.",
    }),
  },
};

export const BuiltIn: Story = {
  args: { ...base('readyActions'), api: fakeApi({ state: 'none' }) },
};

export const LoadFailed: Story = {
  args: {
    ...base('ready'),
    api: {
      ...fakeApi(),
      load: async () => {
        await wait(200);
        throw new Error("The board isn't running, so its types can't load.");
      },
    },
  },
};

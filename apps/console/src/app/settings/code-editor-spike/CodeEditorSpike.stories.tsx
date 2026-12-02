import type { Meta, StoryObj } from '@storybook/react-vite';

import { CodeEditorSpike } from './CodeEditorSpike';

const meta: Meta<typeof CodeEditorSpike> = {
  title: 'Spikes/Code editor (Monaco)',
  component: CodeEditorSpike,
  parameters: { layout: 'fullscreen' },
};
export default meta;

export const Editor: StoryObj<typeof CodeEditorSpike> = {};

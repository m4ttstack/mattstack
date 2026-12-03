import type { Meta, StoryObj } from '@storybook/react-vite';

import { registerTheme, SoribashiProvider } from '@mattstack/tui-kit/provider';
import { tuiTheme } from '@mattstack/tui-kit/theme';

import '@mattstack/tui-kit/theme.css';
import '@mattstack/tui-kit/canvas.css';
import '../../style.css';

import type { CodeWarning } from '../../code/runner.ts';
import { CodeWarnings } from './CodeWarnings.tsx';

registerTheme(tuiTheme);

const warning = (
  key: string,
  kind: CodeWarning['kind'],
  message: string
): CodeWarning => ({
  key,
  kind,
  message,
  ownersOnly: kind === 'types' || kind === 'incomplete' || kind === 'convert',
});

/** The board's team code banners: a function that fell back, and the owners' note. */
const meta = {
  title: 'Board/CodeWarnings',
  component: CodeWarnings,
  decorators: [
    (Story, context) => (
      <div
        className={context.globals.scheme === 'dark' ? 'dark' : undefined}
        style={{
          background: 'var(--page)',
          color: 'var(--text-1)',
          padding: '1.5rem',
        }}
      >
        <SoribashiProvider theme={tuiTheme}>
          <div style={{ maxWidth: 1100 }}>
            <Story />
          </div>
        </SoribashiProvider>
      </div>
    ),
  ],
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof CodeWarnings>;

export default meta;

type Story = StoryObj<typeof meta>;

export const FellBack: Story = {
  args: {
    warnings: [
      warning(
        'board.code.authorTurn',
        'threw',
        "TypeError: cannot read properties of undefined (reading 'awaiting')"
      ),
    ],
  },
};

export const OwnersNote: Story = {
  args: {
    warnings: [
      warning(
        'board.code',
        'convert',
        "This team's ready and turn settings can move to code: rt settings code convert"
      ),
    ],
  },
};

export const Both: Story = {
  args: {
    warnings: [
      warning(
        'board.code.ready',
        'types',
        "The saved code no longer type-checks: line 4: Property 'posted' does not exist on type 'CodeSlack'."
      ),
      warning(
        'board.code',
        'convert',
        "This team's ready and turn settings can move to code: rt settings code convert"
      ),
    ],
  },
};

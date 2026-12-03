import { Fragment } from 'react';
import { Group, Text } from '@mattstack/app-kit/core';
import { Icons } from '@mattstack/app-kit/icons';

import { useSettingsTeam, useSettingsViewTeam } from '../useConsoleSettings';
import { useCodeList } from './codeList';

/** On an old key the team's code has taken over: its value no longer
    reaches the board, so say where the setting lives now. */
export function ReplacedNote({ settingKey }: { settingKey: string }) {
  const viewTeam = useSettingsViewTeam();
  const ownTeam = useSettingsTeam();
  const by = useCodeList(viewTeam ?? ownTeam).list?.replaced[settingKey];
  if (!by || by.length === 0) return null;
  return (
    <Group gap={6} wrap="nowrap" data-testid="replaced-note">
      <Icons.info size={13} color="var(--tk-text-warn-small)" />
      <Text fz={12} lh="15px" c="var(--tk-text-warn-small)">
        {'Replaced by team code in '}
        {by.map((key, i) => (
          <Fragment key={key}>
            {i > 0 && ' and '}
            <Text span inherit ff="monospace">
              {key}
            </Text>
          </Fragment>
        ))}
        {'. Changing this has no effect on the board.'}
      </Text>
    </Group>
  );
}

import { Fragment } from 'react';
import { Group, Text } from '@mattstack/app-kit/core';
import { Icons } from '@mattstack/app-kit/icons';

import { useSettingsTeam, useSettingsViewTeam } from '../useConsoleSettings';
import { useCodeList } from './codeList';

/** On an old key the team's code has taken over, wholly or in part: say
    where the setting lives now, and what still uses this value. */
export function ReplacedNote({ settingKey }: { settingKey: string }) {
  const viewTeam = useSettingsViewTeam();
  const ownTeam = useSettingsTeam();
  const r = useCodeList(viewTeam ?? ownTeam).list?.replaced[settingKey];
  if (!r || r.by.length === 0) return null;
  const keys = (list: string[]) =>
    list.map((key, i) => (
      <Fragment key={key}>
        {i > 0 && ' and '}
        <Text span inherit ff="monospace">
          {key}
        </Text>
      </Fragment>
    ));
  const partial = r.still.length > 0;
  return (
    <Group gap={6} wrap="nowrap" data-testid="replaced-note">
      <Icons.info size={13} color="var(--tk-text-warn-small)" />
      <Text fz={12} lh="15px" c="var(--tk-text-warn-small)">
        {partial
          ? 'Partly replaced by team code in '
          : 'Replaced by team code in '}
        {keys(r.by)}
        {'. '}
        {partial ? (
          <>
            {keys(r.still)}
            {' still uses this value.'}
          </>
        ) : (
          'Changing this has no effect on the board.'
        )}
      </Text>
    </Group>
  );
}

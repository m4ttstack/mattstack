import { getSetting } from '@mattstack/rt-client';
import {
  DEFAULT_READY,
  resolveReadyConfig,
  type ReadyConfig,
} from './ready.ts';

let warned = false;

/** Test-only: lets each test observe the once-per-process warning. */
export function resetReadyWarning(): void {
  warned = false;
}

/** Read per request, never cached: a `rt settings set` from the shell must
    land on the next poll without a board restart. */
export function readReadyConfig(
  resolve: typeof getSetting = getSetting
): ReadyConfig {
  try {
    return resolveReadyConfig(
      resolve<unknown>('board.ready').value,
      resolve<unknown>('board.readyActions').value
    );
  } catch (err) {
    if (!warned) {
      warned = true;
      console.warn(
        'board: board.ready unavailable, using a team Slack post as ready',
        err
      );
    }
    return DEFAULT_READY;
  }
}

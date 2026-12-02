import types from '../../../app/settings/code/fixture-api.d.ts.txt' with { type: 'text' };
import { DEFAULTS, previewFor } from '../../../app/settings/code/fixtures';
import type { CodeBoard } from '../../codeSettings';

/** An invented board for the design fixture: its types, its starting code, and each key's invented preview rows. */
export const fixtureCodeBoard: CodeBoard = {
  async types() {
    return {
      types,
      defaults: Object.fromEntries(
        Object.entries(DEFAULTS).map(([k, ts]) => [`board.code.${k}`, ts])
      ),
    };
  },
  async preview(key) {
    return {
      status: 200,
      body: { ok: true, changed: previewFor(key), unchanged: 14 },
    };
  },
};

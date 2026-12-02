import { describe, expect, test } from 'bun:test';

import { showTip } from '../ShowChips.tsx';

describe('the Show chip tips', () => {
  test("Ready names the team's ready check", () => {
    expect(showTip('ready')).toBe("Rows your team's ready check marks ready.");
  });
  test('Not ready is its complement', () => {
    expect(showTip('notPosted')).toBe(
      "Rows your team's ready check does not mark ready yet."
    );
  });
  test("Waiting on author names the team's turn check", () => {
    expect(showTip('authorTurn')).toBe(
      "Rows where your team's turn check says the author moves next."
    );
  });
  test('the drafts and own-rows tips name the forge noun', () => {
    expect(showTip('myDrafts', 'github')).toContain('draft PRs');
    expect(showTip('mine', 'gitlab')).toContain('MRs');
  });
});

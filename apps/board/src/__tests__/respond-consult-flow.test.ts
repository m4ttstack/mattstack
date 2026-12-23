import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'bun:test';

const root = resolve(import.meta.dir, '../../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
test('Board assessments consult after the independent verdict and before fitting', () => {
  const graph = read(
    'plugins/mattstack/attachments/review/receive-review/steps/index.block.md'
  );
  expect(graph).toMatch(/draft_verdict_table --> board_assessment/);
  expect(graph).toMatch(/board_assessment -->\|yes\| consult_owner/);
  expect(graph).toMatch(/board_assessment -->\|no\| build_plan_open/);
  const wrapper = read('apps/board/skills/respond/triage.md');
  expect(wrapper).toContain('consult_with_owner');
  expect(wrapper).toMatch(
    /Write the verdict table and drafts to --report" -> ".*consult/
  );
});

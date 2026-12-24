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
  expect(read('apps/board/skills/respond/implement.md')).toContain(
    'For launches with `--response-id`, capture a new scope'
  );
  const wrapper = read('apps/board/skills/respond/triage.md');
  expect(wrapper).toContain('consult_with_owner');
  expect(wrapper).toContain(
    '"respond-plan open exit?" -> "Triage gate gone: continue at Respond gate gone"'
  );
  expect(wrapper).toContain('Consultation changed');
  const cli = read('apps/board/bin/respond-status.ts');
  const start = cli.indexOf("if (op === 'scope')");
  const end = cli.indexOf('console.log(JSON.stringify(scope))', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  expect(cli.slice(start, end)).not.toContain('round: Number(arg)');
  const gate = read('apps/board/skills/respond/gate-step.md');
  const gone = gate
    .split('\n')
    .filter(
      line =>
        line.includes('-> "Respond gate gone:') &&
        line.includes('Superseded response gate')
    );
  expect(gone).toHaveLength(4);
  expect(read('apps/board/skills/respond/launch.md')).toMatch(
    /Resumed wait result .* -> "Resumed gate gone:.*Superseded response gate/
  );
  expect(wrapper).toMatch(
    /Refit the handed Gate 1 source" -> "gate_open .*runDb.*stage.*scope: respond-plan/
  );
  expect(read('apps/board/skills/respond/SKILL.md')).toContain(
    'every status write'
  );
  expect(wrapper).toMatch(
    /Write the verdict table and drafts to --report" -> ".*consult/
  );
});

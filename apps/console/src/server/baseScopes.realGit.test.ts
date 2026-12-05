import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { orgPathspec, secretExcludes, secretPathspecs } from './baseScopes';

const scope = { top: 'mattstack/org' };
let repo = '';

const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });

const write = (path: string, body: string) => {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), body);
};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'console-org-'));
  git('init', '-q');
  write('mattstack/org/settings.org.jsonc', '{}\n');
  write('mattstack/org/secrets/rt.json', '{"a":1}\n');
  write('mattstack/teams/acme/plugin/x.md', 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'one');
  write('mattstack/org/settings.org.jsonc', '{"b":2}\n');
  write('mattstack/org/secrets/rt.json', '{"a":2}\n');
  git('commit', '-qam', 'two');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

const changed = (pathspecs: string[]) =>
  git('diff', '--name-only', 'HEAD~1', 'HEAD', '--', ...pathspecs)
    .split('\n')
    .filter(Boolean);

describe('org pathspecs against a real checkout', () => {
  it('drops the secret folders from the org diff', () => {
    expect(changed([orgPathspec(scope), ...secretExcludes(scope)])).toEqual([
      'mattstack/org/settings.org.jsonc',
    ]);
  });

  it('names only the secret folders', () => {
    expect(changed(secretPathspecs(scope))).toEqual([
      'mattstack/org/secrets/rt.json',
    ]);
  });
});

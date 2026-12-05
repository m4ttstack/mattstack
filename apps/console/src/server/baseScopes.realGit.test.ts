import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { orgPathspec, secretExcludes, secretPathspecs } from './baseScopes';

const scope = { top: 'mattstack/org' };
let repo = '';

const gitAt = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], {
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
const git = (...args: string[]) => gitAt(repo, ...args);

const write = (path: string, body: string) => {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), body);
};

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'console-org-'));
  git('init', '-q');
  write('mattstack/org/settings.org.jsonc', '{}\n');
  write('mattstack/org/secrets/rt.json', '{"a":1}\n');
  write('mattstack/org/secretsx/n.md', 'one\n');
  write('mattstack/teams/acme/plugin/x.md', 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'one');
  write('mattstack/org/settings.org.jsonc', '{"b":2}\n');
  write('mattstack/org/secrets/rt.json', '{"a":2}\n');
  write('mattstack/org/secretsx/n.md', 'two\n');
  git('commit', '-qam', 'two');
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

/** From inside a team pack, as the routes run it. */
const changed = (pathspecs: string[]) =>
  gitAt(
    join(repo, 'mattstack/teams/acme/plugin'),
    'diff',
    '--name-only',
    'HEAD~1',
    'HEAD',
    '--',
    ...pathspecs
  )
    .split('\n')
    .filter(Boolean);

describe('org pathspecs against a real checkout', () => {
  it('drops the secret folders from the org diff', () => {
    expect(changed([orgPathspec(scope), ...secretExcludes(scope)])).toEqual([
      'mattstack/org/secretsx/n.md',
      'mattstack/org/settings.org.jsonc',
    ]);
  });

  it('keeps secret content out of the content diff, quotePath off', () => {
    const diff = gitAt(
      join(repo, 'mattstack/teams/acme/plugin'),
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      'HEAD~1',
      'HEAD',
      '--',
      orgPathspec(scope),
      ...secretExcludes(scope)
    );
    expect(diff).toContain('+{"b":2}');
    expect(diff).not.toContain('"a":');
  });

  it('names a dirty secret, and diffs none of it, in the working range', () => {
    write('mattstack/org/secrets/rt.json', '{"a":3}\n');
    try {
      const pack = join(repo, 'mattstack/teams/acme/plugin');
      const content = gitAt(
        pack,
        'diff',
        '--no-color',
        'HEAD',
        '--',
        orgPathspec(scope),
        ...secretExcludes(scope)
      );
      const names = gitAt(
        pack,
        'diff',
        '--name-only',
        '-z',
        'HEAD',
        '--',
        ...secretPathspecs(scope)
      );
      expect(content).toBe('');
      expect(names.split('\0').filter(Boolean)).toEqual([
        'mattstack/org/secrets/rt.json',
      ]);
    } finally {
      git('checkout', '--', 'mattstack/org/secrets/rt.json');
    }
  });

  it('lists new org files apart from new secrets, by repo path', () => {
    write('mattstack/org/new.md', 'new\n');
    write('mattstack/org/secrets/new.json', '{"s":1}\n');
    write('mattstack/teams/acme/plugin/new.md', 'pack\n');
    try {
      const pack = join(repo, 'mattstack/teams/acme/plugin');
      const untracked = (pathspecs: string[]) =>
        gitAt(
          pack,
          'ls-files',
          '--others',
          '--exclude-standard',
          '--full-name',
          '-z',
          '--',
          ...pathspecs
        )
          .split('\0')
          .filter(Boolean);
      expect(untracked([orgPathspec(scope), ...secretExcludes(scope)])).toEqual(
        ['mattstack/org/new.md']
      );
      expect(untracked(secretPathspecs(scope))).toEqual([
        'mattstack/org/secrets/new.json',
      ]);
    } finally {
      rmSync(join(repo, 'mattstack/org/new.md'));
      rmSync(join(repo, 'mattstack/org/secrets/new.json'));
      rmSync(join(repo, 'mattstack/teams/acme/plugin/new.md'));
    }
  });

  it('names only the secret folders', () => {
    expect(changed(secretPathspecs(scope))).toEqual([
      'mattstack/org/secrets/rt.json',
    ]);
  });
});

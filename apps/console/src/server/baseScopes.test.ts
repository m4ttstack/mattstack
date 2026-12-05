import { describe, expect, it } from 'vitest';

import {
  baseScopesFor,
  mapDiffPaths,
  orgScopeFor,
  rewriteDiffPaths,
  secretExcludes,
  secretPathspecs,
  toBaseCoordinate,
  toOrgCoordinate,
} from './baseScopes';

const repoRoot = '/o/acme';
const composition: Parameters<typeof baseScopesFor>[0] & { pack: string } = {
  pack: 'acme',
  packDir: '/o/acme/mattstack/teams/acme/packs/acme',
  verbs: [
    {
      name: 'plan',
      props: {
        plan: [
          {
            name: 'domain',
            values: [
              {
                fillSourcePath:
                  '/o/acme/mattstack/org/packs/acme-base/attachments/plan-policy/SKILL.md',
                origin: 'base' as const,
                base: 'acme-base',
              },
            ],
          },
        ],
        'plan/gate': [
          {
            name: 'tiering',
            values: [
              {
                fillSourcePath:
                  '/m/mattstack/attachments/model-tiering/SKILL.md',
              },
            ],
          },
        ],
      },
    },
    {
      name: 'ship',
      props: {
        ship: [
          {
            name: 'domain',
            values: [
              {
                fillSourcePath:
                  '/o/acme/mattstack/teams/acme/packs/acme/attachments/board-fill/SKILL.md',
                origin: 'base' as const,
                base: 'acme-base',
              },
            ],
          },
        ],
      },
    },
  ],
};
const verbs = composition.verbs!;
const realpath = async (p: string) => p;

describe('baseScopesFor', () => {
  it('scopes a verb to the base fill dirs it binds, outside the pack', async () => {
    expect(
      await baseScopesFor(composition, 'plan', repoRoot, realpath)
    ).toEqual([
      {
        base: 'acme-base',
        root: '/o/acme/mattstack/org/packs/acme-base',
        top: 'mattstack/org/packs/acme-base/attachments/plan-policy',
      },
    ]);
  });

  it('adds no scope for a team-pack copy of a base fill', async () => {
    expect(
      await baseScopesFor(composition, 'ship', repoRoot, realpath)
    ).toEqual([]);
  });

  it('adds no scope for a team-pack copy reported through a symlinked pack dir', async () => {
    const linked = { ...composition, packDir: '/link/acme' };
    const resolve = async (p: string) =>
      p.startsWith('/link/acme')
        ? p.replace('/link/acme', composition.packDir)
        : p;
    expect(await baseScopesFor(linked, 'ship', repoRoot, resolve)).toEqual([]);
  });

  it('drops a base dir outside the repo', async () => {
    expect(
      await baseScopesFor(composition, 'plan', '/elsewhere', realpath)
    ).toEqual([]);
  });

  it('takes every verb when no verb is named, one scope per fill dir', async () => {
    const twice = {
      ...composition,
      verbs: [...verbs, { ...verbs[0]!, name: 'work' }],
    };
    expect(
      (await baseScopesFor(twice, null, repoRoot, realpath)).map(s => s.top)
    ).toEqual(['mattstack/org/packs/acme-base/attachments/plan-policy']);
  });

  it('drops a fill whose path does not resolve', async () => {
    const missing = async () => {
      throw new Error('ENOENT');
    };
    expect(await baseScopesFor(composition, 'plan', repoRoot, missing)).toEqual(
      []
    );
  });

  it('reads a composition with no verbs as no scopes', async () => {
    expect(
      await baseScopesFor({ packDir: '/p' }, null, repoRoot, realpath)
    ).toEqual([]);
  });
});

describe('toBaseCoordinate', () => {
  const scopes = [
    {
      base: 'acme-base',
      root: '/o/acme/mattstack/org/packs/acme-base',
      top: 'mattstack/org/packs/acme-base/attachments/plan-policy',
    },
  ];

  it('rewrites a repo path under a base root', () => {
    expect(
      toBaseCoordinate(
        'mattstack/org/packs/acme-base/attachments/plan-policy/SKILL.md',
        scopes,
        repoRoot
      )
    ).toBe('base:acme-base/attachments/plan-policy/SKILL.md');
  });

  it('leaves any other path alone', () => {
    expect(
      toBaseCoordinate(
        'mattstack/teams/acme/packs/acme/skills/plan/SKILL.md',
        scopes,
        repoRoot
      )
    ).toBe('mattstack/teams/acme/packs/acme/skills/plan/SKILL.md');
  });
});

describe('rewriteDiffPaths', () => {
  const scopes = [
    {
      base: 'acme-base',
      root: '/o/acme/mattstack/org/packs/acme-base',
      top: 'mattstack/org/packs/acme-base/attachments/plan-policy',
    },
  ];
  const file = 'mattstack/org/packs/acme-base/attachments/plan-policy/SKILL.md';
  const coord = 'base:acme-base/attachments/plan-policy/SKILL.md';

  it('rewrites the file headers and leaves the hunk body alone', () => {
    const diff = [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      '@@ -1,2 +1,2 @@',
      `-- a/${file}`,
      `++ b/${file}`,
      '',
    ].join('\n');

    expect(rewriteDiffPaths(diff, scopes, '/o/acme')).toBe(
      [
        `diff --git a/${coord} b/${coord}`,
        `--- a/${coord}`,
        `+++ b/${coord}`,
        '@@ -1,2 +1,2 @@',
        `-- a/${file}`,
        `++ b/${file}`,
        '',
      ].join('\n')
    );
  });

  it('keeps /dev/null for an added file', () => {
    const diff = [
      `diff --git a/${file} b/${file}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${file}`,
      '',
    ].join('\n');

    expect(rewriteDiffPaths(diff, scopes, '/o/acme')).toContain(
      '--- /dev/null\n'
    );
  });
});

const resolves =
  (paths: string[]) =>
  async (p: string): Promise<string> => {
    if (paths.includes(p)) return p;
    throw new Error('ENOENT');
  };

describe('orgScopeFor', () => {
  const packDir = '/o/acme/mattstack/teams/acme/packs/acme';

  it('finds the org folder beside the teams folder', async () => {
    expect(
      await orgScopeFor(packDir, repoRoot, resolves(['/o/acme/mattstack/org']))
    ).toEqual({ top: 'mattstack/org' });
  });

  it('walks up from the real pack dir', async () => {
    const resolve = async (p: string) => {
      if (p === '/link/acme') return packDir;
      if (p === '/o/acme/mattstack/org') return p;
      throw new Error('ENOENT');
    };
    expect(await orgScopeFor('/link/acme', repoRoot, resolve)).toEqual({
      top: 'mattstack/org',
    });
  });

  it('walks past a team folder named teams', async () => {
    expect(
      await orgScopeFor(
        '/o/acme/mattstack/teams/teams/plugin',
        repoRoot,
        resolves([
          '/o/acme/mattstack/teams/teams/plugin',
          '/o/acme/mattstack/org',
        ])
      )
    ).toEqual({ top: 'mattstack/org' });
  });

  it('never takes a team named org, beside a team named teams, for the org', async () => {
    expect(
      await orgScopeFor(
        '/o/acme/mattstack/teams/teams/plugin',
        repoRoot,
        resolves([
          '/o/acme/mattstack/teams/teams/plugin',
          '/o/acme/mattstack/teams/org',
          '/o/acme/mattstack/org',
        ])
      )
    ).toEqual({ top: 'mattstack/org' });
  });

  it('is null when the org folder does not resolve', async () => {
    expect(await orgScopeFor(packDir, repoRoot, resolves([]))).toBeNull();
  });

  it('is null for a pack with no teams folder above it', async () => {
    expect(
      await orgScopeFor(
        '/o/repo/plugins/mattstack',
        '/o/repo',
        resolves(['/o/repo/org', '/o/org'])
      )
    ).toBeNull();
  });

  it('is null when the org folder resolves outside the repo', async () => {
    expect(
      await orgScopeFor(packDir, repoRoot, async () => '/elsewhere/org')
    ).toBeNull();
  });
});

describe('toOrgCoordinate', () => {
  const scope = { top: 'mattstack/org' };

  it('names a base pack path in the base coordinate', () => {
    expect(
      toOrgCoordinate(
        'mattstack/org/packs/acme-base/attachments/review-common/SKILL.md',
        scope
      )
    ).toBe('base:acme-base/attachments/review-common/SKILL.md');
  });

  it('names any other org path in the org coordinate', () => {
    expect(toOrgCoordinate('mattstack/org/settings.org.jsonc', scope)).toBe(
      'org:settings.org.jsonc'
    );
  });

  it('leaves a path outside the org folder alone', () => {
    expect(toOrgCoordinate('mattstack/teams/acme/packs/acme/x.md', scope)).toBe(
      'mattstack/teams/acme/packs/acme/x.md'
    );
    expect(toOrgCoordinate('mattstack/organic/x.md', scope)).toBe(
      'mattstack/organic/x.md'
    );
    expect(toOrgCoordinate('x', null)).toBe('x');
  });
});

describe('secret pathspecs', () => {
  const scope = { top: 'mattstack/org' };

  it('excludes both secret folders', () => {
    expect(secretExcludes(scope)).toEqual([
      ':(top,exclude,literal)mattstack/org/secrets',
      ':(top,exclude,literal)mattstack/org/admin-secrets',
    ]);
  });

  it('names both secret folders', () => {
    expect(secretPathspecs(scope)).toEqual([
      ':(top,literal)mattstack/org/secrets',
      ':(top,literal)mattstack/org/admin-secrets',
    ]);
  });
});

describe('mapDiffPaths', () => {
  const scope = { top: 'mattstack/org' };
  const base =
    'mattstack/org/packs/acme-base/attachments/review-common/SKILL.md';
  const settings = 'mattstack/org/settings.org.jsonc';

  it('maps each file header and leaves the body alone', () => {
    const diff = [
      `diff --git a/${base} b/${base}`,
      `--- a/${base}`,
      `+++ b/${base}`,
      '@@ -1 +1 @@',
      `-- a/${settings}`,
      `diff --git a/${settings} b/${settings}`,
      `--- a/${settings}`,
      `+++ b/${settings}`,
      '@@ -1 +1 @@',
      '+x',
      '',
    ].join('\n');

    expect(mapDiffPaths(diff, p => toOrgCoordinate(p, scope))).toBe(
      [
        'diff --git a/base:acme-base/attachments/review-common/SKILL.md b/base:acme-base/attachments/review-common/SKILL.md',
        '--- a/base:acme-base/attachments/review-common/SKILL.md',
        '+++ b/base:acme-base/attachments/review-common/SKILL.md',
        '@@ -1 +1 @@',
        `-- a/${settings}`,
        'diff --git a/org:settings.org.jsonc b/org:settings.org.jsonc',
        '--- a/org:settings.org.jsonc',
        '+++ b/org:settings.org.jsonc',
        '@@ -1 +1 @@',
        '+x',
        '',
      ].join('\n')
    );
  });

  it('maps the paths git quotes, keeping them quoted', () => {
    const diff = [
      'diff --git "a/mattstack/org/tab\\there.md" "b/mattstack/org/tab\\there.md"',
      '--- "a/mattstack/org/tab\\there.md"',
      '+++ "b/mattstack/org/tab\\there.md"',
      '@@ -1 +1 @@',
      '',
    ].join('\n');

    expect(mapDiffPaths(diff, p => toOrgCoordinate(p, scope))).toBe(
      [
        'diff --git "a/org:tab\\there.md" "b/org:tab\\there.md"',
        '--- "a/org:tab\\there.md"',
        '+++ "b/org:tab\\there.md"',
        '@@ -1 +1 @@',
        '',
      ].join('\n')
    );
  });

  it('maps a rename whose one side git quotes', () => {
    const diff = [
      'diff --git a/mattstack/org/plain.md "b/mattstack/org/say \\"hi\\".md"',
      'similarity index 100%',
      'rename from mattstack/org/plain.md',
      'rename to "mattstack/org/say \\"hi\\".md"',
      '',
    ].join('\n');

    expect(mapDiffPaths(diff, p => toOrgCoordinate(p, scope))).toBe(
      [
        'diff --git a/org:plain.md "b/org:say \\"hi\\".md"',
        'similarity index 100%',
        'rename from org:plain.md',
        'rename to "org:say \\"hi\\".md"',
        '',
      ].join('\n')
    );
  });

  it('maps the paths on a Binary files line', () => {
    const diff = [
      'diff --git a/mattstack/org/logo and more.png b/mattstack/org/logo and more.png',
      'new file mode 100644',
      'index 0000000..e69de29',
      'Binary files /dev/null and b/mattstack/org/logo and more.png differ',
      'diff --git a/mattstack/org/old.png b/mattstack/org/old.png',
      'index e69de29..1111111 100644',
      'Binary files a/mattstack/org/old.png and b/mattstack/org/old.png differ',
      '',
    ].join('\n');

    expect(mapDiffPaths(diff, p => toOrgCoordinate(p, scope))).toBe(
      [
        'diff --git a/org:logo and more.png b/org:logo and more.png',
        'new file mode 100644',
        'index 0000000..e69de29',
        'Binary files /dev/null and b/org:logo and more.png differ',
        'diff --git a/org:old.png b/org:old.png',
        'index e69de29..1111111 100644',
        'Binary files a/org:old.png and b/org:old.png differ',
        '',
      ].join('\n')
    );
  });

  it('splits a file pair whose path holds " b/"', () => {
    const odd = 'mattstack/org/a b/c.md';
    expect(
      mapDiffPaths(`diff --git a/${odd} b/${odd}`, p =>
        toOrgCoordinate(p, scope)
      )
    ).toBe('diff --git a/org:a b/c.md b/org:a b/c.md');
  });

  it('maps the rename lines of a moved file', () => {
    const from = 'mattstack/org/notes/old.md';
    const to = 'mattstack/org/notes/new.md';
    expect(
      mapDiffPaths(
        [
          `diff --git a/${from} b/${to}`,
          'similarity index 100%',
          `rename from ${from}`,
          `rename to ${to}`,
          '',
        ].join('\n'),
        p => toOrgCoordinate(p, scope)
      )
    ).toBe(
      [
        'diff --git a/org:notes/old.md b/org:notes/new.md',
        'similarity index 100%',
        'rename from org:notes/old.md',
        'rename to org:notes/new.md',
        '',
      ].join('\n')
    );
  });
});

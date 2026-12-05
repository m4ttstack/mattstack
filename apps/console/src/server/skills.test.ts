// @vitest-environment node
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  READ_TIMEOUT_MS,
  RtNotFoundError,
  RtTimeoutError,
  WRITE_TIMEOUT_MS,
} from './rt-bin';
import { CLASSIFY_TIMEOUT_MS, mountSkills, type ReadPackFile } from './skills';

const fakeRt = (result: { code: number; stdout: string; stderr: string }) => {
  const calls: string[][] = [];
  const run = vi.fn(async (argv: string[]) => {
    calls.push(argv);
    return result;
  });
  return { run, calls };
};

describe('skills packs route: packs no team owns', () => {
  const PACKS = {
    packs: [
      { name: 'widgets', dir: '/c', layout: 'flat', team: 'widgets' },
      { name: 'mattstack', dir: '/m', layout: 'grouped', team: null },
    ],
  };
  const names = async (res: Response) =>
    ((await res.json()) as typeof PACKS).packs.map(p => p.name);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows them only to the dev app', async () => {
    vi.stubEnv('MATTSTACK_FLAVOR', 'dev');
    const rt = fakeRt({ code: 0, stdout: JSON.stringify(PACKS), stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    expect(await names(await app.request('/api/skills/packs'))).toEqual([
      'widgets',
      'mattstack',
    ]);
  });

  it('hides them from the prod app and from an unlabelled process', async () => {
    for (const flavor of ['prod', '']) {
      vi.stubEnv('MATTSTACK_FLAVOR', flavor);
      const rt = fakeRt({ code: 0, stdout: JSON.stringify(PACKS), stderr: '' });
      const app = mountSkills(new Hono(), rt.run);

      expect(await names(await app.request('/api/skills/packs'))).toEqual([
        'widgets',
      ]);
    }
  });
});

describe('skills routes', () => {
  it('passes --json and the pack through to rt', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ pack: 'demo', verbs: [] }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/check?pack=demo');

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual([
      'skills',
      'check',
      '--pack',
      'demo',
      '--json',
    ]);
  });

  it('a usage error (exit 1, empty stdout) is 502 -- never a successful empty result', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt skills: no pack named "nope"',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/check?pack=nope');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('nope'),
    });
  });

  it('drift (exit 1 WITH a parseable payload) is 200', async () => {
    const payload = {
      pack: 'demo',
      packDir: '/p',
      verbs: [
        {
          name: 'watch-ci',
          status: 'stale',
          staleFiles: ['SKILL.md'],
          orphanFiles: [],
        },
      ],
    };
    const rt = fakeRt({ code: 1, stdout: JSON.stringify(payload), stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/check?pack=demo');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(payload);
  });

  it('round-trips a composition payload with binders, pipelines, and manifestPath intact', async () => {
    const payload = {
      pack: 'demo',
      packDir: '/p',
      manifestPath: '/repos/gitlab.com-acme-acme-dev/skills.jsonc',
      verbs: [
        {
          name: 'work',
          engine: 'work',
          engineRef: 'mattstack:work',
          plugin: 'mattstack',
          description: 'do work',
          public: true,
          sourcePath: '/steps/work/SKILL.md',
          artifactPath: '/p/skills/work',
          props: {
            work: [
              {
                name: 'tiering',
                merge: 'replace',
                contract: 'model-tiering@1',
                required: false,
                default: '',
                values: [
                  {
                    boundTo: 'mattstack:model-tiering',
                    layer: 'pack',
                    fillSourcePath: '/fills/model-tiering/SKILL.md',
                    fillVersion: '0.8.0',
                    registered: false,
                    inlined: true,
                  },
                ],
              },
            ],
          },
          includes: [],
        },
      ],
      fills: [
        {
          binding: 'demo:capture-evidence',
          provides: 'evidence-domain@1',
          sourcePath: '/fills/capture-evidence/SKILL.md',
          registered: false,
        },
      ],
      binders: [
        {
          ref: 'mattstack:stage-provision',
          verb: null,
          kind: 'stage',
          props: [
            { name: 'domain', boundTo: 'demo:work-provision', layer: 'pack' },
          ],
        },
      ],
      pipelines: { feature: ['mattstack:stage-provision'] },
    };
    const rt = fakeRt({ code: 0, stdout: JSON.stringify(payload), stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/composition?pack=demo');

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual([
      'skills',
      'composition',
      '--pack',
      'demo',
      '--json',
    ]);
    await expect(res.json()).resolves.toEqual(payload);
  });

  it('requires ?pack= on a pack-scoped route rather than falling through to rt with "undefined"', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/check');

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('returns 503, not an empty result, when rt cannot be found', async () => {
    const run = vi.fn(async () => {
      throw new RtNotFoundError(['/home/nobody/.local/bin/rt']);
    });
    const app = mountSkills(new Hono(), run);

    const res = await app.request('/api/skills/packs');

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('rt binary not found'),
    });
  });

  it('caches a repeat request for the same pack instead of re-spawning', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ pack: 'demo', packDir: '/p', rows: [] }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    await app.request('/api/skills/surface?pack=demo');
    await app.request('/api/skills/surface?pack=demo');

    expect(rt.run).toHaveBeenCalledTimes(1);
  });

  it('shares one spawn between concurrent requests for the same read', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const run = vi.fn(async () => {
      await gate;
      return {
        code: 0,
        stdout: JSON.stringify({ pack: 'demo', verbs: [] }),
        stderr: '',
      };
    });
    const app = mountSkills(new Hono(), run);

    const first = app.request('/api/skills/composition?pack=demo');
    const second = app.request('/api/skills/composition?pack=demo');
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(run).toHaveBeenCalledTimes(1);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
  });

  it('shares a read still in flight past the cache TTL instead of spawning again', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const run = vi.fn(async () => {
      await gate;
      return {
        code: 0,
        stdout: JSON.stringify({ pack: 'demo', verbs: [] }),
        stderr: '',
      };
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const app = mountSkills(new Hono(), run);

    const first = app.request('/api/skills/composition?pack=demo');
    now.mockReturnValue(60_000);
    const second = app.request('/api/skills/composition?pack=demo');
    release();
    await Promise.all([first, second]);
    now.mockRestore();

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('never serves an empty-output read from the cache', async () => {
    const rt = fakeRt({ code: 1, stdout: '', stderr: 'boom' });
    const app = mountSkills(new Hono(), rt.run);

    await app.request('/api/skills/composition?pack=demo');
    await app.request('/api/skills/composition?pack=demo');

    expect(rt.run).toHaveBeenCalledTimes(2);
  });

  it('answers a timed-out read with a JSON 502 naming the timeout, and never caches it', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(
        new RtTimeoutError(['skills', 'composition'], READ_TIMEOUT_MS)
      )
      .mockResolvedValue({
        code: 0,
        stdout: JSON.stringify({ pack: 'demo', verbs: [] }),
        stderr: '',
      });
    const app = mountSkills(new Hono(), run);

    const failed = await app.request('/api/skills/composition?pack=demo');
    expect(failed.status).toBe(502);
    await expect(failed.json()).resolves.toEqual({
      error: expect.stringContaining('took longer than 30s'),
    });

    const retried = await app.request('/api/skills/composition?pack=demo');
    expect(retried.status).toBe(200);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("holds a read open past its spawn timeout, past Bun's 10s idle drop", async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ pack: 'demo', verbs: [] }),
      stderr: '',
    });
    const timeout = vi.fn();
    const app = mountSkills(new Hono(), rt.run);

    await app.request('/api/skills/composition?pack=demo', {}, { timeout });

    expect(timeout).toHaveBeenCalledWith(
      expect.any(Request),
      READ_TIMEOUT_MS / 1000 + 10
    );
  });

  it('does not share a cache entry across different packs', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ pack: 'x', packDir: '/p', rows: [] }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    await app.request('/api/skills/surface?pack=demo');
    await app.request('/api/skills/surface?pack=mattstack');

    expect(rt.run).toHaveBeenCalledTimes(2);
  });

  it('previews a compiled verb body as raw content, not parsed JSON', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: '---\nname: "work"\n---\n\nbody text',
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/compile?pack=demo&verb=work');

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual([
      'skills',
      'compile',
      '--pack',
      'demo',
      '--verb',
      'work',
      '--preview',
    ]);
    await expect(res.json()).resolves.toEqual({
      content: '---\nname: "work"\n---\n\nbody text',
    });
  });

  it('a compile preview failure (exit 1, empty stdout) is 502', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt skills: verb "nope" not found in roster',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/compile?pack=demo&verb=nope');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('nope'),
    });
  });

  it('requires both ?pack= and ?verb= on the compile preview route', async () => {
    const rt = fakeRt({ code: 0, stdout: 'body', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/compile?pack=demo');

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });
});

const postSync = (app: Hono, pack?: string) =>
  app.request('/api/skills/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(pack === undefined ? {} : { pack }),
  });

const SYNC_REPORT = {
  ok: true,
  pack: 'demo',
  steps: [{ name: 'check', status: 'ran', detail: 'no drift' }],
  versions: {
    engine: { before: '0.17.3', after: '0.17.3' },
    pack: {
      source: '0.5.3',
      installedBefore: '0.5.2',
      installedAfter: '0.5.3',
    },
  },
  warnings: [],
  restartNeeded: true,
};

describe('skills sync route', () => {
  it('spawns rt skills sync --pack <x> --json and returns the report', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify(SYNC_REPORT),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postSync(app, 'demo');

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual(['skills', 'sync', '--pack', 'demo', '--json']);
    await expect(res.json()).resolves.toEqual(SYNC_REPORT);
  });

  it('a refusal (exit 1 WITH a parseable report) is 200 -- the payload carries ok: false', async () => {
    const refusal = {
      ...SYNC_REPORT,
      ok: false,
      restartNeeded: false,
      steps: [
        {
          name: 'recheck',
          status: 'refused',
          detail:
            'content drift survives recompile; take the agent path (mattstack:editing-skills)',
        },
      ],
    };
    const rt = fakeRt({ code: 1, stdout: JSON.stringify(refusal), stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postSync(app, 'demo');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(refusal);
  });

  it('a usage error (exit 1, empty stdout) is 502 with rt stderr', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt skills sync: no pack named "nope"',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postSync(app, 'nope');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('nope'),
    });
  });

  it('requires pack in the body', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postSync(app);

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('returns 503 when rt cannot be found', async () => {
    const run = vi.fn(async () => {
      throw new RtNotFoundError(['/home/nobody/.local/bin/rt']);
    });
    const app = mountSkills(new Hono(), run);

    const res = await postSync(app, 'demo');

    expect(res.status).toBe(503);
  });

  it("invalidates this pack's cached reads: a check after sync re-spawns rt", async () => {
    const checkStdout = JSON.stringify({
      pack: 'demo',
      packDir: '/p',
      verbs: [],
    });
    const calls: string[][] = [];
    const run = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      if (argv[1] === 'sync')
        return { code: 0, stdout: JSON.stringify(SYNC_REPORT), stderr: '' };
      return { code: 0, stdout: checkStdout, stderr: '' };
    });
    const app = mountSkills(new Hono(), run);

    await app.request('/api/skills/check?pack=demo');
    await postSync(app, 'demo');
    await app.request('/api/skills/check?pack=demo');

    const checkCalls = calls.filter(argv => argv[1] === 'check');
    expect(checkCalls).toHaveLength(2);
  });

  it('never serves sync itself from the cache: two posts spawn twice', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify(SYNC_REPORT),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    await postSync(app, 'demo');
    await postSync(app, 'demo');

    const syncCalls = rt.calls.filter(argv => argv[1] === 'sync');
    expect(syncCalls).toHaveLength(2);
  });
});

const PACK_DIR = '/Users/matt/.mattstack/orgs/demo/mattstack/packs/demo';
const REPO_ROOT = '/Users/matt/.mattstack/orgs/demo';

const PACKS_STDOUT = JSON.stringify({
  packs: [
    { name: 'demo', dir: PACK_DIR, layout: 'grouped' },
    { name: 'other', dir: '/elsewhere/other', layout: 'flat' },
  ],
});

const US = '\x1f';
const RS = '\x1e';

function gitLogStdout(count: number): string {
  let out = '';
  for (let i = 0; i < count; i += 1) {
    const sha = String(i).padStart(40, '0');
    out +=
      RS +
      [
        sha,
        sha.slice(0, 7),
        '2026-08-21T21:47:31-05:00',
        'M',
        `commit ${i}`,
      ].join(US) +
      US +
      '\n\nPACK.md\n';
  }
  return out;
}

type GitResult = { code: number; stdout: string; stderr: string };

function fakeGit(handler: (argv: string[]) => GitResult) {
  const calls: string[][] = [];
  const run = vi.fn(async (argv: string[]) => {
    calls.push(argv);
    return handler(argv);
  });
  return { run, calls };
}

/** rev-parse answers with the repo root, status with a clean tree, log with
    `count` commits. */
function defaultGit(count: number) {
  return fakeGit(argv => {
    if (argv.includes('rev-parse'))
      return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
    if (argv.includes('status')) return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: gitLogStdout(count), stderr: '' };
  });
}

/** No plugin manifest, so no test reads the developer's real pack -- PACK_DIR
    is the live path and the default reader would answer from it. */
const noManifest: ReadPackFile = () =>
  Promise.reject(new Error('ENOENT: no such file'));

function mountGit(
  runRt: Parameters<typeof mountSkills>[1],
  runGit: Parameters<typeof mountSkills>[2],
  readPackFile: ReadPackFile = noManifest,
  realpath?: Parameters<typeof mountSkills>[4]
) {
  return mountSkills(new Hono(), runRt, runGit, readPackFile, realpath);
}

describe('skills history route', () => {
  it('runs git inside the pack dir rt reported, bounded, scoped to the pack', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(2);
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');

    expect(res.status).toBe(200);
    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(0, 3)).toEqual(['-C', PACK_DIR, 'log']);
    expect(log).toContain('--max-count=21');
    expect(log?.slice(-2)).toEqual(['--', '.']);
  });

  it('reports the repo root separately -- the pack is not the repo', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const app = mountGit(rt.run, defaultGit(1).run);

    const res = await app.request('/api/skills/history?pack=demo');

    await expect(res.json()).resolves.toMatchObject({
      packDir: PACK_DIR,
      repoRoot: REPO_ROOT,
      scope: '.',
      verb: null,
      limit: 20,
      truncated: false,
      commits: [
        expect.objectContaining({
          shortSha: '0000000',
          subject: 'commit 0',
          files: ['PACK.md'],
        }),
      ],
    });
  });

  it('scopes the pathspec to one verb when asked', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(1);
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo&verb=review');

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-2)).toEqual(['--', 'skills/review']);
    await expect(res.json()).resolves.toMatchObject({
      verb: 'review',
      scope: 'skills/review',
    });
  });

  it("scopes the log to a block's own files when given their pack paths", async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(1);
    const app = mountGit(rt.run, git.run);

    const res = await app.request(
      '/api/skills/history?pack=demo&verb=ship&path=attachments%2Flint%2Fa.md&path=attachments%2Flint%2Fb.md'
    );

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-3)).toEqual([
      '--',
      ':(literal)attachments/lint/a.md',
      ':(literal)attachments/lint/b.md',
    ]);
    await expect(res.json()).resolves.toMatchObject({
      verb: 'ship',
      scope: 'attachments/lint/a.md attachments/lint/b.md',
    });
  });

  it.each([
    '..%2Fsecrets.md',
    '%2Fetc%2Fpasswd',
    '%3A(glob)*',
    'a%2F..%2F..%2Fb',
  ])(
    'refuses a block path that is not plainly inside the pack (%s), and spawns no git',
    async path => {
      const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
      const git = defaultGit(1);
      const app = mountGit(rt.run, git.run);

      const res = await app.request(
        `/api/skills/history?pack=demo&verb=ship&path=${path}`
      );

      expect(res.status).toBe(400);
      expect(git.run).not.toHaveBeenCalled();
    }
  );

  it('refuses a verb that would walk out of the pack, and spawns no git', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(1);
    const app = mountGit(rt.run, git.run);

    const res = await app.request(
      '/api/skills/history?pack=demo&verb=..%2F..%2Fetc'
    );

    expect(res.status).toBe(400);
    expect(git.run).not.toHaveBeenCalled();
  });

  it('answers a pack rt does not list with 404, not an empty timeline', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(1);
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=nope');

    expect(res.status).toBe(404);
    expect(git.run).not.toHaveBeenCalled();
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('nope'),
    });
  });

  it('marks the timeline truncated by looking one past the bound', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const app = mountGit(rt.run, defaultGit(4).run);

    const res = await app.request('/api/skills/history?pack=demo&limit=3');
    const body = (await res.json()) as { truncated: boolean; commits: [] };

    expect(body.truncated).toBe(true);
    expect(body.commits).toHaveLength(3);
  });

  it('leaves the timeline untruncated when the repo holds no more', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const app = mountGit(rt.run, defaultGit(3).run);

    const res = await app.request('/api/skills/history?pack=demo&limit=3');
    const body = (await res.json()) as { truncated: boolean; commits: [] };

    expect(body.truncated).toBe(false);
    expect(body.commits).toHaveLength(3);
  });

  it('clamps a limit past the ceiling and reports the bound it applied', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(1);
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo&limit=99999');

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log).toContain('--max-count=101');
    await expect(res.json()).resolves.toMatchObject({ limit: 100 });
  });

  it('falls back to the default bound for a limit that is not a number', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(1);
    const app = mountGit(rt.run, git.run);

    await app.request('/api/skills/history?pack=demo&limit=all');

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log).toContain('--max-count=21');
  });

  it('surfaces a pack dir that is not in a repo as 502, and runs no log', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(() => ({
      code: 128,
      stdout: '',
      stderr: 'fatal: not a git repository',
    }));
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('not a git repository'),
    });
    expect(git.calls.some(argv => argv.includes('log'))).toBe(false);
  });

  it('surfaces a failed log as 502 carrying git own message', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(argv =>
      argv.includes('rev-parse')
        ? { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' }
        : {
            code: 128,
            stdout: '',
            stderr: "fatal: bad revision 'HEAD'",
          }
    );
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('bad revision'),
    });
  });

  it('requires ?pack= rather than logging whatever pack comes first', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = defaultGit(1);
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history');

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
    expect(git.run).not.toHaveBeenCalled();
  });
});

describe('skills history route: runtime facts', () => {
  it('reports the working tree separately from the commits, scoped the same way', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
      if (argv.includes('status'))
        return {
          code: 0,
          stdout:
            ' M mattstack/packs/demo/skills/review/SKILL.md\n' +
            '?? mattstack/packs/demo/skills/review/scripts/new.sh\n',
          stderr: '',
        };
      return { code: 0, stdout: gitLogStdout(1), stderr: '' };
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo&verb=review');

    const status = git.calls.find(argv => argv.includes('status'));
    expect(status?.slice(0, 3)).toEqual(['-C', PACK_DIR, 'status']);
    expect(status?.slice(-2)).toEqual(['--', 'skills/review']);
    await expect(res.json()).resolves.toMatchObject({
      runtime: {
        dirtyFiles: [
          'mattstack/packs/demo/skills/review/SKILL.md',
          'mattstack/packs/demo/skills/review/scripts/new.sh',
        ],
        moreDirtyFiles: false,
      },
    });
  });

  it('reads a rename as its destination, the name a seam could match', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
      if (argv.includes('status'))
        return {
          code: 0,
          stdout: 'R  old/SKILL.md -> new/SKILL.md\n',
          stderr: '',
        };
      return { code: 0, stdout: gitLogStdout(1), stderr: '' };
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');

    await expect(res.json()).resolves.toMatchObject({
      runtime: { dirtyFiles: ['new/SKILL.md'] },
    });
  });

  it('answers an unmeasured working tree with null, never with clean', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
      if (argv.includes('status'))
        return { code: 128, stdout: '', stderr: 'fatal: index lock' };
      return { code: 0, stdout: gitLogStdout(1), stderr: '' };
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      runtime: { dirtyFiles: null },
    });
  });

  it("names the version the pack's own plugin manifest declares", async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const read: ReadPackFile = vi.fn(async () =>
      JSON.stringify({ version: '0.4.11' })
    );
    const app = mountGit(rt.run, defaultGit(1).run, read);

    const res = await app.request('/api/skills/history?pack=demo');

    expect(read).toHaveBeenCalledWith(`${PACK_DIR}/.claude-plugin/plugin.json`);
    await expect(res.json()).resolves.toMatchObject({
      runtime: { packVersion: '0.4.11' },
    });
  });

  it('answers a pack with no plugin manifest with null, and still serves the timeline', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const app = mountGit(rt.run, defaultGit(2).run);

    const res = await app.request('/api/skills/history?pack=demo');
    const body = (await res.json()) as {
      commits: unknown[];
      runtime: { packVersion: string | null };
    };

    expect(res.status).toBe(200);
    expect(body.commits).toHaveLength(2);
    expect(body.runtime.packVersion).toBeNull();
  });

  it('caps the dirty list and says there are more', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const many = Array.from({ length: 25 }, (_, i) => ` M f${i}.md`).join('\n');
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
      if (argv.includes('status')) return { code: 0, stdout: many, stderr: '' };
      return { code: 0, stdout: gitLogStdout(1), stderr: '' };
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');
    const body = (await res.json()) as {
      runtime: { dirtyFiles: string[]; moreDirtyFiles: boolean };
    };

    expect(body.runtime.dirtyFiles).toHaveLength(20);
    expect(body.runtime.moreDirtyFiles).toBe(true);
  });
});

const DIFF_STDOUT = `diff --git a/attachments/watch-ci-domain/SKILL.md b/attachments/watch-ci-domain/SKILL.md
--- a/attachments/watch-ci-domain/SKILL.md
+++ b/attachments/watch-ci-domain/SKILL.md
@@ -20,3 +20,3 @@ context
 unchanged
-old
+new
`;

function diffGit(stdout = DIFF_STDOUT) {
  return fakeGit(argv =>
    argv.includes('rev-parse')
      ? { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' }
      : { code: 0, stdout, stderr: '' }
  );
}

describe('skills history route: version-only commits', () => {
  const sha = (i: number) => String(i).padStart(40, '0');

  function classifyingRt(
    classify: (argv: string[]) => Promise<{
      code: number;
      stdout: string;
      stderr: string;
    }>
  ) {
    const calls: string[][] = [];
    const run = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      if (argv[1] === 'history-classify') return classify(argv);
      return { code: 0, stdout: PACKS_STDOUT, stderr: '' };
    });
    return { run, calls };
  }

  it('history marks version-only commits from rt', async () => {
    const rt = classifyingRt(async () => ({
      code: 0,
      stdout: JSON.stringify({ versionOnly: [sha(0), sha(2)] }),
      stderr: '',
    }));
    const app = mountGit(rt.run, defaultGit(3).run);

    const res = await app.request('/api/skills/history?pack=demo');

    expect(res.status).toBe(200);
    const classify = rt.calls.find(argv => argv[1] === 'history-classify');
    expect(classify).toEqual([
      'skills',
      'history-classify',
      '--repo-dir',
      REPO_ROOT,
      '--sha',
      sha(0),
      '--sha',
      sha(1),
      '--sha',
      sha(2),
      '--json',
    ]);
    const body = (await res.json()) as {
      commits: { sha: string; versionOnly: boolean }[];
    };
    expect(body.commits.map(c => [c.sha, c.versionOnly])).toEqual([
      [sha(0), true],
      [sha(1), false],
      [sha(2), true],
    ]);
  });

  it('history still answers when the classifier fails', async () => {
    const failures: (() => Promise<{
      code: number;
      stdout: string;
      stderr: string;
    }>)[] = [
      async () => ({ code: 1, stdout: '', stderr: 'unknown verb' }),
      async () => ({ code: 0, stdout: 'not json', stderr: '' }),
      async () => ({ code: 0, stdout: '{"versionOnly":"all"}', stderr: '' }),
      async () => {
        throw new RtTimeoutError(['skills', 'history-classify'], 1000);
      },
      async () => {
        throw new RtNotFoundError(['/nowhere/rt']);
      },
    ];
    for (const failure of failures) {
      const app = mountGit(classifyingRt(failure).run, defaultGit(2).run);

      const res = await app.request('/api/skills/history?pack=demo');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        commits: { versionOnly: boolean }[];
      };
      expect(body.commits.map(c => c.versionOnly)).toEqual([false, false]);
    }
  });

  it('bounds the classifier and skips it when there is no commit', async () => {
    const rt = classifyingRt(async () => ({
      code: 0,
      stdout: JSON.stringify({ versionOnly: [] }),
      stderr: '',
    }));

    await mountGit(rt.run, defaultGit(1).run).request(
      '/api/skills/history?pack=demo'
    );
    expect(rt.run).toHaveBeenCalledWith(
      expect.arrayContaining(['history-classify']),
      { timeoutMs: CLASSIFY_TIMEOUT_MS }
    );

    rt.calls.length = 0;
    await mountGit(rt.run, defaultGit(0).run).request(
      '/api/skills/history?pack=demo'
    );
    expect(rt.calls.some(argv => argv[1] === 'history-classify')).toBe(false);
  });
});

describe('skills diff route', () => {
  it('diffs inside the pack dir rt reported, with pack-relative paths', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = diffGit();
    const app = mountGit(rt.run, git.run);

    const res = await app.request(
      '/api/skills/diff?pack=demo&from=17f8273&to=ed24bc4'
    );

    expect(res.status).toBe(200);
    const diff = git.calls.find(argv => argv.includes('diff'));
    expect(diff?.slice(0, 3)).toEqual(['-C', PACK_DIR, 'diff']);
    // Without `--relative` git prints repo-root paths, which no seam's
    // plugin-relative `path` can ever equal.
    expect(diff).toContain('--relative');
    expect(diff).toContain('17f8273..ed24bc4');
    expect(diff?.slice(-2)).toEqual(['--', '.']);
  });

  it('returns the diff text and the two shas it was taken between', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const app = mountGit(rt.run, diffGit().run);

    const res = await app.request(
      '/api/skills/diff?pack=demo&from=17f8273&to=ed24bc4'
    );

    await expect(res.json()).resolves.toMatchObject({
      pack: 'demo',
      packDir: PACK_DIR,
      repoRoot: REPO_ROOT,
      scope: '.',
      from: '17f8273',
      to: 'ed24bc4',
      truncated: false,
      diff: DIFF_STDOUT,
    });
  });

  it.each([
    ['HEAD', 'a revision that is not an object name'],
    ['ed24bc4..HEAD', 'a range smuggled into one parameter'],
    ['../../etc', 'a path'],
    ['ED24BC4', 'uppercase, which git would not resolve as this object'],
    ['ed24bc', 'shorter than any sha the log lists'],
  ])('refuses %s (%s) and spawns no git', async sha => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = diffGit();
    const app = mountGit(rt.run, git.run);

    const res = await app.request(
      `/api/skills/diff?pack=demo&from=${encodeURIComponent(sha)}&to=ed24bc4`
    );

    expect(res.status).toBe(400);
    expect(git.run).not.toHaveBeenCalled();
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('requires both ends of the comparison', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = diffGit();
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/diff?pack=demo&to=ed24bc4');

    expect(res.status).toBe(400);
    expect(git.run).not.toHaveBeenCalled();
  });

  it('takes the pack dir from rt, never from the request', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = diffGit();
    const app = mountGit(rt.run, git.run);

    const res = await app.request(
      '/api/skills/diff?pack=nope&from=17f8273&to=ed24bc4'
    );

    expect(res.status).toBe(404);
    expect(git.run).not.toHaveBeenCalled();
  });

  it('cuts an oversized diff at a line boundary and says it did', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const huge = `${'+padding line\n'.repeat(40_000)}@@ -1 +1 @@\n`;
    const app = mountGit(rt.run, diffGit(huge).run);

    const res = await app.request(
      '/api/skills/diff?pack=demo&from=17f8273&to=ed24bc4'
    );
    const body = (await res.json()) as { diff: string; truncated: boolean };

    expect(body.truncated).toBe(true);
    expect(body.diff.length).toBeLessThan(huge.length);
    // A cut mid-line could leave a half-written `@@` header that a parser
    // would read as a real hunk.
    expect(body.diff.endsWith('\n')).toBe(true);
  });

  it('surfaces a failed diff as 502 carrying git own message', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(argv =>
      argv.includes('rev-parse')
        ? { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' }
        : {
            code: 128,
            stdout: '',
            stderr: 'fatal: bad object 0000000',
          }
    );
    const app = mountGit(rt.run, git.run);

    const res = await app.request(
      '/api/skills/diff?pack=demo&from=0000000&to=ed24bc4'
    );

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('bad object'),
    });
  });
});

const ACME_REPO = '/o/acme';
const ACME_PACK_DIR = `${ACME_REPO}/mattstack/teams/acme/packs/acme`;
const ACME_BASE_ROOT = `${ACME_REPO}/mattstack/org/packs/acme-base`;
const ACME_BASE_FILL = `${ACME_BASE_ROOT}/attachments/plan-policy/SKILL.md`;
const ACME_BASE_TOP = 'mattstack/org/packs/acme-base/attachments/plan-policy';
const ACME_BASE_FILE = `${ACME_BASE_TOP}/SKILL.md`;
const ACME_BASE_COORD = 'base:acme-base/attachments/plan-policy/SKILL.md';

const ACME_PACKS = JSON.stringify({
  packs: [{ name: 'acme', dir: ACME_PACK_DIR, layout: 'grouped' }],
});

function acmeComposition(values: Record<string, unknown>[]) {
  return JSON.stringify({
    pack: 'acme',
    packDir: ACME_PACK_DIR,
    verbs: [{ name: 'plan', props: { plan: [{ name: 'domain', values }] } }],
    fills: [],
  });
}

const BASE_VALUE = {
  boundTo: 'acme-base:plan-policy',
  fillSourcePath: ACME_BASE_FILL,
  origin: 'base',
  base: 'acme-base',
};

function acmeRt(composition = acmeComposition([BASE_VALUE])) {
  return fakeRtHandler(argv =>
    argv.includes('composition')
      ? { code: 0, stdout: composition, stderr: '' }
      : { code: 0, stdout: ACME_PACKS, stderr: '' }
  );
}

const sameRealpath = async (path: string) => path;

function acmeLog(files: string[]): string {
  const sha = 'a'.repeat(40);
  return (
    RS +
    [sha, sha.slice(0, 7), '2026-08-21T21:47:31-05:00', 'M', 'base edit'].join(
      US
    ) +
    US +
    `\n\n${files.join('\n')}\n`
  );
}

function acmeGit(
  over: {
    log?: string;
    status?: string;
    packDiff?: string;
    baseDiff?: string;
  } = {}
) {
  return fakeGit(argv => {
    if (argv.includes('rev-parse'))
      return { code: 0, stdout: `${ACME_REPO}\n`, stderr: '' };
    if (argv.includes('status'))
      return { code: 0, stdout: over.status ?? '', stderr: '' };
    if (argv.includes('log'))
      return { code: 0, stdout: over.log ?? acmeLog([]), stderr: '' };
    return {
      code: 0,
      stdout: argv.includes('--relative')
        ? (over.packDiff ?? '')
        : (over.baseDiff ?? ''),
      stderr: '',
    };
  });
}

describe('skills history route: org base fills', () => {
  it('follows a verb into the base fill dirs it binds, and names them in the base coordinate', async () => {
    const git = acmeGit({
      log: acmeLog([
        ACME_BASE_FILE,
        'mattstack/teams/acme/packs/acme/skills/plan/SKILL.md',
      ]),
    });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request('/api/skills/history?pack=acme&verb=plan');

    expect(res.status).toBe(200);
    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-3)).toEqual([
      '--',
      'skills/plan',
      `:(top,literal)${ACME_BASE_TOP}`,
    ]);
    const body = (await res.json()) as { commits: { files: string[] }[] };
    expect(body.commits[0].files).toEqual([
      ACME_BASE_COORD,
      'mattstack/teams/acme/packs/acme/skills/plan/SKILL.md',
    ]);
  });

  it('names the base pathspecs it added, and none when it added none', async () => {
    const scoped = mountGit(
      acmeRt().run,
      acmeGit().run,
      noManifest,
      sameRealpath
    );
    const plain = mountGit(
      acmeRt(acmeComposition([])).run,
      acmeGit().run,
      noManifest,
      sameRealpath
    );

    const withBase = await scoped.request(
      '/api/skills/history?pack=acme&verb=plan'
    );
    const without = await plain.request(
      '/api/skills/history?pack=acme&verb=plan'
    );

    await expect(withBase.json()).resolves.toMatchObject({
      scope: 'skills/plan',
      basePathspecs: [`:(top,literal)${ACME_BASE_TOP}`],
    });
    expect(await without.json()).not.toHaveProperty('basePathspecs');
  });

  it('carries the base pathspec into git status and rewrites a dirty base file', async () => {
    const git = acmeGit({ status: ` M ${ACME_BASE_FILE}\n` });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request('/api/skills/history?pack=acme&verb=plan');

    const status = git.calls.find(argv => argv.includes('status'));
    expect(status?.slice(-3)).toEqual([
      '--',
      'skills/plan',
      `:(top,literal)${ACME_BASE_TOP}`,
    ]);
    await expect(res.json()).resolves.toMatchObject({
      runtime: { dirtyFiles: [ACME_BASE_COORD] },
    });
  });

  it('adds no base scope for a team-pack copy of a base fill', async () => {
    const copy = {
      ...BASE_VALUE,
      fillSourcePath: `${ACME_PACK_DIR}/attachments/plan-policy/SKILL.md`,
    };
    const git = acmeGit();
    const app = mountGit(
      acmeRt(acmeComposition([copy])).run,
      git.run,
      noManifest,
      sameRealpath
    );

    await app.request('/api/skills/history?pack=acme&verb=plan');

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-2)).toEqual(['--', 'skills/plan']);
  });

  it('serves the pack history alone when the composition does not parse', async () => {
    const git = acmeGit();
    const app = mountGit(
      acmeRt('not json').run,
      git.run,
      noManifest,
      sameRealpath
    );

    const res = await app.request('/api/skills/history?pack=acme&verb=plan');

    expect(res.status).toBe(200);
    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-2)).toEqual(['--', 'skills/plan']);
  });

  it('serves the pack history alone when the composition read throws', async () => {
    const rt = fakeRtHandler(argv => {
      if (argv.includes('composition')) throw new Error('rt crashed');
      return { code: 0, stdout: ACME_PACKS, stderr: '' };
    });
    const git = acmeGit();
    const app = mountGit(rt.run, git.run, noManifest, sameRealpath);

    const res = await app.request('/api/skills/history?pack=acme&verb=plan');

    expect(res.status).toBe(200);
  });
});

const ACME_ORG = `${ACME_REPO}/mattstack/org`;
const ACME_ORG_SPEC = ':(top,literal)mattstack/org';
const REVIEW_COMMON =
  'mattstack/org/packs/acme-base/attachments/review-common/SKILL.md';
const REVIEW_COMMON_COORD = 'base:acme-base/attachments/review-common/SKILL.md';

/** Resolves every path except the org folder: a pack with no org beside it. */
const noOrgRealpath = async (path: string) => {
  if (path === ACME_ORG) throw new Error('ENOENT');
  return path;
};

describe('skills history route: the org folder', () => {
  it('widens the unfiltered pack view to the org folder', async () => {
    const git = acmeGit();
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request('/api/skills/history?pack=acme');

    expect(res.status).toBe(200);
    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-3)).toEqual(['--', '.', ACME_ORG_SPEC]);
    await expect(res.json()).resolves.toMatchObject({
      basePathspecs: [ACME_ORG_SPEC],
    });
  });

  it('reads no composition when the org folder covers the base fills', async () => {
    const rt = acmeRt();
    const app = mountGit(rt.run, acmeGit().run, noManifest, sameRealpath);

    await app.request('/api/skills/history?pack=acme');

    expect(rt.calls.some(argv => argv.includes('composition'))).toBe(false);
  });

  it('lists an org-only commit in a team that binds no base fill', async () => {
    const git = acmeGit({
      log: acmeLog([REVIEW_COMMON, 'mattstack/org/settings.org.jsonc']),
    });
    const app = mountGit(
      acmeRt(acmeComposition([])).run,
      git.run,
      noManifest,
      sameRealpath
    );

    const res = await app.request('/api/skills/history?pack=acme');

    const body = (await res.json()) as { commits: { files: string[] }[] };
    expect(body.commits[0].files).toEqual([
      REVIEW_COMMON_COORD,
      'org:settings.org.jsonc',
    ]);
  });

  it('keeps a verb view narrow', async () => {
    const git = acmeGit();
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    await app.request('/api/skills/history?pack=acme&verb=plan');

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-3)).toEqual([
      '--',
      'skills/plan',
      `:(top,literal)${ACME_BASE_TOP}`,
    ]);
  });

  it('adds nothing for a pack with no org folder beside it', async () => {
    const git = acmeGit();
    const app = mountGit(
      acmeRt(acmeComposition([])).run,
      git.run,
      noManifest,
      noOrgRealpath
    );

    const res = await app.request('/api/skills/history?pack=acme');

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-2)).toEqual(['--', '.']);
    expect(await res.json()).not.toHaveProperty('basePathspecs');
  });

  it('keeps the bound base fill folders for a whole pack with no org folder', async () => {
    const git = acmeGit();
    const app = mountGit(acmeRt().run, git.run, noManifest, noOrgRealpath);

    const res = await app.request('/api/skills/history?pack=acme');

    const log = git.calls.find(argv => argv.includes('log'));
    expect(log?.slice(-3)).toEqual([
      '--',
      '.',
      `:(top,literal)${ACME_BASE_TOP}`,
    ]);
    await expect(res.json()).resolves.toMatchObject({
      basePathspecs: [`:(top,literal)${ACME_BASE_TOP}`],
    });
  });

  it('carries the org folder into git status and names a dirty org file', async () => {
    const git = acmeGit({ status: ' M mattstack/org/settings.org.jsonc\n' });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request('/api/skills/history?pack=acme');

    const status = git.calls.find(argv => argv.includes('status'));
    expect(status?.slice(-3)).toEqual(['--', '.', ACME_ORG_SPEC]);
    await expect(res.json()).resolves.toMatchObject({
      runtime: { dirtyFiles: ['org:settings.org.jsonc'] },
    });
  });
});

const ACME_PACK_DIFF = `diff --git a/skills/plan/SKILL.md b/skills/plan/SKILL.md
--- a/skills/plan/SKILL.md
+++ b/skills/plan/SKILL.md
@@ -1 +1 @@
-old
+new
`;

const ACME_BASE_DIFF = `diff --git a/${ACME_BASE_FILE} b/${ACME_BASE_FILE}
index 1111111..2222222 100644
--- a/${ACME_BASE_FILE}
+++ b/${ACME_BASE_FILE}
@@ -3,1 +3,2 @@ heading
 keep
+added
`;

describe('skills diff route: org base fills', () => {
  it('diffs the base fill dirs in a second call at repo paths, rewritten to the base coordinate', async () => {
    const git = acmeGit({ packDiff: ACME_PACK_DIFF, baseDiff: ACME_BASE_DIFF });
    const app = mountGit(acmeRt().run, git.run, noManifest, noOrgRealpath);

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=17f8273&to=ed24bc4'
    );

    const diffs = git.calls.filter(argv => argv.includes('diff'));
    expect(diffs).toHaveLength(2);
    expect(diffs[1]).toEqual([
      '-C',
      ACME_PACK_DIR,
      'diff',
      '--no-color',
      '17f8273..ed24bc4',
      '--',
      `:(top,literal)${ACME_BASE_TOP}`,
    ]);
    const body = (await res.json()) as { diff: string; baseDiff: string };
    expect(body.diff).toBe(ACME_PACK_DIFF);
    expect(body.baseDiff)
      .toBe(`diff --git a/${ACME_BASE_COORD} b/${ACME_BASE_COORD}
index 1111111..2222222 100644
--- a/${ACME_BASE_COORD}
+++ b/${ACME_BASE_COORD}
@@ -3,1 +3,2 @@ heading
 keep
+added
`);
  });

  it('serves the pack diff alone when the base diff fails', async () => {
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${ACME_REPO}\n`, stderr: '' };
      return argv.includes('--relative')
        ? { code: 0, stdout: ACME_PACK_DIFF, stderr: '' }
        : { code: 128, stdout: '', stderr: 'fatal: bad object' };
    });
    const app = mountGit(acmeRt().run, git.run, noManifest, noOrgRealpath);

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=17f8273&to=ed24bc4'
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ diff: ACME_PACK_DIFF, truncated: false });
    expect(body).not.toHaveProperty('baseDiff');
    expect(body).not.toHaveProperty('basePathspecs');
  });

  it('names the base pathspecs it diffed', async () => {
    const git = acmeGit({ packDiff: ACME_PACK_DIFF, baseDiff: ACME_BASE_DIFF });
    const app = mountGit(acmeRt().run, git.run, noManifest, noOrgRealpath);

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=17f8273&to=ed24bc4'
    );

    await expect(res.json()).resolves.toMatchObject({
      basePathspecs: [`:(top,literal)${ACME_BASE_TOP}`],
    });
  });

  it('runs no second diff and carries no baseDiff key without base scopes', async () => {
    const git = acmeGit({ packDiff: ACME_PACK_DIFF });
    const app = mountGit(
      acmeRt(acmeComposition([])).run,
      git.run,
      noManifest,
      noOrgRealpath
    );

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=17f8273&to=ed24bc4'
    );

    expect(git.calls.filter(argv => argv.includes('diff'))).toHaveLength(1);
    expect(await res.json()).not.toHaveProperty('baseDiff');
  });

  it('shares the byte cap: the base diff gets what the pack diff left', async () => {
    const huge = `${'+padding line\n'.repeat(40_000)}`;
    const git = acmeGit({ packDiff: huge, baseDiff: ACME_BASE_DIFF });
    const app = mountGit(acmeRt().run, git.run, noManifest, noOrgRealpath);

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=17f8273&to=ed24bc4'
    );
    const body = (await res.json()) as {
      diff: string;
      baseDiff: string;
      truncated: boolean;
    };

    expect(body.truncated).toBe(true);
    expect(body.diff.length + body.baseDiff.length).toBeLessThanOrEqual(
      400_000
    );
    expect(body.baseDiff).toBe('');
  });

  it('marks the diff truncated when only the base diff was cut', async () => {
    const pack = `${'+p\n'.repeat(10)}`;
    const base = `${ACME_BASE_DIFF}${'+padding line\n'.repeat(40_000)}`;
    const git = acmeGit({ packDiff: pack, baseDiff: base });
    const app = mountGit(acmeRt().run, git.run, noManifest, noOrgRealpath);

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=17f8273&to=ed24bc4'
    );
    const body = (await res.json()) as {
      diff: string;
      baseDiff: string;
      truncated: boolean;
    };

    expect(body.truncated).toBe(true);
    expect(body.diff).toBe(pack);
    expect(body.baseDiff.startsWith(`diff --git a/${ACME_BASE_COORD}`)).toBe(
      true
    );
    expect(body.baseDiff.endsWith('\n')).toBe(true);
    expect(body.diff.length + body.baseDiff.length).toBeLessThanOrEqual(
      400_000
    );
  });
});

const ORG_DIFF = `diff --git a/${REVIEW_COMMON} b/${REVIEW_COMMON}
--- a/${REVIEW_COMMON}
+++ b/${REVIEW_COMMON}
@@ -1 +1,2 @@
 keep
+Review as the engineer who will own this code.
`;

/** The pack diff for `--relative`, secret names for `--name-only`, the org
    diff otherwise. A git that ignored the secret excludes would leak
    `SECRET-VALUE`, so the org diff carries it unless they were passed. */
function orgGit(over: { orgCode?: number; namesCode?: number } = {}) {
  return fakeGit(argv => {
    if (argv.includes('rev-parse'))
      return { code: 0, stdout: `${ACME_REPO}\n`, stderr: '' };
    if (argv.includes('ls-files')) return { code: 0, stdout: '', stderr: '' };
    if (argv.includes('--relative'))
      return { code: 0, stdout: ACME_PACK_DIFF, stderr: '' };
    if (argv.includes('--name-status'))
      return over.namesCode
        ? { code: over.namesCode, stdout: '', stderr: 'fatal' }
        : {
            code: 0,
            stdout:
              'M\0mattstack/org/secrets/rt.json\0A\0mattstack/org/admin-secrets/ré.json\0',
            stderr: '',
          };
    if (over.orgCode)
      return { code: over.orgCode, stdout: '', stderr: 'fatal' };
    const leak = argv.some(arg => arg.startsWith(':(top,exclude,literal)'))
      ? ''
      : '+SECRET-VALUE\n';
    return { code: 0, stdout: ORG_DIFF + leak, stderr: '' };
  });
}

const ORG_DIFF_SPECS = [
  '--',
  ACME_ORG_SPEC,
  ':(top,exclude,literal)mattstack/org/secrets',
  ':(top,exclude,literal)mattstack/org/admin-secrets',
];
const SECRETS = ['org:secrets/rt.json', 'org:admin-secrets/ré.json'];
const SECRET_STATUS = {
  'org:secrets/rt.json': 'modified',
  'org:admin-secrets/ré.json': 'added',
};
const SECRET_SPECS = [
  '--',
  ':(top,literal)mattstack/org/secrets',
  ':(top,literal)mattstack/org/admin-secrets',
];

describe('skills diff route: the org folder', () => {
  const RANGE_URL = '/api/skills/diff?pack=acme&from=17f8273&to=ed24bc4';

  it('diffs the org folder without its secrets, in the org coordinates', async () => {
    const git = orgGit();
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request(RANGE_URL);

    expect(res.status).toBe(200);
    const org = git.calls.find(
      argv =>
        argv.includes('diff') &&
        !argv.includes('--relative') &&
        !argv.includes('--name-status')
    );
    expect(org?.slice(-4)).toEqual(ORG_DIFF_SPECS);
    expect(org?.slice(2, 4)).toEqual(['-c', 'core.quotePath=false']);
    const text = await res.text();
    expect(text).not.toContain('SECRET-VALUE');
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.diff).toBe(ACME_PACK_DIFF);
    expect(body.baseDiff).toContain(
      `diff --git a/${REVIEW_COMMON_COORD} b/${REVIEW_COMMON_COORD}`
    );
    expect(body.basePathspecs).toEqual(ORG_DIFF_SPECS.slice(1));
    expect(body.hiddenFiles).toEqual(SECRETS);
    expect(body.hiddenStatus).toEqual(SECRET_STATUS);
  });

  it('lists changed secret files by name only', async () => {
    const git = orgGit();
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    await app.request(RANGE_URL);

    expect(git.calls.find(argv => argv.includes('--name-status'))).toEqual([
      '-C',
      ACME_PACK_DIR,
      'diff',
      '--name-status',
      '--no-renames',
      '-z',
      '17f8273..ed24bc4',
      ...SECRET_SPECS,
    ]);
  });

  it('lists a dirty secret file by name only in the working range', async () => {
    const git = orgGit();
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=HEAD&to=working'
    );

    expect(git.calls.find(argv => argv.includes('--name-status'))).toEqual([
      '-C',
      ACME_PACK_DIR,
      'diff',
      '--name-status',
      '--no-renames',
      '-z',
      'HEAD',
      ...SECRET_SPECS,
    ]);
    const text = await res.text();
    expect(text).not.toContain('SECRET-VALUE');
    expect(JSON.parse(text)).toMatchObject({
      hiddenFiles: SECRETS,
    });
  });

  it('adds new org files to the working range, and new secrets by name only', async () => {
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${ACME_REPO}\n`, stderr: '' };
      if (argv.includes('ls-files')) {
        if (!argv.includes('--full-name'))
          return { code: 0, stdout: '', stderr: '' };
        return argv.includes(':(top,exclude,literal)mattstack/org/secrets')
          ? { code: 0, stdout: 'mattstack/org/new.md\0', stderr: '' }
          : { code: 0, stdout: 'mattstack/org/secrets/new.json\0', stderr: '' };
      }
      if (argv.includes('--no-index'))
        return argv.at(-1) === 'mattstack/org/new.md'
          ? {
              code: 1,
              stdout: [
                'diff --git a/mattstack/org/new.md b/mattstack/org/new.md',
                'new file mode 100644',
                '--- /dev/null',
                '+++ b/mattstack/org/new.md',
                '@@ -0,0 +1 @@',
                '+hello',
                '',
              ].join('\n'),
              stderr: '',
            }
          : { code: 1, stdout: '+SECRET-VALUE\n', stderr: '' };
      if (argv.includes('--relative'))
        return { code: 0, stdout: ACME_PACK_DIFF, stderr: '' };
      if (argv.includes('--name-status'))
        return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request(
      '/api/skills/diff?pack=acme&from=HEAD&to=working'
    );

    const text = await res.text();
    expect(text).not.toContain('SECRET-VALUE');
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.baseDiff).toContain('+++ b/org:new.md');
    expect(body.hiddenFiles).toEqual(['org:secrets/new.json']);
    expect(body.hiddenStatus).toEqual({ 'org:secrets/new.json': 'added' });
    expect(
      git.calls
        .find(
          argv =>
            argv.includes('--no-index') &&
            argv.at(-1) === 'mattstack/org/new.md'
        )
        ?.slice(0, 2)
    ).toEqual(['-C', ACME_REPO]);
  });

  it('lists no untracked org files for a commit range', async () => {
    const git = orgGit();
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    await app.request(RANGE_URL);

    expect(
      git.calls.some(
        argv => argv.includes('ls-files') && argv.includes('--full-name')
      )
    ).toBe(false);
  });

  it('serves the pack diff alone when the org diff and the name list fail', async () => {
    const git = orgGit({ orgCode: 128, namesCode: 128 });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request(RANGE_URL);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ diff: ACME_PACK_DIFF, truncated: false });
    expect(body).not.toHaveProperty('baseDiff');
    expect(body).not.toHaveProperty('hiddenFiles');
  });

  it('keeps the secret names when only the org diff fails', async () => {
    const git = orgGit({ orgCode: 128 });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const body = await (await app.request(RANGE_URL)).json();

    expect(body).not.toHaveProperty('baseDiff');
    expect(body).toMatchObject({
      hiddenFiles: SECRETS,
    });
  });

  it('keeps the org diff when only the name list fails', async () => {
    const git = orgGit({ namesCode: 128 });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const body = await (await app.request(RANGE_URL)).json();

    expect(body.baseDiff).toContain(REVIEW_COMMON_COORD);
    expect(body).not.toHaveProperty('hiddenFiles');
  });

  it('carries no hiddenFiles key when no secret changed', async () => {
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${ACME_REPO}\n`, stderr: '' };
      if (argv.includes('--relative'))
        return { code: 0, stdout: ACME_PACK_DIFF, stderr: '' };
      if (argv.includes('--name-status'))
        return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: ORG_DIFF, stderr: '' };
    });
    const app = mountGit(acmeRt().run, git.run, noManifest, sameRealpath);

    const res = await app.request(RANGE_URL);

    expect(await res.json()).not.toHaveProperty('hiddenFiles');
  });
});

describe('skills history route: quoted status paths', () => {
  it('unquotes a C-quoted path so it matches what --name-only prints', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
      if (argv.includes('status'))
        return {
          code: 0,
          // git quotes a path with a space and octal-escapes a non-ASCII
          // byte; left as-is these never match a seam or a log path.
          stdout:
            ' M "skills/watch ci/SKILL.md"\n' +
            ' M "attachments/caf\\303\\251/SKILL.md"\n' +
            ' M skills/plain/SKILL.md\n',
          stderr: '',
        };
      return { code: 0, stdout: gitLogStdout(1), stderr: '' };
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');

    await expect(res.json()).resolves.toMatchObject({
      runtime: {
        dirtyFiles: [
          'skills/watch ci/SKILL.md',
          'attachments/café/SKILL.md',
          'skills/plain/SKILL.md',
        ],
      },
    });
  });

  it('splits on the rename arrow only for a rename, not inside a name', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = fakeGit(argv => {
      if (argv.includes('rev-parse'))
        return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
      if (argv.includes('status'))
        return { code: 0, stdout: ' M "a -> b.md"\n', stderr: '' };
      return { code: 0, stdout: gitLogStdout(1), stderr: '' };
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request('/api/skills/history?pack=demo');

    await expect(res.json()).resolves.toMatchObject({
      runtime: { dirtyFiles: ['a -> b.md'] },
    });
  });
});

type RtResult = { code: number; stdout: string; stderr: string };

/** Dispatches on argv, like `fakeGit` above -- the apply route spawns rt
    more than once per request (a roster read, one or two `set`s, a final
    roster read), and each needs its own answer. */
function fakeRtHandler(handler: (argv: string[]) => RtResult) {
  const calls: string[][] = [];
  const run = vi.fn<
    (argv: string[], opts?: { timeoutMs?: number }) => Promise<RtResult>
  >(async argv => {
    calls.push(argv);
    return handler(argv);
  });
  return { run, calls };
}

function surfaceList(rows: { name: string; kind: string; status: string }[]) {
  return JSON.stringify({ pack: 'demo', packDir: '/p', rows });
}

const isList = (argv: string[]) => argv.includes('list');
const isSet = (argv: string[]) => argv.includes('set');

async function postApply(
  app: ReturnType<typeof mountSkills>,
  body: Record<string, unknown>
) {
  return app.request('/api/skills/surface/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('skills surface apply route', () => {
  it('requires pack and a non-empty delta before touching rt', async () => {
    const rt = fakeRtHandler(() => ({ code: 0, stdout: '', stderr: '' }));
    const app = mountSkills(new Hono(), rt.run);

    const noPack = await postApply(app, { toPublic: ['x'], toInternal: [] });
    expect(noPack.status).toBe(400);

    const empty = await postApply(app, {
      pack: 'demo',
      toPublic: [],
      toInternal: [],
    });
    expect(empty.status).toBe(400);

    expect(rt.run).not.toHaveBeenCalled();
  });

  it('rejects a name shaped like a git pathspec before any spawn', async () => {
    const rt = fakeRtHandler(() => ({ code: 0, stdout: '', stderr: '' }));
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['../escape'],
      toInternal: [],
    });

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('rejects a name staged in both directions before any spawn', async () => {
    const rt = fakeRtHandler(() => ({ code: 0, stdout: '', stderr: '' }));
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['watch-ci'],
      toInternal: ['watch-ci'],
    });

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('validates every name against the live roster before any set spawns', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv)) {
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'watch-ci', kind: 'compiled', status: 'internal' },
          ]),
          stderr: '',
        };
      }
      return { code: 0, stdout: 'ghost: public\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['ghost'],
      toInternal: [],
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('ghost'),
    });
    // The unknown name never reached an argv: the only rt call made is the
    // roster read used to reject it.
    expect(rt.calls).toHaveLength(1);
    expect(rt.calls.some(isSet)).toBe(false);
  });

  it('applies a single direction and reports rows re-read from disk', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv)) {
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'watch-ci', kind: 'compiled', status: 'public' },
          ]),
          stderr: '',
        };
      }
      return { code: 0, stdout: 'watch-ci: public\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['watch-ci'],
      toInternal: [],
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      pack: 'demo',
      steps: [{ direction: 'public', names: ['watch-ci'], ok: true }],
      rows: [{ name: 'watch-ci', kind: 'compiled', status: 'public' }],
    });
    expect(rt.calls.find(isSet)).toEqual([
      'skills',
      'surface',
      'set',
      'watch-ci',
      '--public',
      '--pack',
      'demo',
    ]);
  });

  it('sends every name going one direction in ONE set call, not one per name', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv))
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'a', kind: 'hand-authored', status: 'internal' },
            { name: 'b', kind: 'hand-authored', status: 'internal' },
          ]),
          stderr: '',
        };
      return { code: 0, stdout: 'ok\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    await postApply(app, {
      pack: 'demo',
      toPublic: ['a', 'b'],
      toInternal: [],
    });

    const setCalls = rt.calls.filter(isSet);
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]).toEqual([
      'skills',
      'surface',
      'set',
      'a',
      'b',
      '--public',
      '--pack',
      'demo',
    ]);
  });

  it('runs a bidirectional delta sequentially, public then internal', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv))
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'a', kind: 'compiled', status: 'public' },
            { name: 'b', kind: 'compiled', status: 'internal' },
          ]),
          stderr: '',
        };
      return { code: 0, stdout: 'ok\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['a'],
      toInternal: ['b'],
    });

    expect(res.status).toBe(200);
    const setCalls = rt.calls.filter(isSet);
    expect(setCalls).toEqual([
      ['skills', 'surface', 'set', 'a', '--public', '--pack', 'demo'],
      ['skills', 'surface', 'set', 'b', '--internal', '--pack', 'demo'],
    ]);
    await expect(res.json()).resolves.toMatchObject({
      steps: [
        { direction: 'public', names: ['a'], ok: true },
        { direction: 'internal', names: ['b'], ok: true },
      ],
    });
  });

  it('stops at the first failure and reports which direction landed, which did not', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv))
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'a', kind: 'compiled', status: 'public' },
            { name: 'b', kind: 'compiled', status: 'internal' },
          ]),
          stderr: '',
        };
      if (isSet(argv) && argv.includes('--public'))
        return { code: 0, stdout: 'a: public\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'rt skills: git mv failed' };
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['a'],
      toInternal: ['b'],
    });

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      steps: [
        { direction: 'public', names: ['a'], ok: true },
        {
          direction: 'internal',
          names: ['b'],
          ok: false,
          error: expect.stringContaining('git mv failed'),
        },
      ],
    });
    // Exactly two set calls: public landed, internal was attempted and
    // failed -- there is no third attempt to retry it.
    expect(rt.calls.filter(isSet)).toHaveLength(2);
  });

  it('never attempts the second direction once the first has failed', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv))
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'a', kind: 'compiled', status: 'public' },
            { name: 'b', kind: 'compiled', status: 'internal' },
          ]),
          stderr: '',
        };
      if (isSet(argv) && argv.includes('--public'))
        return { code: 1, stdout: '', stderr: 'rt skills: compile failed' };
      return { code: 0, stdout: 'b: internal\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['a'],
      toInternal: ['b'],
    });

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      steps: [{ direction: 'public', ok: false }],
    });
    expect(rt.calls.filter(isSet)).toHaveLength(1);
  });

  it('invalidates the shared surface-list cache so a GET right after apply is never pre-write', async () => {
    let writesApplied = false;
    const rt = fakeRtHandler(argv => {
      if (isList(argv)) {
        return {
          code: 0,
          stdout: surfaceList([
            {
              name: 'watch-ci',
              kind: 'compiled',
              status: writesApplied ? 'public' : 'internal',
            },
          ]),
          stderr: '',
        };
      }
      writesApplied = true;
      return { code: 0, stdout: 'watch-ci: public\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    // Primes the shared cache with the PRE-write roster.
    await app.request('/api/skills/surface?pack=demo');

    await postApply(app, {
      pack: 'demo',
      toPublic: ['watch-ci'],
      toInternal: [],
    });

    const after = await app.request('/api/skills/surface?pack=demo');
    await expect(after.json()).resolves.toMatchObject({
      rows: [{ name: 'watch-ci', status: 'public' }],
    });
  });

  it('invalidates every cached read for the pack, not only surface-list, since a set recompiles it', async () => {
    // `surface set` recompiles the whole pack, so composition (a verb's public
    // flag), check, and compile all go stale too -- not just the roster. All
    // share one cache map keyed by an argv that names the pack.
    let writesApplied = false;
    const compositionPayload = () => ({
      pack: 'demo',
      packDir: '/p',
      manifestPath: null,
      verbs: [
        {
          name: 'watch-ci',
          engine: 'watch-ci',
          engineRef: 'mattstack:watch-ci',
          plugin: 'mattstack',
          description: '',
          public: writesApplied,
          sourcePath: '/s/watch-ci/SKILL.md',
          artifactPath: '/p/skills/watch-ci',
          props: {},
          includes: [],
        },
      ],
      fills: [],
      binders: [],
      pipelines: {},
    });
    const rt = fakeRtHandler(argv => {
      if (argv.includes('composition'))
        return {
          code: 0,
          stdout: JSON.stringify(compositionPayload()),
          stderr: '',
        };
      if (isList(argv))
        return {
          code: 0,
          stdout: surfaceList([
            {
              name: 'watch-ci',
              kind: 'compiled',
              status: writesApplied ? 'public' : 'internal',
            },
          ]),
          stderr: '',
        };
      writesApplied = true;
      return { code: 0, stdout: 'watch-ci: public\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    // Prime the COMPOSITION cache with the pre-write payload (public: false).
    const before = await app.request('/api/skills/composition?pack=demo');
    await expect(before.json()).resolves.toMatchObject({
      verbs: [{ name: 'watch-ci', public: false }],
    });

    await postApply(app, {
      pack: 'demo',
      toPublic: ['watch-ci'],
      toInternal: [],
    });

    // Must re-spawn, not serve the primed pre-write composition.
    const after = await app.request('/api/skills/composition?pack=demo');
    await expect(after.json()).resolves.toMatchObject({
      verbs: [{ name: 'watch-ci', public: true }],
    });
  });

  it('threads the validated pack onto every set call, not just the roster read', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv)) {
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'watch-ci', kind: 'compiled', status: 'internal' },
          ]),
          stderr: '',
        };
      }
      return { code: 0, stdout: 'watch-ci: public\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    await postApply(app, {
      pack: 'demo',
      toPublic: ['watch-ci'],
      toInternal: [],
    });

    // Without --pack, a lone-pack estate would write to whatever pack rt
    // auto-selects -- which may not be the one the roster was validated
    // against -- and a multi-pack estate with no TTY would refuse outright.
    const setCall = rt.calls.find(isSet);
    expect(setCall).toContain('--pack');
    expect(setCall?.[(setCall?.indexOf('--pack') ?? -1) + 1]).toBe('demo');
  });

  it('fails loud, not silently, against an rt whose set takes only one name', async () => {
    const rt = fakeRtHandler(argv => {
      if (isList(argv)) {
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'a', kind: 'hand-authored', status: 'internal' },
            { name: 'b', kind: 'hand-authored', status: 'internal' },
          ]),
          stderr: '',
        };
      }
      // What rt main (single-name `set`) actually does with a second
      // positional: exits non-zero with a usage error.
      if (isSet(argv) && argv.includes('a') && argv.includes('b')) {
        return {
          code: 1,
          stdout: '',
          stderr: 'rt skills: unrecognized argument "b"',
        };
      }
      return { code: 0, stdout: 'ok\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['a', 'b'],
      toInternal: [],
    });

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      steps: [
        {
          direction: 'public',
          names: ['a', 'b'],
          ok: false,
          error: expect.stringContaining('unrecognized argument'),
        },
      ],
    });
    // Never a second attempt, one name at a time -- that would be the N-compile
    // pathology the multi-name substrate fix exists to avoid.
    expect(rt.calls.filter(isSet)).toHaveLength(1);
  });

  it('reports "could not re-read" rather than the pre-write roster when the post-apply re-read is unparseable', async () => {
    let wrote = false;
    const rt = fakeRtHandler(argv => {
      if (isList(argv)) {
        if (!wrote) {
          return {
            code: 0,
            stdout: surfaceList([
              { name: 'watch-ci', kind: 'compiled', status: 'internal' },
            ]),
            stderr: '',
          };
        }
        // The post-write re-read: rt answers nothing parseable.
        return { code: 0, stdout: '', stderr: 'transient failure' };
      }
      wrote = true;
      return { code: 0, stdout: 'watch-ci: public\n', stderr: '' };
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postApply(app, {
      pack: 'demo',
      toPublic: ['watch-ci'],
      toInternal: [],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rows: unknown;
      reReadError?: string;
    };
    // Not the pre-write roster (which had watch-ci as internal) dressed up
    // as current truth -- an explicit "could not re-read" signal instead.
    expect(body.rows).toBeNull();
    expect(body.reReadError).toEqual(
      expect.stringContaining('transient failure')
    );
  });
});

const isComposition = (argv: string[]) => argv.includes('composition');

describe('write routes', () => {
  const ok = (stdout = '{}') => ({ code: 0, stdout, stderr: '' });
  const handler = (argv: string[]): RtResult => {
    if (isList(argv))
      return ok(
        surfaceList([{ name: 'watch-ci', kind: 'compiled', status: 'public' }])
      );
    return ok(JSON.stringify({ ok: true, pack: 'demo' }));
  };
  const writes: [string, Record<string, unknown>][] = [
    [
      '/api/skills/surface/apply',
      { pack: 'demo', toPublic: [], toInternal: ['watch-ci'] },
    ],
    ['/api/skills/sync', { pack: 'demo' }],
    ['/api/skills/discard', { pack: 'demo', expect: 'a'.repeat(64) }],
    ['/api/skills/compile', { pack: 'demo' }],
    [
      '/api/skills/disable-model-invocation',
      { pack: 'demo', name: 'watch-ci', on: true },
    ],
  ];

  it.each(writes)(
    '%s gives its write the write timeout, its reads the default, and holds the request open as long',
    async (path, body) => {
      const rt = fakeRtHandler(handler);
      const timeout = vi.fn();
      const app = mountSkills(new Hono(), rt.run);

      const res = await app.request(
        path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        { timeout }
      );

      expect(res.status).toBe(200);
      const writeCalls = rt.run.mock.calls.filter(
        ([argv]) => !isComposition(argv) && !isList(argv)
      );
      expect(writeCalls).toHaveLength(1);
      expect(writeCalls[0]![1]).toEqual({ timeoutMs: WRITE_TIMEOUT_MS });
      for (const [argv, opts] of rt.run.mock.calls)
        if (isComposition(argv) || isList(argv)) expect(opts).toBeUndefined();
      expect(timeout).toHaveBeenCalledWith(
        expect.any(Request),
        WRITE_TIMEOUT_MS / 1000 + 10
      );
    }
  );

  it.each([
    [
      '/api/skills/surface/apply',
      {
        pack: 'demo',
        toPublic: ['watch-ci'],
        toInternal: ['ship'],
      },
      4,
    ],
  ] as const)(
    '%s holds the request open afresh before each of its spawns',
    async (path, body, spawns) => {
      const order: string[] = [];
      const rt = fakeRtHandler(argv => {
        order.push('spawn');
        if (isList(argv))
          return ok(
            surfaceList([
              { name: 'watch-ci', kind: 'compiled', status: 'internal' },
              { name: 'ship', kind: 'compiled', status: 'public' },
            ])
          );
        return handler(argv);
      });
      const timeout = vi.fn((_req: Request, seconds: number) => {
        if (seconds === WRITE_TIMEOUT_MS / 1000 + 10) order.push('arm');
      });
      const app = mountSkills(new Hono(), rt.run);

      const res = await app.request(
        path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        { timeout }
      );

      expect(res.status).toBe(200);
      expect(order).toEqual(
        Array.from({ length: spawns }, () => ['arm', 'spawn']).flat()
      );
    }
  );
});

const SIGNATURE =
  '7ce21e4417715d4f9cc0069f90e6123eff0bac0da6995ce8e7feb2b3da634bba';

const postJson = (app: Hono, path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('skills anatomy route', () => {
  it('runs rt skills anatomy for the pack and skill', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ pack: 'acme', skill: 'stage-plan', parts: [] }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(
      '/api/skills/anatomy?pack=acme&skill=stage-plan'
    );

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual([
      'skills',
      'anatomy',
      '--pack',
      'acme',
      '--skill',
      'stage-plan',
      '--json',
    ]);
  });

  it('400s without a skill or without a pack, before rt is spawned', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    expect((await app.request('/api/skills/anatomy?pack=acme')).status).toBe(
      400
    );
    expect(
      (await app.request('/api/skills/anatomy?skill=stage-plan')).status
    ).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('is cached like the other reads', async () => {
    const rt = fakeRt({ code: 0, stdout: '{"parts":[]}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    await app.request('/api/skills/anatomy?pack=acme&skill=stage-plan');
    await app.request('/api/skills/anatomy?pack=acme&skill=stage-plan');

    expect(rt.calls).toHaveLength(1);
  });

  it('is 502 with rt stderr when rt prints nothing', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt skills: no skill named "nope"',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/anatomy?pack=acme&skill=nope');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('nope'),
    });
  });

  it('is 503 when rt is not installed', async () => {
    const run = vi.fn(async () => {
      throw new RtNotFoundError(['/nowhere/rt']);
    });
    const app = mountSkills(new Hono(), run);

    const res = await app.request('/api/skills/anatomy?pack=acme&skill=x');

    expect(res.status).toBe(503);
  });
});

describe('skills blocks route', () => {
  const url = '/api/skills/blocks?pack=acme&skill=mini';
  const notABlockTree = JSON.stringify({
    contract: 1,
    at: '2026-10-22T00:00:00.000Z',
    error: {
      code: 'not-a-block-tree',
      message: 'The plain skill is not built from blocks',
    },
  });

  it('runs rt skills blocks for the pack and skill and passes the payload through', async () => {
    const payload = { pack: 'acme', skill: 'mini', blocks: [] };
    const rt = fakeRt({ code: 0, stdout: JSON.stringify(payload), stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(url);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(payload);
    expect(rt.calls[0]).toEqual([
      'skills',
      'blocks',
      '--pack',
      'acme',
      '--skill',
      'mini',
      '--json',
    ]);
  });

  it('400s without a skill or without a pack, before rt is spawned', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    expect((await app.request('/api/skills/blocks?pack=acme')).status).toBe(
      400
    );
    expect((await app.request('/api/skills/blocks?skill=mini')).status).toBe(
      400
    );
    expect(rt.run).not.toHaveBeenCalled();
  });

  it.each([
    ['blocks', 'pack=acme&skill=--help'],
    ['blocks', 'pack=--manifest&skill=mini'],
    ['blocks', 'pack=acme&skill=..%2Fmini'],
    ['anatomy', 'pack=acme&skill=-x'],
    ['anatomy', 'pack=%20acme&skill=mini'],
  ])(
    'the %s route 400s a pack or skill that is not a plain name (%s), before rt is spawned',
    async (route, query) => {
      const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
      const app = mountSkills(new Hono(), rt.run);

      const res = await app.request(`/api/skills/${route}?${query}`);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: expect.stringMatching(/^invalid (pack|skill) name: /),
      });
      expect(rt.run).not.toHaveBeenCalled();
    }
  );

  it('passes a board skill name with a colon through to rt anatomy', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: '{"skill":"board:respond"}',
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(
      '/api/skills/anatomy?pack=acme&skill=board%3Arespond'
    );

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual([
      'skills',
      'anatomy',
      '--pack',
      'acme',
      '--skill',
      'board:respond',
      '--json',
    ]);
  });

  it('400s a pack name with a colon, which names no pack', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/blocks?pack=a%3Ab&skill=mini');

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('is 404 with the error envelope when the skill is not a block tree', async () => {
    const rt = fakeRt({ code: 1, stdout: notABlockTree, stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(url);

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      error: 'The plain skill is not built from blocks',
    });
  });

  it('is 409 with the stale-engine code when the installed plugin is older than rt', async () => {
    const staleEngine = JSON.stringify({
      contract: 1,
      at: '2026-10-22T00:00:00.000Z',
      error: {
        code: 'stale-engine',
        message: 'The installed mattstack plugin is older than this rt',
      },
    });
    const rt = fakeRt({ code: 1, stdout: staleEngine, stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(url);

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      error: 'The installed mattstack plugin is older than this rt',
      code: 'stale-engine',
    });
  });

  it("is 422 with rt's words when rt declines to build the skill", async () => {
    const refusal =
      'mini/gate.rules is required and nothing binds it\n  why: bind it in pack/skills.jsonc';
    const rt = fakeRt({ code: 1, stdout: '', stderr: `${refusal}\n` });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(url);

    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toEqual({ error: refusal });
  });

  it('is 502 with rt stderr when rt fails unexpectedly', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt hit an unexpected error  boom',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(url);

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('boom'),
    });
  });

  it('is 502 with its message for any other error envelope, never a payload', async () => {
    const waiting = JSON.stringify({
      contract: 1,
      at: '2026-10-22T00:00:00.000Z',
      error: {
        code: 'org-layout-waiting',
        message: 'The org repo is waiting on a layout change',
      },
    });
    const rt = fakeRt({ code: 1, stdout: waiting, stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request(url);

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toEqual({
      error: 'The org repo is waiting on a layout change',
    });
  });

  it('is 503 when rt is not installed', async () => {
    const run = vi.fn(async () => {
      throw new RtNotFoundError(['/nowhere/rt']);
    });
    const app = mountSkills(new Hono(), run);

    expect((await app.request(url)).status).toBe(503);
  });

  it('is cached like the other reads', async () => {
    const rt = fakeRt({ code: 0, stdout: '{"blocks":[]}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    await app.request(url);
    await app.request(url);
    expect(rt.calls.filter(argv => argv[1] === 'blocks')).toHaveLength(1);
  });
});

describe('skills source route', () => {
  const compositionOf = (packDir: string) => ({
    pack: 'acme',
    packDir,
    verbs: [
      {
        sourcePath:
          '/cache/mattstack/0.30.4/attachments/pipeline/work/SKILL.md',
      },
    ],
    fills: [],
    binders: [],
    targets: [],
  });
  const compositionRt = (packDir = '/packs/acme') =>
    fakeRtHandler(argv =>
      argv[1] === 'composition'
        ? {
            code: 0,
            stdout: JSON.stringify(compositionOf(packDir)),
            stderr: '',
          }
        : { code: 1, stdout: '', stderr: '' }
    );
  const files: Record<string, string> = {
    '/packs/acme/attachments/stage-plan/SKILL.md': 'a\nb',
    '/cache/mattstack/0.30.4/attachments/gate-protocol/SKILL.md': 'g',
    '/cache/mattstack/0.30.4/skills/review/SKILL.md': 'r',
    '/cache/mattstack/0.30.4/README.md': 'the plugin readme',
    '/cache/mattstack/0.30.4/docs/notes.md': 'plugin docs',
    '/cache/mattstack/0.30.4/skills-extra/x.md': 'beside skills/',
    '/packs/acme/attachments/big/SKILL.md': 'x'.repeat(1_048_577),
    '/packs/acme-evil/SKILL.md': 'sibling pack',
    '/elsewhere/SKILL.md': 'outside every root',
    '/packs/acme/../other/SKILL.md': 'climbs out lexically',
    '/etc/passwd': 'root:x:0:0',
    '/packs/acme/notes.txt': 'not markdown',
    '/packs/acme/attachments/alias/SKILL.md':
      'the alias path, not the real one',
    '/packs/acme/attachments/empty/SKILL.md': '',
    '/packs/acme/attachments/trailing/SKILL.md': 'a\nb\n',
    '/real/packs/acme/attachments/stage-plan/SKILL.md': 'under a linked root',
  };
  const linking = (links: Record<string, string>) => async (p: string) =>
    links[p] ?? p;
  const read: ReadPackFile = async p => {
    if (p in files) return files[p]!;
    throw new Error('ENOENT');
  };
  const identity = async (p: string) => p;
  const noGit = () => fakeGit(() => ({ code: 0, stdout: '', stderr: '' })).run;
  const getSource = (app: Hono, path: string, pack = 'acme') =>
    app.request(
      `/api/skills/source?pack=${pack}&path=${encodeURIComponent(path)}`
    );

  const boardRt = () =>
    fakeRtHandler(argv =>
      argv[1] === 'composition'
        ? {
            code: 0,
            stdout: JSON.stringify({
              ...compositionOf('/packs/acme'),
              binders: [
                {
                  ref: 'board:review',
                  verb: null,
                  kind: 'external',
                  props: [],
                },
                {
                  ref: 'mattstack:work',
                  verb: 'work',
                  kind: 'verb',
                  props: [],
                },
              ],
            }),
            stderr: '',
          }
        : { code: 1, stdout: '', stderr: '' }
    );
  const boardFiles: Record<string, string> = {
    '/repo/apps/board/skills/review/SKILL.md': 'the board review wrapper',
    '/claude/skills/other/SKILL.md': 'an unrelated installed skill',
  };
  const boardRead: ReadPackFile = async p =>
    p in boardFiles ? boardFiles[p]! : read(p);
  const boardLinks = linking({
    '/claude/skills/board:review': '/repo/apps/board/skills/review',
    '/claude/skills/board:review/SKILL.md':
      '/repo/apps/board/skills/review/SKILL.md',
  });

  it('serves the installed skill of an app the pack fills, through its link', async () => {
    const app = mountSkills(
      new Hono(),
      boardRt().run,
      noGit(),
      boardRead,
      boardLinks,
      () => '/claude/skills'
    );

    const res = await getSource(app, '/claude/skills/board:review/SKILL.md');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      content: 'the board review wrapper',
    });
  });

  it('serves no other installed skill', async () => {
    const app = mountSkills(
      new Hono(),
      boardRt().run,
      noGit(),
      boardRead,
      boardLinks,
      () => '/claude/skills'
    );

    expect((await getSource(app, '/claude/skills/other/SKILL.md')).status).toBe(
      404
    );
  });

  it('names the installed skill file of each app skill the pack fills', async () => {
    const app = mountSkills(
      new Hono(),
      boardRt().run,
      noGit(),
      boardRead,
      boardLinks,
      () => '/claude/skills'
    );

    const res = await app.request('/api/skills/composition?pack=acme');
    const body = (await res.json()) as {
      binders: { ref: string; skillFile?: string | null }[];
    };

    expect(body.binders).toEqual([
      expect.objectContaining({
        ref: 'board:review',
        skillFile: '/claude/skills/board:review/SKILL.md',
      }),
      expect.not.objectContaining({ skillFile: expect.anything() }),
    ]);
  });

  it('serves a markdown file under the pack', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      identity
    );

    const res = await getSource(
      app,
      '/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      path: '/packs/acme/attachments/stage-plan/SKILL.md',
      content: 'a\nb',
      lines: 2,
    });
  });

  it('serves a markdown file under the engine plugin root', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      identity
    );

    const res = await getSource(
      app,
      '/cache/mattstack/0.30.4/attachments/gate-protocol/SKILL.md'
    );

    expect(res.status).toBe(200);
  });

  const baseRoot = '/o/acme/mattstack/org/packs/acme-base';
  const baseFill = {
    binding: 'acme-base:plan-policy',
    provides: 'plan-domain@1',
    sourcePath: `${baseRoot}/attachments/plan-policy/SKILL.md`,
    registered: false,
  };
  const baseRt = (
    fill: Record<string, unknown>,
    extendsBase: { name: string; version: string | null } | null = {
      name: 'acme-base',
      version: '0.1.0',
    }
  ) =>
    fakeRtHandler(argv =>
      argv[1] === 'composition'
        ? {
            code: 0,
            stdout: JSON.stringify({
              ...compositionOf('/packs/acme'),
              fills: [fill],
              extends: extendsBase,
            }),
            stderr: '',
          }
        : { code: 1, stdout: '', stderr: '' }
    );
  const baseFiles: Record<string, string> = {
    [baseFill.sourcePath]: 'the base fill text',
    [`${baseRoot}/PACK.md`]: 'the base pack manifest',
  };
  const baseRead: ReadPackFile = async p =>
    p in baseFiles ? baseFiles[p]! : read(p);

  it('serves a base fill the composition names', async () => {
    const app = mountSkills(
      new Hono(),
      baseRt({
        ...baseFill,
        origin: 'base',
        base: 'acme-base',
        baseVersion: '0.1.0',
      }).run,
      noGit(),
      baseRead,
      identity
    );

    const res = await getSource(app, baseFill.sourcePath);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      content: 'the base fill text',
    });
  });

  describe('a base reference skill with no base fill', () => {
    const reference = `${baseRoot}/attachments/conventions/SKILL.md`;
    const surfaceRt = (
      basePath: string,
      base = 'acme-base',
      packDir = '/packs/acme'
    ) =>
      fakeRtHandler(argv => {
        if (argv[1] === 'composition') {
          return {
            code: 0,
            stdout: JSON.stringify({
              ...compositionOf('/packs/acme'),
              fills: [],
              extends: { name: 'acme-base', version: '0.1.0' },
            }),
            stderr: '',
          };
        }
        if (argv[1] === 'surface') {
          return {
            code: 0,
            stdout: JSON.stringify({
              pack: 'acme',
              packDir,
              rows: [{ name: 'conventions', base, basePath }],
            }),
            stderr: '',
          };
        }
        return { code: 1, stdout: '', stderr: '' };
      });
    const readReference: ReadPackFile = async p =>
      p === reference || p === '/m/other/attachments/sneaky/SKILL.md'
        ? 'text'
        : read(p);

    it('serves the file', async () => {
      const app = mountSkills(
        new Hono(),
        surfaceRt(reference).run,
        noGit(),
        readReference,
        identity
      );

      expect((await getSource(app, reference)).status).toBe(200);
    });

    it("refuses a roster that is not this pack's", async () => {
      const app = mountSkills(
        new Hono(),
        surfaceRt(reference, 'acme-base', '/packs/moved').run,
        noGit(),
        readReference,
        identity
      );

      expect((await getSource(app, reference)).status).toBe(404);
    });

    it('refuses a row tagged with the base from another folder', async () => {
      const sneaky = '/m/other/attachments/sneaky/SKILL.md';
      const app = mountSkills(
        new Hono(),
        surfaceRt(sneaky).run,
        noGit(),
        readReference,
        identity
      );

      expect((await getSource(app, sneaky)).status).toBe(404);
    });
  });

  it('still refuses a base file outside its skill dirs', async () => {
    const app = mountSkills(
      new Hono(),
      baseRt({
        ...baseFill,
        origin: 'base',
        base: 'acme-base',
        baseVersion: '0.1.0',
      }).run,
      noGit(),
      baseRead,
      identity
    );

    expect((await getSource(app, `${baseRoot}/PACK.md`)).status).toBe(404);
  });

  it('refuses a base fill when the fill carries no origin (an older rt)', async () => {
    const app = mountSkills(
      new Hono(),
      baseRt(baseFill).run,
      noGit(),
      baseRead,
      identity
    );

    expect((await getSource(app, baseFill.sourcePath)).status).toBe(404);
  });

  it('refuses a path-tagged base fill inside an unrelated plugin', async () => {
    const sneaky = '/m/other-plugin/attachments/sneaky/SKILL.md';
    const sibling = '/m/other-plugin/skills/x/SKILL.md';
    const app = mountSkills(
      new Hono(),
      baseRt({
        binding: 'mattstack:sneaky',
        provides: 'plan-domain@1',
        sourcePath: sneaky,
        registered: false,
        origin: 'base',
        base: 'acme-base',
        baseVersion: '0.1.0',
      }).run,
      noGit(),
      async p => (p === sneaky || p === sibling ? 'secret' : read(p)),
      identity
    );

    expect((await getSource(app, sibling)).status).toBe(404);
    expect((await getSource(app, sneaky)).status).toBe(404);
  });

  it.each([
    ['extends no base', null],
    ['extends another base', { name: 'other-base', version: '0.1.0' }],
  ])('refuses a base fill when the pack %s', async (_label, extendsBase) => {
    const app = mountSkills(
      new Hono(),
      baseRt(
        {
          ...baseFill,
          origin: 'base',
          base: 'acme-base',
          baseVersion: '0.1.0',
        },
        extendsBase
      ).run,
      noGit(),
      baseRead,
      identity
    );

    expect((await getSource(app, baseFill.sourcePath)).status).toBe(404);
  });

  it('serves a markdown file under the engine plugin root skills directory', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      identity
    );

    const res = await getSource(
      app,
      '/cache/mattstack/0.30.4/skills/review/SKILL.md'
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ content: 'r' });
  });

  it.each([
    '/cache/mattstack/0.30.4/README.md',
    '/cache/mattstack/0.30.4/docs/notes.md',
    '/cache/mattstack/0.30.4/skills-extra/x.md',
  ])(
    '404s %s, a markdown file of the engine outside its skill folders',
    async path => {
      const app = mountSkills(
        new Hono(),
        compositionRt().run,
        noGit(),
        read,
        identity
      );

      expect((await getSource(app, path)).status).toBe(404);
    }
  );

  it.each([
    '/packs/acme/../other/SKILL.md',
    '/etc/passwd',
    '/packs/acme/notes.txt',
    '/packs/acme-evil/SKILL.md',
  ])('404s %s', async path => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      identity
    );

    expect((await getSource(app, path)).status).toBe(404);
  });

  it('404s a symlink whose real path leaves the roots', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      linking({
        '/packs/acme/attachments/stage-plan/SKILL.md': '/elsewhere/SKILL.md',
      })
    );

    const res = await getSource(
      app,
      '/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(404);
  });

  it('404s a path that does not resolve on disk', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      async () => {
        throw new Error('ENOENT');
      }
    );

    const res = await getSource(
      app,
      '/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(404);
  });

  it('404s when rt cannot name the pack', async () => {
    const rt = fakeRtHandler(() => ({
      code: 1,
      stdout: '',
      stderr: 'no pack',
    }));
    const app = mountSkills(new Hono(), rt.run, noGit(), read, identity);

    const res = await getSource(
      app,
      '/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(404);
  });

  it('413s a file past 1 MB', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      identity
    );

    const res = await getSource(app, '/packs/acme/attachments/big/SKILL.md');

    expect(res.status).toBe(413);
  });

  it('413s on bytes, not characters', async () => {
    const wide = '€'.repeat(400_000);
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      async () => wide,
      identity
    );

    const res = await getSource(
      app,
      '/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(413);
  });

  it('serves a file under a root that itself resolves through a symlink', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt('/link/packs/acme').run,
      noGit(),
      read,
      linking({
        '/link/packs/acme': '/real/packs/acme',
        '/link/packs/acme/attachments/stage-plan/SKILL.md':
          '/real/packs/acme/attachments/stage-plan/SKILL.md',
      })
    );

    const res = await getSource(
      app,
      '/link/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      path: '/link/packs/acme/attachments/stage-plan/SKILL.md',
      content: 'under a linked root',
    });
  });

  it('still refuses an escape when the root is linked', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt('/link/packs/acme').run,
      noGit(),
      read,
      linking({
        '/link/packs/acme': '/real/packs/acme',
        '/link/packs/acme/attachments/stage-plan/SKILL.md':
          '/elsewhere/SKILL.md',
      })
    );

    const res = await getSource(
      app,
      '/link/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(404);
  });

  it('falls back to the raw root when a root does not resolve', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      async p => {
        if (p === '/packs/acme') throw new Error('ENOENT');
        return p;
      }
    );

    const res = await getSource(
      app,
      '/packs/acme/attachments/stage-plan/SKILL.md'
    );

    expect(res.status).toBe(200);
  });

  it('reads the resolved real path, not the requested one', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      linking({
        '/packs/acme/attachments/alias/SKILL.md':
          '/packs/acme/attachments/stage-plan/SKILL.md',
      })
    );

    const res = await getSource(app, '/packs/acme/attachments/alias/SKILL.md');

    await expect(res.json()).resolves.toEqual({
      path: '/packs/acme/attachments/alias/SKILL.md',
      content: 'a\nb',
      lines: 2,
    });
  });

  it('counts lines the way an editor does', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      identity
    );

    const trailing = await getSource(
      app,
      '/packs/acme/attachments/trailing/SKILL.md'
    );
    const empty = await getSource(
      app,
      '/packs/acme/attachments/empty/SKILL.md'
    );

    await expect(trailing.json()).resolves.toMatchObject({
      content: 'a\nb\n',
      lines: 2,
    });
    await expect(empty.json()).resolves.toMatchObject({
      content: '',
      lines: 0,
    });
  });

  it('404s a relative path even when it would resolve inside a root', async () => {
    const app = mountSkills(
      new Hono(),
      compositionRt().run,
      noGit(),
      read,
      linking({
        'attachments/stage-plan/SKILL.md':
          '/packs/acme/attachments/stage-plan/SKILL.md',
      })
    );

    const res = await getSource(app, 'attachments/stage-plan/SKILL.md');

    expect(res.status).toBe(404);
  });

  it('is 503 when rt is not installed, 404 for every other failure', async () => {
    const missing = vi.fn(async () => {
      throw new RtNotFoundError(['/nowhere/rt']);
    });
    const broken = vi.fn(async () => {
      throw new Error('spawn exploded');
    });

    const notInstalled = mountSkills(new Hono(), missing, noGit(), read);
    const failed = mountSkills(new Hono(), broken, noGit(), read);
    const path = '/packs/acme/attachments/stage-plan/SKILL.md';

    expect((await getSource(notInstalled, path)).status).toBe(503);
    expect((await getSource(failed, path)).status).toBe(404);
  });

  it('400s without a pack or a path', async () => {
    const rt = compositionRt();
    const app = mountSkills(new Hono(), rt.run, noGit(), read, identity);

    expect((await app.request('/api/skills/source?path=%2Fa.md')).status).toBe(
      400
    );
    expect((await app.request('/api/skills/source?pack=acme')).status).toBe(
      400
    );
    expect(rt.run).not.toHaveBeenCalled();
  });
});

describe('skills changes and discard routes', () => {
  it('changes passes the pack through and is never cached', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ dirty: false }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const first = await app.request('/api/skills/changes?pack=acme');
    await app.request('/api/skills/changes?pack=acme');

    expect(first.status).toBe(200);
    expect(rt.calls).toHaveLength(2);
    expect(rt.calls[0]).toEqual([
      'skills',
      'changes',
      '--pack',
      'acme',
      '--json',
    ]);
  });

  it('changes 400s without a pack', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    expect((await app.request('/api/skills/changes')).status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('changes answers a pack outside git as a non-2xx { error }', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt skills: pack acme is not in a git repo',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await app.request('/api/skills/changes?pack=acme');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('not in a git repo'),
    });
  });

  it('discard posts rt skills discard', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ discarded: [] }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, '/api/skills/discard', {
      pack: 'acme',
      expect: SIGNATURE,
    });

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual([
      'skills',
      'discard',
      '--pack',
      'acme',
      '--json',
      '--expect',
      SIGNATURE,
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['without a signature', { pack: 'acme' }],
    ['with a signature that is not one', { pack: 'acme', expect: 'abc' }],
    ['with a signature that is not a string', { pack: 'acme', expect: 7 }],
  ])('discard 400s %s, before rt is spawned', async (_label, body) => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, '/api/skills/discard', body);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('signature'),
    });
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('discard 400s without a pack, before rt is spawned', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    expect((await postJson(app, '/api/skills/discard', {})).status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('discard surfaces a refusal as a non-2xx { error }', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt skills: pack acme is in the shared checkout',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, '/api/skills/discard', {
      pack: 'acme',
      expect: SIGNATURE,
    });

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('shared checkout'),
    });
  });

  it("discard drops the pack's cached reads so anatomy refetches", async () => {
    const rt = fakeRtHandler(argv =>
      argv[1] === 'discard'
        ? { code: 0, stdout: '{"discarded":[]}', stderr: '' }
        : { code: 0, stdout: '{"parts":[]}', stderr: '' }
    );
    const app = mountSkills(new Hono(), rt.run);
    const anatomy = '/api/skills/anatomy?pack=acme&skill=stage-plan';

    await app.request(anatomy);
    await postJson(app, '/api/skills/discard', {
      pack: 'acme',
      expect: SIGNATURE,
    });
    await app.request(anatomy);

    expect(rt.calls.filter(argv => argv[1] === 'anatomy')).toHaveLength(2);
  });

  it("discard drops the pack's cached blocks so the block view refetches", async () => {
    const rt = fakeRtHandler(argv =>
      argv[1] === 'discard'
        ? { code: 0, stdout: '{"discarded":[]}', stderr: '' }
        : { code: 0, stdout: '{"blocks":[]}', stderr: '' }
    );
    const app = mountSkills(new Hono(), rt.run);
    const blocks = '/api/skills/blocks?pack=acme&skill=mini';

    await app.request(blocks);
    await postJson(app, '/api/skills/discard', {
      pack: 'acme',
      expect: SIGNATURE,
    });
    await app.request(blocks);

    expect(rt.calls.filter(argv => argv[1] === 'blocks')).toHaveLength(2);
  });

  it("discard leaves another pack's cached reads alone", async () => {
    const rt = fakeRtHandler(argv =>
      argv[1] === 'discard'
        ? { code: 0, stdout: '{"discarded":[]}', stderr: '' }
        : { code: 0, stdout: '{"parts":[]}', stderr: '' }
    );
    const app = mountSkills(new Hono(), rt.run);
    const anatomy = '/api/skills/anatomy?pack=globex&skill=stage-plan';

    await app.request(anatomy);
    await postJson(app, '/api/skills/discard', {
      pack: 'acme',
      expect: SIGNATURE,
    });
    await app.request(anatomy);

    expect(rt.calls.filter(argv => argv[1] === 'anatomy')).toHaveLength(1);
  });

  it('sync passes --commit-pending when asked', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ ok: true, steps: [] }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    await postJson(app, '/api/skills/sync', {
      pack: 'acme',
      commitPending: true,
      expect: SIGNATURE,
    });

    expect(rt.calls[0]).toEqual([
      'skills',
      'sync',
      '--pack',
      'acme',
      '--json',
      '--commit-pending',
      '--expect',
      SIGNATURE,
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['without a signature', { pack: 'acme', commitPending: true }],
    [
      'with a signature that is not one',
      { pack: 'acme', commitPending: true, expect: 'ABC' },
    ],
    ['with a bad signature and no commit', { pack: 'acme', expect: 'abc' }],
  ])('sync 400s %s, before rt is spawned', async (_label, body) => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, '/api/skills/sync', body);

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('sync leaves --commit-pending off unless it is exactly true', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify({ ok: true, steps: [] }),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    await postJson(app, '/api/skills/sync', { pack: 'acme' });
    await postJson(app, '/api/skills/sync', {
      pack: 'acme',
      commitPending: 'yes',
    });

    expect(rt.calls[0]).not.toContain('--commit-pending');
    expect(rt.calls[1]).not.toContain('--commit-pending');
  });
});

const COMPILE_REPORT = {
  pack: 'demo',
  written: true,
  verbs: [
    { name: 'work', status: 'written' },
    { name: 'ship', status: 'errored', errors: ['ship: no prop named tier'] },
  ],
};

const postCompile = (app: Hono, pack?: string) =>
  postJson(app, '/api/skills/compile', pack === undefined ? {} : { pack });

describe('skills compile write route', () => {
  it('spawns rt skills compile --pack <x> --json and returns its report', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify(COMPILE_REPORT),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postCompile(app, 'demo');

    expect(res.status).toBe(200);
    expect(rt.calls[0]).toEqual([
      'skills',
      'compile',
      '--pack',
      'demo',
      '--json',
    ]);
    await expect(res.json()).resolves.toEqual(COMPILE_REPORT);
  });

  it('a verb that failed to compile (exit 1 WITH a report) is 200 -- the report names it', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: JSON.stringify(COMPILE_REPORT),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postCompile(app, 'demo');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(COMPILE_REPORT);
  });

  it('requires pack in the body and spawns nothing without it', async () => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postCompile(app);

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it('a usage error (exit 1, empty stdout) is 502 with rt stderr', async () => {
    const rt = fakeRt({
      code: 1,
      stdout: '',
      stderr: 'rt skills compile: no pack named "nope"',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postCompile(app, 'nope');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('nope'),
    });
  });

  it('a spawn that throws is 502 with its message', async () => {
    const run = vi.fn(async () => {
      throw new Error('rt timed out after 120s');
    });
    const app = mountSkills(new Hono(), run);

    const res = await postCompile(app, 'demo');

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: 'rt timed out after 120s',
    });
  });

  it('returns 503 when rt cannot be found', async () => {
    const run = vi.fn(async () => {
      throw new RtNotFoundError(['/home/nobody/.local/bin/rt']);
    });
    const app = mountSkills(new Hono(), run);

    const res = await postCompile(app, 'demo');

    expect(res.status).toBe(503);
  });

  it.each([
    ['succeeds', false],
    ['throws', true],
  ])(
    "drops this pack's cached reads when the compile %s: a check after it re-spawns rt",
    async (_outcome, throws) => {
      const calls: string[][] = [];
      const run = vi.fn(async (argv: string[]) => {
        calls.push(argv);
        if (argv[1] === 'compile' && argv.includes('--json')) {
          if (throws) throw new Error('killed');
          return {
            code: 0,
            stdout: JSON.stringify(COMPILE_REPORT),
            stderr: '',
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ pack: 'demo', packDir: '/p', verbs: [] }),
          stderr: '',
        };
      });
      const app = mountSkills(new Hono(), run);

      await app.request('/api/skills/check?pack=demo');
      await postCompile(app, 'demo');
      await app.request('/api/skills/check?pack=demo');

      expect(calls.filter(argv => argv[1] === 'check')).toHaveLength(2);
    }
  );

  it('never serves the compile itself from the cache: two posts spawn twice', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify(COMPILE_REPORT),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    await postCompile(app, 'demo');
    await postCompile(app, 'demo');

    expect(rt.calls.filter(argv => argv[1] === 'compile')).toHaveLength(2);
  });
});

const NEW_FILE_DIFF = (path: string) => `diff --git a/${path} b/${path}
new file mode 100644
--- /dev/null
+++ b/${path}
@@ -0,0 +1 @@
+fresh
`;

/** A pack with tracked edits and the given untracked files; `noIndex`
    answers each `diff --no-index` for its path. */
function workingGit(
  untracked: string[],
  over: {
    lsFiles?: GitResult;
    noIndex?: (path: string) => GitResult;
  } = {}
) {
  return fakeGit(argv => {
    if (argv.includes('rev-parse'))
      return { code: 0, stdout: `${REPO_ROOT}\n`, stderr: '' };
    if (argv.includes('ls-files'))
      return (
        over.lsFiles ?? {
          code: 0,
          stdout: untracked.map(path => `${path}\0`).join(''),
          stderr: '',
        }
      );
    if (argv.includes('--no-index')) {
      const path = argv.at(-1)!;
      return (
        over.noIndex?.(path) ?? {
          code: 1,
          stdout: NEW_FILE_DIFF(path),
          stderr: '',
        }
      );
    }
    return { code: 0, stdout: DIFF_STDOUT, stderr: '' };
  });
}

const WORKING_URL = '/api/skills/diff?pack=demo&from=HEAD&to=working';

describe('skills diff route: the working tree', () => {
  it('diffs HEAD against the working tree, inside the pack dir', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = workingGit([]);
    const app = mountGit(rt.run, git.run);

    const res = await app.request(WORKING_URL);

    expect(res.status).toBe(200);
    const diff = git.calls.find(
      argv => argv.includes('diff') && argv.includes('--relative')
    );
    expect(diff?.slice(0, 3)).toEqual(['-C', PACK_DIR, 'diff']);
    expect(diff).toContain('HEAD');
    expect(diff?.some(arg => arg.includes('..'))).toBe(false);
    expect(diff?.slice(-2)).toEqual(['--', '.']);
    await expect(res.json()).resolves.toMatchObject({
      from: 'HEAD',
      to: 'working',
      diff: DIFF_STDOUT,
    });
  });

  it("lists the pack's new files, which git diff skips, as diffs against nothing", async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const added = ['attachments/new-fill/SKILL.md', 'skills/new/SKILL.md'];
    const git = workingGit(added);
    const app = mountGit(rt.run, git.run);

    const res = await app.request(WORKING_URL);

    expect(git.calls.find(argv => argv.includes('ls-files'))).toEqual([
      '-C',
      PACK_DIR,
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      '.',
    ]);
    expect(
      git.calls
        .filter(argv => argv.includes('--no-index'))
        .map(argv => argv.slice(-3))
    ).toEqual(added.map(path => ['--', '/dev/null', path]));
    const body = (await res.json()) as { diff: string };
    expect(body.diff).toBe(DIFF_STDOUT + added.map(NEW_FILE_DIFF).join(''));
  });

  it(`lists at most 200 new files`, async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const added = Array.from({ length: 250 }, (_, i) => `notes/n${i}.md`);
    const git = workingGit(added);
    const app = mountGit(rt.run, git.run);

    await app.request(WORKING_URL);

    expect(git.calls.filter(argv => argv.includes('--no-index'))).toHaveLength(
      200
    );
  });

  it('drops a new file whose diff git could not take, keeping the rest', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = workingGit(['ok.md', 'gone.md'], {
      noIndex: path =>
        path === 'gone.md'
          ? { code: 128, stdout: '', stderr: 'fatal: could not open gone.md' }
          : { code: 1, stdout: NEW_FILE_DIFF(path), stderr: '' },
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request(WORKING_URL);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { diff: string };
    expect(body.diff).toBe(DIFF_STDOUT + NEW_FILE_DIFF('ok.md'));
  });

  it('answers with the tracked diff alone when the new files cannot be listed', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = workingGit([], {
      lsFiles: { code: 128, stdout: '', stderr: 'fatal: not a git repository' },
    });
    const app = mountGit(rt.run, git.run);

    const res = await app.request(WORKING_URL);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ diff: DIFF_STDOUT });
    expect(git.calls.some(argv => argv.includes('--no-index'))).toBe(false);
  });

  it('lists no new files for a range between two commits', async () => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = workingGit(['new.md']);
    const app = mountGit(rt.run, git.run);

    const res = await app.request(
      '/api/skills/diff?pack=demo&from=17f8273&to=ed24bc4'
    );

    expect(res.status).toBe(200);
    expect(git.calls.some(argv => argv.includes('ls-files'))).toBe(false);
  });

  it.each([
    ['from=HEAD&to=ed24bc4', 'HEAD against a commit'],
    ['from=17f8273&to=working', 'a commit against the working tree'],
    ['from=working&to=HEAD', 'the pair reversed'],
  ])('refuses %s (%s) and spawns no git', async query => {
    const rt = fakeRt({ code: 0, stdout: PACKS_STDOUT, stderr: '' });
    const git = workingGit([]);
    const app = mountGit(rt.run, git.run);

    const res = await app.request(`/api/skills/diff?pack=demo&${query}`);

    expect(res.status).toBe(400);
    expect(git.run).not.toHaveBeenCalled();
  });
});

describe('skills disable-model-invocation route', () => {
  const PATH = '/api/skills/disable-model-invocation';
  const applied = { names: ['ship'], on: true, applied: true, warnings: [] };
  const refusal = { ok: false, error: 'ship is an internal skill' };

  it.each<[string, Record<string, unknown>]>([
    ['a name shaped like a flag', { pack: 'demo', name: '--on', on: true }],
    ['a name with a path in it', { pack: 'demo', name: '../ship', on: true }],
    ['no name', { pack: 'demo', on: true }],
    ['no pack', { name: 'ship', on: true }],
    ['a pack shaped like a flag', { pack: '--json', name: 'ship', on: true }],
    ['an on that is not a boolean', { pack: 'demo', name: 'ship', on: 'yes' }],
    ['no on', { pack: 'demo', name: 'ship' }],
  ])('%s gives 400 and spawns nothing', async (_, body) => {
    const rt = fakeRt({ code: 0, stdout: '{}', stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, PATH, body);

    expect(res.status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });

  it.each([
    [true, '--on'],
    [false, '--off'],
  ])('on: %s runs the verb with %s and returns its JSON', async (on, flag) => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify(applied),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, PATH, { pack: 'demo', name: 'ship', on });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(applied);
    expect(rt.calls).toEqual([
      [
        'skills',
        'disable-model-invocation',
        'set',
        'ship',
        flag,
        '--pack',
        'demo',
        '--json',
      ],
    ]);
  });

  it('never answers a repeat from the read cache', async () => {
    const rt = fakeRt({
      code: 0,
      stdout: JSON.stringify(applied),
      stderr: '',
    });
    const app = mountSkills(new Hono(), rt.run);
    const body = { pack: 'demo', name: 'ship', on: true };

    await postJson(app, PATH, body);
    await postJson(app, PATH, body);

    expect(rt.run).toHaveBeenCalledTimes(2);
  });

  it.each<[string, RtResult | Error, number]>([
    ['an answer', { code: 0, stdout: '{}', stderr: '' }, 200],
    [
      'a refusal',
      { code: 2, stdout: JSON.stringify(refusal), stderr: '' },
      200,
    ],
    ['no output', { code: 1, stdout: '', stderr: 'no such pack' }, 502],
    ['a thrown spawn', new Error('killed'), 502],
  ])('drops the cached reads after %s', async (_, outcome, status) => {
    let lists = 0;
    const run = vi.fn(async (argv: string[]) => {
      if (isList(argv)) {
        lists += 1;
        return {
          code: 0,
          stdout: surfaceList([
            { name: 'ship', kind: 'compiled', status: 'public' },
          ]),
          stderr: '',
        };
      }
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const app = mountSkills(new Hono(), run);

    await app.request('/api/skills/surface?pack=demo');
    const res = await postJson(app, PATH, {
      pack: 'demo',
      name: 'ship',
      on: true,
    });
    await app.request('/api/skills/surface?pack=demo');

    expect(res.status).toBe(status);
    expect(lists).toBe(2);
  });

  it('passes a refusal through with 200', async () => {
    const rt = fakeRt({ code: 2, stdout: JSON.stringify(refusal), stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, PATH, {
      pack: 'demo',
      name: 'ship',
      on: true,
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(refusal);
  });

  it('passes applied: false through with 200', async () => {
    const report = {
      names: ['ship'],
      on: true,
      applied: false,
      warnings: ['/cache/acme/skills/ship/SKILL.md: read-only, left alone'],
    };
    const rt = fakeRt({ code: 0, stdout: JSON.stringify(report), stderr: '' });
    const app = mountSkills(new Hono(), rt.run);

    const res = await postJson(app, PATH, {
      pack: 'demo',
      name: 'ship',
      on: true,
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(report);
  });

  it('a missing rt is 503', async () => {
    const run = vi.fn(async () => {
      throw new RtNotFoundError(['rt']);
    });
    const app = mountSkills(new Hono(), run);

    const res = await postJson(app, PATH, {
      pack: 'demo',
      name: 'ship',
      on: true,
    });

    expect(res.status).toBe(503);
  });
});

describe('trial', () => {
  const answers = (
    status: unknown,
    packs: unknown = {
      packs: [
        {
          name: 'acme',
          dir: '/orgs/acme/mattstack/teams/acme/plugin',
          layout: 'grouped',
          team: 'acme',
          org: 'acme',
        },
        {
          name: 'legacy',
          dir: '/orgs/acme/mattstack/teams/legacy/plugin',
          layout: 'grouped',
          team: 'legacy',
        },
        {
          name: 'mattstack',
          dir: '/src/plugins/mattstack',
          layout: 'grouped',
          team: null,
        },
      ],
    }
  ) => {
    const calls: string[][] = [];
    const run = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      if (argv[0] === 'team') {
        return status === undefined
          ? {
              code: 2,
              stdout: JSON.stringify({
                contract: 1,
                error: { code: 'ambiguous-team' },
              }),
              stderr: 'Which team?',
            }
          : { code: 0, stdout: JSON.stringify(status), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify(packs), stderr: '' };
    });
    return { run, calls };
  };
  const onTrial = {
    contract: 1,
    slug: 'acme',
    branch: 'try-it',
    dataBranch: 'mattstack',
    trial: true,
  };

  it('names the trial branch and the data branch for a team pack while the org copy is on a trial', async () => {
    const rt = answers(onTrial);
    const app = mountSkills(new Hono(), rt.run);
    const res = await app.request('/api/skills/trial?pack=acme');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      trial: { branch: 'try-it', dataBranch: 'mattstack' },
    });
    expect(rt.calls).toContainEqual([
      'team',
      'status',
      '--team',
      'acme',
      '--json',
    ]);
  });

  it('asks a bare team status when an older rt names no org for the pack', async () => {
    const rt = answers(onTrial);
    const app = mountSkills(new Hono(), rt.run);
    await app.request('/api/skills/trial?pack=legacy');
    expect(rt.calls).toContainEqual(['team', 'status', '--json']);
  });

  it('answers no trial on the data branch', async () => {
    const rt = answers({ ...onTrial, branch: 'mattstack', trial: false });
    const app = mountSkills(new Hono(), rt.run);
    await expect(
      (await app.request('/api/skills/trial?pack=acme')).json()
    ).resolves.toEqual({ trial: null });
  });

  it('answers no trial for a pack outside the org copy', async () => {
    const rt = answers(onTrial);
    const app = mountSkills(new Hono(), rt.run);
    await expect(
      (await app.request('/api/skills/trial?pack=mattstack')).json()
    ).resolves.toEqual({ trial: null });
    expect(rt.calls.some(argv => argv[0] === 'team')).toBe(false);
  });

  it('answers no trial on a Mac with no team', async () => {
    const rt = answers({ contract: 1, mode: 'solo', slug: null });
    const app = mountSkills(new Hono(), rt.run);
    await expect(
      (await app.request('/api/skills/trial?pack=acme')).json()
    ).resolves.toEqual({ trial: null });
  });

  it('answers a failed status read, envelope and all, as a non-2xx { error }, never as no trial', async () => {
    const rt = answers(undefined);
    const app = mountSkills(new Hono(), rt.run);
    const res = await app.request('/api/skills/trial?pack=acme');
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.any(String),
    });
  });

  it('400s without a pack', async () => {
    const rt = answers(onTrial);
    const app = mountSkills(new Hono(), rt.run);
    expect((await app.request('/api/skills/trial')).status).toBe(400);
    expect(rt.run).not.toHaveBeenCalled();
  });
});

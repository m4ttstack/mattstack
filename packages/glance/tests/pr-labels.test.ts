#!/usr/bin/env bun
/**
 * PullRequest.labels: the reads a board builds rows from carry label names.
 *
 * gitlab.com caps a document's complexity at 250 and the currentUser
 * dashboard documents sit at 247, so labels ride a selection added to the
 * board's reads (by author, project, detail, by branch) and stay off the
 * shared MRDashboardFields fragment. A read that never asked for labels
 * leaves the field absent, so a consumer can tell "none" from "not read".
 */
import { describe, expect, test } from 'bun:test';
import { GITLAB_GRAPHQL_DOCUMENTS, GitLabProvider } from '../src/GitLabProvider.ts';
import { GitHubProvider } from '../src/GitHubProvider.ts';
import { getMRDashboardProps } from '../src/MRDashboard.ts';
import type { PullRequest } from '../src/types.ts';
import { ghNode, stubForge, useForgeStub } from './helpers/gh-fill-fixture.ts';

useForgeStub();

function gitlabNode(iid: number, over: Record<string, unknown> = {}) {
  const user = { id: 'gid://gitlab/User/1', username: 'ada', name: 'Ada', avatarUrl: null };
  return {
    id: `gid://gitlab/MergeRequest/${iid}`,
    iid: String(iid),
    projectId: 42,
    title: `MR ${iid}`,
    description: null,
    state: 'opened',
    draft: false,
    conflicts: false,
    detailedMergeStatus: 'MERGEABLE',
    webUrl: `https://gitlab.example/g/p/-/merge_requests/${iid}`,
    sourceBranch: `feat-${iid}`,
    targetBranch: 'main',
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-03T00:00:00Z',
    diffHeadSha: 'abc',
    author: user,
    assignees: { nodes: [] },
    reviewers: { nodes: [] },
    approvedBy: { nodes: [] },
    headPipeline: null,
    mergeabilityChecks: [],
    targetProject: { repository: { rootRef: 'main' } },
    ...over,
  };
}

const LABELS_SELECTION = 'labels(first: 20) { nodes { title } }';

describe('GitLab PullRequest.labels', () => {
  test('the single-MR read maps label titles', async () => {
    const p = new GitLabProvider('https://gitlab.example', 't');
    (p as any).runQuery = async () => ({
      project: { mergeRequest: gitlabNode(7, { labels: { nodes: [{ title: 'ready-for-review' }, { title: 'backend' }] } }) },
    });
    const [pr] = await p.fetchPullRequests({ projectPath: 'g/p', iids: [7] });
    expect(pr!.labels).toEqual(['ready-for-review', 'backend']);
  });

  test('a read that asked for labels and found none maps to an empty list', async () => {
    const p = new GitLabProvider('https://gitlab.example', 't');
    (p as any).runQuery = async () => ({ project: { mergeRequest: gitlabNode(7, { labels: { nodes: [] } }) } });
    const [pr] = await p.fetchPullRequests({ projectPath: 'g/p', iids: [7] });
    expect(pr!.labels).toEqual([]);
  });

  test('a read that never asked for labels leaves the field absent', async () => {
    const p = new GitLabProvider('https://gitlab.example', 't');
    (p as any).runQuery = async () => ({ project: { mergeRequest: gitlabNode(7) } });
    const [pr] = await p.fetchPullRequests({ projectPath: 'g/p', iids: [7] });
    expect(pr!.labels).toBeUndefined();
  });

  test('the board reads select labels and the currentUser dashboard reads do not', () => {
    const docs = GITLAB_GRAPHQL_DOCUMENTS as Record<string, string>;
    const withLabels = Object.keys(docs).filter((k) =>
      /^Glance(MRByAuthor|MRProject|MRDetail$|MRByBranches$)/.test(k),
    );
    expect(withLabels.length).toBe(12);
    for (const k of withLabels) expect(docs[k]).toContain(LABELS_SELECTION);
    for (const k of ['GlanceDashboardAuthored', 'GlanceDashboardReviewing', 'GlanceDashboardAssigned']) {
      expect(docs[k]).not.toContain('labels(');
    }
  });
});

describe('GitLab by-author read pages', () => {
  test('pages by 75 and follows the cursor until the last page', async () => {
    const p = new GitLabProvider('https://gitlab.example', 't');
    const sent: Array<{ query: string; vars: Record<string, unknown> }> = [];
    (p as any).runQuery = async (_op: string, query: string, vars: Record<string, unknown>) => {
      sent.push({ query, vars });
      const page = vars.after == null
        ? { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [gitlabNode(1, { labels: { nodes: [{ title: 'r' }] } })] }
        : { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [gitlabNode(2, { labels: { nodes: [] } })] };
      return { project: { mergeRequests: page } };
    };
    const prs = await p.fetchPullRequests({ projectPath: 'g/p', authorUsernames: ['ada'], state: 'opened' });

    expect(sent[0]!.query).toContain('first: 75');
    expect(sent.map((s) => s.vars.after ?? null)).toEqual([null, 'c1']);
    expect(prs.map((pr) => [pr.iid, pr.labels])).toEqual([[1, ['r']], [2, []]]);
  });

  test('throws on a cursor that does not advance', async () => {
    const p = new GitLabProvider('https://gitlab.example', 't');
    (p as any).runQuery = async () => ({
      project: { mergeRequests: { pageInfo: { hasNextPage: true, endCursor: 'same' }, nodes: [gitlabNode(1)] } },
    });
    await expect(p.fetchPullRequests({ projectPath: 'g/p', authorUsernames: ['ada'], state: 'opened' })).rejects.toThrow(/non-advancing cursor/);
  });
});

describe('GitHub PullRequest.labels', () => {
  test('maps label names from the fill', async () => {
    stubForge({
      fill: () => ({ 7: ghNode({ number: 7, labels: { nodes: [{ name: 'ready-for-review' }, { name: 'backend' }] } }) }),
    });
    const p = new GitHubProvider('https://github.com', 'tok-labels');
    const pr = await p.fetchSingleMR('o/r', 7, null);
    expect(pr!.labels).toEqual(['ready-for-review', 'backend']);
  });

  test('a PR with no labels maps to an empty list', async () => {
    stubForge({ fill: () => ({ 7: ghNode({ number: 7 }) }) });
    const p = new GitHubProvider('https://github.com', 'tok-labels-none');
    const pr = await p.fetchSingleMR('o/r', 7, null);
    expect(pr!.labels).toEqual([]);
  });
});

describe('dashboard props labels', () => {
  const base = { labels: undefined } as Partial<PullRequest>;
  test('pass through', () => {
    const pr = { ...stubPR(), labels: ['ready-for-review'] };
    expect(getMRDashboardProps(pr).labels).toEqual(['ready-for-review']);
  });
  test('default to an empty list', () => {
    expect(getMRDashboardProps({ ...stubPR(), ...base }).labels).toEqual([]);
  });
});

function stubPR(): PullRequest {
  return {
    id: 'gitlab:mr:1', iid: 1, repositoryId: 'gitlab:42', title: 'T', description: null, state: 'opened',
    draft: false, conflicts: false, webUrl: null, sourceBranch: 'feat', targetBranch: 'main',
    createdAt: null, updatedAt: null, sha: null,
    author: { id: 'gitlab:user:1', username: 'a', name: 'a', avatarUrl: null },
    assignees: [], reviewers: [], roles: ['author'], pipeline: null, unresolvedThreadCount: 0,
    approvalsLeft: 0, approved: false, approvedBy: [], diffStats: null, detailedMergeStatus: null,
    autoMergeEnabled: false, autoMergeStrategy: null, mergeUser: null, mergeAfter: null,
    divergedCommitsCount: null, rebaseInProgress: false, mergeOngoing: false, inProgressMergeCommitSha: null,
    mergeError: null, shouldBeRebased: false, mergeabilityChecks: [], blockingMergeRequestsCount: 0,
    approvalsRequired: 0, squash: false, squashOnMerge: false, mergeTrainIndex: null,
  };
}

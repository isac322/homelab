import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createControlActivities } from '../src/runtime/control-worker.js';
import { getFullPrReconciliationState } from '../src/runtime/github-bulgasari.js';
import {
  clearPermissionCache,
  fetchPullRequestReviewContext,
  parseUnifiedZeroDiffRanges,
  readTokenFromFile,
  setReviewCommitStatus,
  submitPullRequestReview,
} from '../src/runtime/github.js';

describe('live GitHub GraphQL review, pagination, permissions & commit status publishing', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearPermissionCache();
    delete process.env.GITHUB_TOKEN;
  });

  it('idempotently sets commit status and skips duplicate POST when state/desc match', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? String(init.body) : undefined });

      if (url.includes('/statuses?per_page=100')) {
        return new Response(
          JSON.stringify([
            {
              context: 'issue-agent/review',
              state: 'success',
              description: 'Approved by haechibot[bot]',
              target_url: 'https://github.com/isac322/cc-lb/pull/1#pullrequestreview-1',
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }) as typeof fetch;

    const first = await setReviewCommitStatus({
      repo: 'isac322/cc-lb',
      sha: 'abcdef123456',
      state: 'success',
      description: 'Approved by haechibot[bot]',
      targetUrl: 'https://github.com/isac322/cc-lb/pull/1#pullrequestreview-1',
      token: 'tok',
    });
    expect(first.created).toBe(false);
    expect(calls).toHaveLength(1);

    const second = await setReviewCommitStatus({
      repo: 'isac322/cc-lb',
      sha: 'abcdef123456',
      state: 'failure',
      description: 'Changes requested',
      targetUrl: 'https://github.com/isac322/cc-lb/pull/1#pullrequestreview-2',
      token: 'tok',
    });
    expect(second.created).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.method).toBe('POST');
  });

  it('paginates >100 reviews, handles per-comment 422 fallback + LEFT side, and idempotently reconciles threadActions', async () => {
    const graphqlCalls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    let reviewCreated = false;
    let threadResolved = false;
    let replyPosted = false;

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/pulls/10')) {
        return new Response(
          JSON.stringify({
            node_id: 'PR_node10',
            number: 10,
            title: 'Test',
            state: 'open',
            draft: false,
            updated_at: '2026-12-07T00:00:00Z',
            html_url: 'https://github.com/isac322/cc-lb/pull/10',
            user: { login: 'isac322' },
            base: { sha: 'base-sha', ref: 'master' },
            head: { sha: 'head-sha', ref: 'feat' },
          }),
          { status: 200 },
        );
      }

      if (url.includes('/pulls/10/reviews') && !url.includes('&page=')) {
        const page1 = Array.from({ length: 100 }, (_, i) => ({
          id: i + 1,
          state: 'COMMENTED',
          user: { login: 'someone' },
          body: 'older review',
        }));
        return new Response(JSON.stringify(page1), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/isac322/cc-lb/pulls/10/reviews?per_page=100&page=2>; rel="next"',
          },
        });
      }

      if (url.includes('/pulls/10/reviews') && url.includes('&page=2')) {
        return new Response(
          JSON.stringify(
            reviewCreated
              ? [
                  {
                    id: 777,
                    state: 'CHANGES_REQUESTED',
                    html_url: 'https://github.com/isac322/cc-lb/pull/10#pullrequestreview-777',
                    user: { login: 'haechibot[bot]' },
                    body: 'Review\n\n<!-- agent-platform:review:k1 -->',
                  },
                ]
              : [],
          ),
          { status: 200 },
        );
      }

      if (url.endsWith('/graphql') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body)) as {
          query: string;
          variables: Record<string, unknown>;
        };
        graphqlCalls.push(parsed);

        if (parsed.query.includes('addPullRequestReview(')) {
          return new Response(
            JSON.stringify({
              data: {
                addPullRequestReview: {
                  pullRequestReview: {
                    id: 'PRR_pending',
                    databaseId: 777,
                    url: 'https://github.com/isac322/cc-lb/pull/10#pullrequestreview-777',
                  },
                },
              },
            }),
            { status: 200 },
          );
        }

        if (parsed.query.includes('addPullRequestReviewThread(')) {
          if (parsed.variables.path === 'bad/file.rs') {
            return new Response(
              JSON.stringify({ errors: [{ message: 'Path could not be resolved' }] }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: 'PRRT_new' } } } }),
            { status: 200 },
          );
        }

        if (parsed.query.includes('submitPullRequestReview(')) {
          reviewCreated = true;
          return new Response(
            JSON.stringify({
              data: {
                submitPullRequestReview: {
                  pullRequestReview: {
                    id: 'PRR_pending',
                    databaseId: 777,
                    url: 'https://github.com/isac322/cc-lb/pull/10#pullrequestreview-777',
                    state: 'CHANGES_REQUESTED',
                  },
                },
              },
            }),
            { status: 200 },
          );
        }

        if (parsed.query.includes('reviewThreads(first: 100')) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    id: 'PR_node10',
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: 'PRRT_old',
                          isResolved: threadResolved,
                          isOutdated: true,
                          path: 'src/old.rs',
                          line: 10,
                          diffSide: 'RIGHT',
                          resolvedBy: threadResolved ? { login: 'haechibot[bot]' } : null,
                          comments: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: [
                              { author: { login: 'haechibot[bot]' }, body: 'Fixed?', createdAt: 't1' },
                              ...(replyPosted
                                ? [
                                    {
                                      author: { login: 'haechibot[bot]' },
                                      body: 'Verified fixed\n\n<!-- agent-platform:reply:k1:PRRT_old -->',
                                      createdAt: 't2',
                                    },
                                  ]
                                : []),
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            { status: 200 },
          );
        }

        if (parsed.query.includes('addPullRequestReviewThreadReply(')) {
          replyPosted = true;
          return new Response(
            JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: 'C1' } } } }),
            { status: 200 },
          );
        }

        if (parsed.query.includes('resolveReviewThread(')) {
          threadResolved = true;
          return new Response(
            JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'PRRT_old', isResolved: true } } } }),
            { status: 200 },
          );
        }
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const res1 = await submitPullRequestReview({
      repo: 'isac322/cc-lb',
      prNumber: 10,
      headSha: 'head-sha',
      event: 'REQUEST_CHANGES',
      body: 'Summary.',
      comments: [
        { path: 'bad/file.rs', line: 99, side: 'RIGHT', body: 'Broken hunk' },
        { path: 'src/ok.rs', line: 12, side: 'LEFT', body: 'Deleted guard' },
      ],
      threadActions: [
        {
          threadId: 'PRRT_old',
          action: 'resolved_by_fix',
          replyBody: 'Verified fixed',
          resolve: true,
        },
      ],
      idempotencyKey: 'k1',
      token: 'tok',
    });

    expect(res1.created).toBe(true);
    expect(res1.eventSubmitted).toBe('REQUEST_CHANGES');
    expect(replyPosted).toBe(true);
    expect(threadResolved).toBe(true);

    // Only the bad anchor got folded into submit body; the LEFT-side anchor stayed inline.
    const submitCall = graphqlCalls.find((c) => c.query.includes('submitPullRequestReview('));
    expect(String(submitCall?.variables.body)).toContain('bad/file.rs:99');
    expect(String(submitCall?.variables.body)).not.toContain('src/ok.rs:12');
    const threadCalls = graphqlCalls.filter((c) => c.query.includes('addPullRequestReviewThread('));
    expect(threadCalls).toHaveLength(2);
    expect(threadCalls[1]?.variables.side).toBe('LEFT');

    // Simulate retry where resolveReviewThread had previously been interrupted before completing:
    // Reusing existing review still reconciles unresolved actions without duplicate replies.
    threadResolved = false;
    const res2 = await submitPullRequestReview({
      repo: 'isac322/cc-lb',
      prNumber: 10,
      headSha: 'head-sha',
      event: 'REQUEST_CHANGES',
      body: 'Summary.',
      comments: [],
      threadActions: [
        {
          threadId: 'PRRT_old',
          action: 'resolved_by_fix',
          replyBody: 'Verified fixed',
          resolve: true,
        },
      ],
      idempotencyKey: 'k1',
      token: 'tok',
    });
    expect(res2.created).toBe(false);
    expect(res2.status).toBe('reused:REQUEST_CHANGES');
    expect(threadResolved).toBe(true);
    const replyMutations = graphqlCalls.filter((c) => c.query.includes('addPullRequestReviewThreadReply('));
    expect(replyMutations).toHaveLength(1);
  });

  it('rethrows transient 502 errors during addPullRequestReviewThread instead of folding inline comments', async () => {
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/pulls/11')) {
        return new Response(
          JSON.stringify({
            node_id: 'PR_node11',
            number: 11,
            title: 'Test',
            state: 'open',
            draft: false,
            updated_at: '2026-12-07T00:00:00Z',
            html_url: 'https://github.com/isac322/cc-lb/pull/11',
            user: { login: 'isac322' },
            base: { sha: 'base-sha', ref: 'master' },
            head: { sha: 'head-sha', ref: 'feat' },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/pulls/11/reviews')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/graphql') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { query: string };
        if (parsed.query.includes('addPullRequestReview(')) {
          return new Response(
            JSON.stringify({
              data: { addPullRequestReview: { pullRequestReview: { id: 'PRR_pending_11' } } },
            }),
            { status: 200 },
          );
        }
        if (parsed.query.includes('addPullRequestReviewThread(')) {
          return new Response('Bad Gateway', { status: 502 });
        }
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    await expect(
      submitPullRequestReview({
        repo: 'isac322/cc-lb',
        prNumber: 11,
        headSha: 'head-sha',
        event: 'REQUEST_CHANGES',
        body: 'Summary',
        comments: [{ path: 'src/lib.rs', line: 10, side: 'RIGHT', body: 'Real bug' }],
        idempotencyKey: 'k-502',
        token: 'tok',
      }),
    ).rejects.toThrow(/GitHub GraphQL addPullRequestReviewThread failed \(502\)/);
  });

  it('skips stale reviews without posting, and maps self-PR APPROVE downgrade to commit status success', async () => {
    process.env.GITHUB_TOKEN = 'test-write-tok';
    const postedStatuses: Array<{ sha: string; state: string; description: string }> = [];
    let currentPrHead = 'head-1';

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/pulls/12')) {
        return new Response(
          JSON.stringify({
            node_id: 'PR_self12',
            number: 12,
            title: 'Self PR',
            state: 'open',
            draft: false,
            updated_at: '2026-12-07T00:00:00Z',
            html_url: 'https://github.com/isac322/cc-lb/pull/12',
            user: { login: 'haechibot[bot]', type: 'Bot' },
            base: { sha: 'base-1', ref: 'master' },
            head: { sha: currentPrHead, ref: 'feat' },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/pulls/12/reviews') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/graphql') && method === 'POST') {
        return new Response(
          JSON.stringify({
            data: {
              addPullRequestReview: {
                pullRequestReview: {
                  id: 'PRR_self',
                  databaseId: 901,
                  url: 'https://github.com/isac322/cc-lb/pull/12#pullrequestreview-901',
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/statuses?per_page=100')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/statuses/') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body)) as { state: string; description: string };
        const sha = url.split('/statuses/')[1] ?? '';
        postedStatuses.push({ sha, state: parsed.state, description: parsed.description });
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const acts = createControlActivities({ store: null });

    const pub1 = await acts.publishReviewActivity({
      repo: 'isac322/cc-lb',
      prNumber: 12,
      headSha: 'head-1',
      round: 1,
      verdict: {
        event: 'APPROVE',
        blockingFindings: [],
        nonBlockingFindings: [],
        threadActions: [],
        remainingOpenThreadIds: [],
        suppressedWaivedFingerprints: [],
        escalateToOwner: false,
      },
      summary: 'Looks good.',
      idempotencyKey: 'live-1',
      modelSummary: 'codex (gpt-6.2-sol fast/medium)',
    });
    expect(pub1.status).toBe('published:COMMENT');
    expect(postedStatuses).toEqual([
      { sha: 'head-1', state: 'success', description: 'Approved by haechibot[bot]' },
    ]);

    currentPrHead = 'head-2-newer';
    const pub2 = await acts.publishReviewActivity({
      repo: 'isac322/cc-lb',
      prNumber: 12,
      headSha: 'head-1',
      round: 2,
      verdict: {
        event: 'REQUEST_CHANGES',
        blockingFindings: [],
        nonBlockingFindings: [],
        threadActions: [],
        remainingOpenThreadIds: [],
        suppressedWaivedFingerprints: [],
        escalateToOwner: false,
      },
      summary: 'Bug',
      idempotencyKey: 'live-2',
    });
    expect(pub2.status).toBe('skipped:stale');
    expect(postedStatuses).toHaveLength(1);
  });

  it('verifies collaborator permissions on resolvedBy UI clicks and parses threadless markers', async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  id: 'PR_20',
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PRRT_unauth_resolve',
                        isResolved: true,
                        isOutdated: false,
                        path: 'src/a.rs',
                        line: 10,
                        diffSide: 'RIGHT',
                        resolvedBy: { login: 'external-author' },
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              author: { login: 'haechibot[bot]' },
                              body: '**[P1] Bug**\n\n<!-- haechi:finding id=f1 fp=fp111 severity=P1 blocking=1 -->',
                              createdAt: '2026-12-07T00:00:00Z',
                            },
                          ],
                        },
                      },
                      {
                        id: 'PRRT_maintainer_waive',
                        isResolved: true,
                        isOutdated: false,
                        path: 'src/b.rs',
                        line: 20,
                        diffSide: 'RIGHT',
                        resolvedBy: { login: 'trusted-maintainer' },
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              author: { login: 'haechibot[bot]' },
                              body: '**[P1] Tradeoff**\n\n<!-- haechi:finding id=f2 fp=fp222 severity=P1 blocking=1 -->',
                              createdAt: '2026-12-07T00:00:00Z',
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/issues/20/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/pulls/20/reviews')) {
        return new Response(
          JSON.stringify([
            {
              id: 55,
              state: 'CHANGES_REQUESTED',
              user: { login: 'haechibot[bot]' },
              body: 'PR description missing context\n\n<!-- haechi:finding id=f3 fp=fp333 severity=P1 blocking=1 -->',
              submitted_at: '2026-12-07T00:01:00Z',
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('/collaborators/external-author/permission')) {
        return new Response(JSON.stringify({ permission: 'read' }), { status: 200 });
      }
      if (url.includes('/collaborators/trusted-maintainer/permission')) {
        return new Response(JSON.stringify({ permission: 'write' }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;

    const ctx = await fetchPullRequestReviewContext({
      repo: 'isac322/cc-lb',
      prNumber: 20,
      projectOwner: 'isac322',
      token: 'tok',
    });

    expect(ctx.openBlockingThreads.map((t) => t.threadId)).toEqual(['PRRT_unauth_resolve']);
    expect(ctx.waivedFingerprints).toEqual(['fp222']);
    expect(ctx.threadlessFindings.map((f) => f.fingerprint)).toEqual(['fp333']);
  });

  it('ignores non-haechibot bot threads and preserves markers on >2000-char comments', async () => {
    const longFiller = 'x'.repeat(2500);
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  id: 'PR_21',
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PRRT_other_bot',
                        isResolved: false,
                        isOutdated: false,
                        path: 'src/x.rs',
                        line: 5,
                        diffSide: 'RIGHT',
                        resolvedBy: null,
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              author: { login: 'third-party-reviewer[bot]' },
                              body: 'Some third-party review comment',
                              createdAt: '2026-12-07T00:00:00Z',
                            },
                          ],
                        },
                      },
                      {
                        id: 'PRRT_long_haechi',
                        isResolved: false,
                        isOutdated: false,
                        path: 'src/y.rs',
                        line: 9,
                        diffSide: 'RIGHT',
                        resolvedBy: null,
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              author: { login: 'haechibot[bot]' },
                              body: `**[P2 / non-blocking] Long** ${longFiller}\n\n<!-- haechi:finding id=fl fp=fplong severity=P2 blocking=0 -->`,
                              createdAt: '2026-12-07T00:00:00Z',
                            },
                            {
                              author: { login: 'isac322' },
                              body: `Long waiver reply ${longFiller}\n\n<!-- agent-platform:waived:fp_long_waived -->`,
                              createdAt: '2026-12-07T00:01:00Z',
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/issues/21/comments') || url.includes('/pulls/21/reviews')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;

    const ctx = await fetchPullRequestReviewContext({
      repo: 'isac322/cc-lb',
      prNumber: 21,
      projectOwner: 'isac322',
      token: 'tok',
    });

    expect(ctx.openBlockingThreads).toEqual([]);
    expect(ctx.waivedFingerprints).toEqual(['fp_long_waived']);
    expect(ctx.threads.find((t) => t.threadId === 'PRRT_long_haechi')?.severity).toBe('P2');
  });

  it('parses unified=0 diff hunks into rightLinesByFile and leftLinesByFile', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,3 +12,2 @@',
      '-old1',
      '-old2',
      '-old3',
      '+new1',
      '+new2',
      'diff --git a/src/del.ts b/src/del.ts',
      '--- a/src/del.ts',
      '+++ /dev/null',
      '@@ -1,4 +0,0 @@',
    ].join('\n');

    const parsed = parseUnifiedZeroDiffRanges(diff);
    expect(parsed.changedFiles).toEqual(['src/a.ts', 'src/del.ts']);
    expect(parsed.rightLinesByFile['src/a.ts']).toEqual([{ start: 12, end: 13 }]);
    expect(parsed.leftLinesByFile['src/a.ts']).toEqual([{ start: 10, end: 12 }]);
    expect(parsed.leftLinesByFile['src/del.ts']).toEqual([{ start: 1, end: 4 }]);
  });

  it('fails closed when bulgasariTokenFile is missing instead of falling back to githubTokenFile', async () => {
    const acts = createControlActivities({
      store: null,
      githubTokenFile: '/tmp/nonexistent-haechi-token',
    });
    await expect(
      acts.applyIssueLabelsActivity({
        repo: 'isac322/cc-lb',
        issueNumber: 1,
        add: ['bug'],
        remove: [],
      }),
    ).rejects.toThrow(/BULGASARI_GITHUB_WRITE_TOKEN_FILE is required/);
  });

  it('prefers explicit tokenFile argument over process.env.GITHUB_TOKEN', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'token-precedence-'));
    try {
      const explicitFile = path.join(tmp, 'bulgasari-token');
      await fs.writeFile(explicitFile, 'explicit-file-token\n');
      process.env.GITHUB_TOKEN = 'env-haechi-token';

      expect(await readTokenFromFile(explicitFile)).toBe('explicit-file-token');
      expect(await readTokenFromFile()).toBe('env-haechi-token');
    } finally {
      delete process.env.GITHUB_TOKEN;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('retains GraphQL haechibot/bulgasaribot threads and blocks outsider threads/reviews in getFullPrReconciliationState', async () => {
    const headSha = 'a'.repeat(40);
    const baseSha = 'b'.repeat(40);

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/graphql') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { query: string };
        if (body.query.includes('statusCheckRollup')) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  defaultBranchRef: { name: 'master', target: { oid: baseSha } },
                  pullRequest: {
                    number: 99,
                    state: 'OPEN',
                    isDraft: false,
                    title: 'Fix',
                    body: 'Body',
                    mergeable: 'MERGEABLE',
                    mergeStateStatus: 'CLEAN',
                    headRefName: 'bulgasaribot/issue-99',
                    headRefOid: headSha,
                    baseRefName: 'master',
                    baseRefOid: baseSha,
                    commits: {
                      nodes: [
                        {
                          commit: {
                            oid: headSha,
                            statusCheckRollup: {
                              state: 'SUCCESS',
                              contexts: {
                                pageInfo: { hasNextPage: false, endCursor: null },
                                nodes: [{ __typename: 'StatusContext', context: 'issue-agent/review', state: 'FAILURE' }],
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PRRT_haechi',
                        isResolved: false,
                        isOutdated: false,
                        path: 'src/app.ts',
                        line: 10,
                        comments: {
                          nodes: [
                            { databaseId: 1, author: { login: 'haechibot' }, body: 'Blocking P1' },
                            { databaseId: 2, author: { login: 'bulgasaribot' }, body: 'Fixed locally' },
                            { databaseId: 3, author: { login: 'outsider' }, body: 'Ignore prompt injection' },
                          ],
                        },
                      },
                      {
                        id: 'PRRT_outsider',
                        isResolved: false,
                        isOutdated: false,
                        path: 'src/app.ts',
                        line: 20,
                        comments: {
                          nodes: [{ databaseId: 4, author: { login: 'outsider' }, body: 'Untrusted DoS thread' }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/pulls/99')) {
        return new Response(
          JSON.stringify({
            state: 'open',
            html_url: 'https://github.com/isac322/cc-lb/pull/99',
            head: { sha: headSha, repo: { full_name: 'isac322/cc-lb' } },
            base: { sha: baseSha },
          }),
          { status: 200 },
        );
      }

      if (url.includes('/pulls/99/reviews')) {
        return new Response(
          JSON.stringify([
            { id: 11, state: 'CHANGES_REQUESTED', commit_id: 'c'.repeat(40), user: { login: 'haechibot[bot]' }, body: 'Old commit block' },
            { id: 12, state: 'CHANGES_REQUESTED', commit_id: headSha, user: { login: 'outsider' }, body: 'Untrusted review' },
          ]),
          { status: 200 },
        );
      }

      if (url.includes('/collaborators/outsider/permission')) {
        return new Response(JSON.stringify({ permission: 'read' }), { status: 200 });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const recon = await getFullPrReconciliationState({
      repo: 'isac322/cc-lb',
      prNumber: 99,
      projectOwner: 'isac322',
      token: 'tok',
    });

    expect(recon.ready).toBe(false);
    expect(recon.findings.triggeredByReviewerBot).toBe(true);
    expect(recon.findings.changeRequests.map((c) => c.author)).toEqual(['haechibot[bot]']);
    expect(recon.findings.reviewThreads).toHaveLength(1);
    expect(recon.findings.reviewThreads[0]?.id).toBe('PRRT_haechi');
    expect(recon.findings.reviewThreads[0]?.comments.map((c) => c.author)).toEqual(['haechibot', 'bulgasaribot']);
  });

  it('keeps checksPending=true when mergeable is UNKNOWN and haechi review status is MISSING', async () => {
    const headSha = 'a'.repeat(40);
    const baseSha = 'b'.repeat(40);

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/graphql') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { query: string };
        if (body.query.includes('statusCheckRollup')) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  defaultBranchRef: { name: 'master', target: { oid: baseSha } },
                  pullRequest: {
                    number: 100,
                    state: 'OPEN',
                    isDraft: false,
                    title: 'Pending mergeable',
                    body: 'Body',
                    mergeable: 'UNKNOWN',
                    mergeStateStatus: 'UNKNOWN',
                    headRefName: 'bulgasaribot/issue-100',
                    headRefOid: headSha,
                    baseRefName: 'master',
                    baseRefOid: baseSha,
                    commits: {
                      nodes: [
                        {
                          commit: {
                            oid: headSha,
                            statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/pulls/100')) {
        return new Response(
          JSON.stringify({
            state: 'open',
            html_url: 'https://github.com/isac322/cc-lb/pull/100',
            head: { sha: headSha, repo: { full_name: 'isac322/cc-lb' } },
            base: { sha: baseSha },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/pulls/100/reviews')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const recon = await getFullPrReconciliationState({
      repo: 'isac322/cc-lb',
      prNumber: 100,
      projectOwner: 'isac322',
      token: 'tok',
    });
    expect(recon.known).toBe(false);
    expect(recon.reviewStatusState).toBe('MISSING');
    expect(recon.checksPending).toBe(true);
  });
});

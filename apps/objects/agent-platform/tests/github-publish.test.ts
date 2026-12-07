import { afterEach, describe, expect, it, vi } from 'vitest';
import { createControlActivities } from '../src/runtime/control-worker.js';
import {
  setReviewCommitStatus,
  submitPullRequestReview,
} from '../src/runtime/github.js';

describe('live GitHub review & commit status publishing', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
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

  it('reuses existing marker review without double-posting and falls back on 422 inline hunk mismatch', async () => {
    let postBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/pulls/10')) {
        return new Response(
          JSON.stringify({
            number: 10,
            title: 'Test',
            state: 'open',
            draft: false,
            updated_at: '2026-12-07T00:00:00Z',
            html_url: 'https://github.com/isac322/cc-lb/pull/10',
            user: { login: 'isac322' },
            base: { sha: 'base-sha', ref: 'main' },
            head: { sha: 'head-sha', ref: 'feat' },
          }),
          { status: 200 },
        );
      }

      if (url.includes('/pulls/10/reviews') && method === 'GET') {
        return new Response(
          JSON.stringify(
            attempt === 0
              ? []
              : [
                  {
                    id: 777,
                    state: 'CHANGES_REQUESTED',
                    html_url: 'https://github.com/isac322/cc-lb/pull/10#pullrequestreview-777',
                    user: { login: 'haechibot[bot]' },
                    body: 'Review\n\n<!-- agent-platform:review:k1 -->',
                  },
                ],
          ),
          { status: 200 },
        );
      }

      if (url.endsWith('/pulls/10/reviews') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        postBodies.push(parsed);
        attempt += 1;
        if (postBodies.length === 1) {
          return new Response(JSON.stringify({ message: 'Path could not be resolved' }), {
            status: 422,
          });
        }
        return new Response(
          JSON.stringify({
            id: 777,
            html_url: 'https://github.com/isac322/cc-lb/pull/10#pullrequestreview-777',
          }),
          { status: 200 },
        );
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const res1 = await submitPullRequestReview({
      repo: 'isac322/cc-lb',
      prNumber: 10,
      headSha: 'head-sha',
      event: 'REQUEST_CHANGES',
      body: 'Found bug.',
      comments: [{ path: 'src/lib.rs', line: 42, body: 'Bug details' }],
      idempotencyKey: 'k1',
      token: 'tok',
    });
    expect(res1.created).toBe(true);
    expect(res1.eventSubmitted).toBe('REQUEST_CHANGES');
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]?.comments).toEqual([]);
    expect(String(postBodies[1]?.body)).toContain('### Findings');
    expect(String(postBodies[1]?.body)).toContain('src/lib.rs:42');

    const res2 = await submitPullRequestReview({
      repo: 'isac322/cc-lb',
      prNumber: 10,
      headSha: 'head-sha',
      event: 'REQUEST_CHANGES',
      body: 'Found bug.',
      comments: [{ path: 'src/lib.rs', line: 42, body: 'Bug details' }],
      idempotencyKey: 'k1',
      token: 'tok',
    });
    expect(res2.created).toBe(false);
    expect(res2.reviewId).toBe('777');
    expect(postBodies).toHaveLength(2);
  });

  it('publishes live review + failure/success status and omits status update when stale head', async () => {
    process.env.GITHUB_TOKEN = 'test-write-tok';
    const postedStatuses: Array<{ sha: string; state: string; description: string }> = [];
    let currentPrHead = 'head-1';

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.endsWith('/pulls/12')) {
        return new Response(
          JSON.stringify({
            number: 12,
            title: 'PR',
            state: 'open',
            draft: false,
            updated_at: '2026-12-07T00:00:00Z',
            html_url: 'https://github.com/isac322/cc-lb/pull/12',
            user: { login: 'isac322' },
            base: { sha: 'base-1', ref: 'main' },
            head: { sha: currentPrHead, ref: 'feat' },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/pulls/12/reviews') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/pulls/12/reviews') && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 901,
            html_url: 'https://github.com/isac322/cc-lb/pull/12#pullrequestreview-901',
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

    const acts = createControlActivities({ store: null, shadowMode: false });

    // APPROVE on live head -> posts review + issue-agent/review success
    const pub1 = await acts.publishReviewActivity({
      repo: 'isac322/cc-lb',
      prNumber: 12,
      headSha: 'head-1',
      round: 1,
      verdict: {
        event: 'APPROVE',
        blockingFindings: [],
        nonBlockingFindings: [],
        escalateToOwner: false,
      },
      summary: 'Looks good.',
      idempotencyKey: 'live-1',
      shadowMode: false,
      modelSummary: 'codex (gpt-6.2-sol fast/medium)',
    });
    expect(pub1.status).toBe('published:APPROVE');
    expect(postedStatuses).toEqual([
      { sha: 'head-1', state: 'success', description: 'Approved by haechibot[bot]' },
    ]);

    // Stale head -> posts review comment with Stale warning, does NOT set status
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
        escalateToOwner: false,
      },
      summary: 'Bug',
      idempotencyKey: 'live-2',
      shadowMode: false,
    });
    expect(pub2.status).toBe('published:REQUEST_CHANGES');
    expect(postedStatuses).toHaveLength(1);
  });
});

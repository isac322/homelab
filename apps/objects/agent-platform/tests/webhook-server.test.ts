import crypto from 'node:crypto';
import type { Client } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';
import {
  type WebhookServerDeps,
  createWebhookServer,
  evaluateMentionGuard,
} from '../src/runtime/webhook-server.js';
import { GitHubTransientError } from '../src/runtime/github.js';
import { draftSignal, synchronizeSignal } from '../src/workflows/pr-review.js';

function signPayload(secret: string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

async function withServer(
  run: (baseUrl: string, mocks: {
    signalWithStart: ReturnType<typeof vi.fn>;
    handleSignal: ReturnType<typeof vi.fn>;
    getHandle: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  options?: { handleError?: Error },
): Promise<void> {
  const signalWithStart = vi.fn().mockResolvedValue(undefined);
  const handleSignal = options?.handleError
    ? vi.fn().mockRejectedValue(options.handleError)
    : vi.fn().mockResolvedValue(undefined);
  const getHandle = vi.fn().mockReturnValue({ signal: handleSignal });

  const temporalClient = {
    workflow: {
      signalWithStart,
      getHandle,
    },
  } as unknown as Pick<Client, 'workflow'>;

  const server = createWebhookServer({
    webhookSecret: 'test-webhook-secret',
    controlTaskQueue: 'agent-control',
    sandboxTaskQueue: 'haechi-sandbox',
    projectOwnerMap: new Map([['isac322/cc-lb', 'isac322']]),
    temporalClient,
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await run(`http://127.0.0.1:${port}`, { signalWithStart, handleSignal, getHandle });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('agent-webhook (@octokit/webhooks)', () => {
  const secret = 'test-webhook-secret';

  it('serves /healthz and returns 404 on unrelated paths', async () => {
    await withServer(async (baseUrl) => {
      const health = await fetch(`${baseUrl}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        status: 'ok',
        role: 'agent-webhook',
        repos: ['isac322/cc-lb'],
        bulgasariEnabled: false,
      });

      const missing = await fetch(`${baseUrl}/unknown`);
      expect(missing.status).toBe(404);
    });
  });

  it('rejects bad HMAC signatures (400) and missing headers (400)', async () => {
    await withServer(async (baseUrl, mocks) => {
      const badSig = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
          'x-github-delivery': 'delivery-bad-sig',
          'x-hub-signature-256': 'sha256=deadbeef',
        },
        body: '{}',
      });
      expect(badSig.status).toBe(400);

      const missingHdr = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
        },
        body: '{}',
      });
      expect(missingHdr.status).toBe(400);
      expect(mocks.signalWithStart).not.toHaveBeenCalled();
    });
  });

  it('enforces Decision D4 Option B guard against spoofed is_author', async () => {
    const owners = new Map([['isac322/cc-lb', 'isac322']]);
    expect(
      evaluateMentionGuard({
        repo: 'isac322/cc-lb',
        projectOwnerMap: owners,
        prAuthor: 'real-pr-author',
        commenter: 'untrusted-outsider',
        body: '@haechibot please re-check',
      }).allowed,
    ).toBe(false);

    await withServer(async (baseUrl, mocks) => {
      const spoofedBody = JSON.stringify({
        action: 'created',
        is_author: true,
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 42,
          base: { sha: 'base-sha' },
          head: { sha: 'head-sha' },
          user: { login: 'real-pr-author' },
        },
        comment: {
          id: 9001,
          body: '@haechibot please re-check',
          user: { login: 'untrusted-outsider' },
        },
      });
      const resSpoofed = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request_review_comment',
          'x-github-delivery': 'delivery-spoofed',
          'x-hub-signature-256': signPayload(secret, spoofedBody),
        },
        body: spoofedBody,
      });
      expect(resSpoofed.status).toBe(200);
      expect(mocks.signalWithStart).not.toHaveBeenCalled();

      const validBody = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 42,
          base: { sha: 'base-sha' },
          head: { sha: 'head-sha' },
          user: { login: 'real-pr-author' },
        },
        comment: {
          id: 9002,
          body: '@haechibot fixed, PTAL',
          user: { login: 'real-pr-author' },
        },
      });
      const resValid = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request_review_comment',
          'x-github-delivery': 'delivery-valid-mention',
          'x-hub-signature-256': signPayload(secret, validBody),
        },
        body: validBody,
      });
      expect(resValid.status).toBe(200);
      expect(mocks.signalWithStart).toHaveBeenCalledTimes(1);
    });
  });

  it('dispatches issue_comment mentions on PRs as owner and ignores non-PR issues', async () => {
    await withServer(async (baseUrl, mocks) => {
      const nonPrIssueBody = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        issue: { number: 100, user: { login: 'someone' } },
        comment: { id: 10, body: '@haechibot ping', user: { login: 'isac322' } },
      });
      const resNonPr = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'delivery-non-pr',
          'x-hub-signature-256': signPayload(secret, nonPrIssueBody),
        },
        body: nonPrIssueBody,
      });
      expect(resNonPr.status).toBe(200);
      expect(mocks.signalWithStart).not.toHaveBeenCalled();

      const prIssueBody = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        issue: {
          number: 101,
          pull_request: { url: 'https://api.github.com/repos/isac322/cc-lb/pulls/101' },
          user: { login: 'contributor' },
        },
        comment: { id: 11, body: '@haechibot recheck', user: { login: 'isac322' } },
      });
      const resPr = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'delivery-pr-owner',
          'x-hub-signature-256': signPayload(secret, prIssueBody),
        },
        body: prIssueBody,
      });
      expect(resPr.status).toBe(200);
      expect(mocks.signalWithStart).toHaveBeenCalledTimes(1);
    });
  });

  it('dispatches synchronize, edited base-ref change, converted_to_draft, and ignores unregistered repos / ping', async () => {
    await withServer(async (baseUrl, mocks) => {
      const pingBody = JSON.stringify({ zen: 'keep it simple' });
      const resPing = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'ping',
          'x-github-delivery': 'delivery-ping',
          'x-hub-signature-256': signPayload(secret, pingBody),
        },
        body: pingBody,
      });
      expect(resPing.status).toBe(200);

      const unregisteredBody = JSON.stringify({
        action: 'synchronize',
        repository: { full_name: 'isac322/unregistered' },
        pull_request: {
          number: 7,
          draft: false,
          state: 'open',
          base: { sha: 'b' },
          head: { sha: 'h' },
          user: { login: 'isac322' },
        },
      });
      const resUnreg = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'delivery-unreg',
          'x-hub-signature-256': signPayload(secret, unregisteredBody),
        },
        body: unregisteredBody,
      });
      expect(resUnreg.status).toBe(200);
      expect(mocks.signalWithStart).not.toHaveBeenCalled();

      const syncBody = JSON.stringify({
        action: 'synchronize',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 1390,
          draft: false,
          state: 'open',
          base: { sha: 'base-1390' },
          head: { sha: 'head-1390' },
          user: { login: 'renovate[bot]', type: 'Bot' },
        },
      });
      await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'delivery-sync',
          'x-hub-signature-256': signPayload(secret, syncBody),
        },
        body: syncBody,
      });
      expect(mocks.signalWithStart).toHaveBeenCalledTimes(1);

      // pull_request.edited without changes.base is ignored; with changes.base dispatches synchronizeSignal.
      const editTitleOnly = JSON.stringify({
        action: 'edited',
        changes: { title: { from: 'old' } },
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 1390,
          draft: false,
          state: 'open',
          base: { sha: 'base-1390' },
          head: { sha: 'head-1390' },
          user: { login: 'isac322' },
        },
      });
      await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'delivery-edit-title',
          'x-hub-signature-256': signPayload(secret, editTitleOnly),
        },
        body: editTitleOnly,
      });
      expect(mocks.signalWithStart).toHaveBeenCalledTimes(1);

      const editBase = JSON.stringify({
        action: 'edited',
        changes: { base: { ref: { from: 'dev' }, sha: { from: 'old-base' } } },
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 1390,
          draft: false,
          state: 'open',
          base: { sha: 'new-base' },
          head: { sha: 'head-1390' },
          user: { login: 'isac322' },
        },
      });
      await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'delivery-edit-base',
          'x-hub-signature-256': signPayload(secret, editBase),
        },
        body: editBase,
      });
      expect(mocks.signalWithStart).toHaveBeenCalledTimes(2);
      expect(mocks.signalWithStart.mock.calls[1]?.[1]?.signal).toBe(synchronizeSignal);

      const draftBody = JSON.stringify({
        action: 'converted_to_draft',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 1390,
          draft: true,
          state: 'open',
        },
      });
      const resDraft = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'delivery-draft',
          'x-hub-signature-256': signPayload(secret, draftBody),
        },
        body: draftBody,
      });
      expect(resDraft.status).toBe(200);
      expect(mocks.handleSignal).toHaveBeenCalledWith(draftSignal);
    });
  });

  it('signals closedSignal on pull_request.closed and absorbs missing workflow errors', async () => {
    await withServer(
      async (baseUrl, mocks) => {
        const closedBody = JSON.stringify({
          action: 'closed',
          repository: { full_name: 'isac322/cc-lb' },
          pull_request: {
            number: 1458,
            state: 'closed',
          },
        });
        const res = await fetch(`${baseUrl}/webhooks/github`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-github-event': 'pull_request',
            'x-github-delivery': 'delivery-closed',
            'x-hub-signature-256': signPayload(secret, closedBody),
          },
          body: closedBody,
        });
        expect(res.status).toBe(200);
        expect(mocks.getHandle).toHaveBeenCalledWith('pr-review:isac322/cc-lb#1458');
        expect(mocks.handleSignal).toHaveBeenCalledTimes(1);
      },
      { handleError: new Error('workflow execution not found') },
    );
  });

  it('serves /webhooks/github/bulgasaribot with HMAC verification, 503 trust gate, issue_comment issueBody, and fork PR guard', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const signalWithStart = vi.fn().mockResolvedValue(undefined);
    const getHandle = vi.fn().mockReturnValue({ signal: vi.fn().mockResolvedValue(undefined) });
    const temporalClient = {
      workflow: { start, signalWithStart, getHandle },
    } as unknown as Pick<Client, 'workflow'>;

    let throwTrust = false;
    const server = createWebhookServer({
      webhookSecret: 'haechi-secret',
      bulgasariWebhookSecret: 'bulgasari-secret',
      controlTaskQueue: 'agent-control',
      sandboxTaskQueue: 'haechi-sandbox',
      builderTaskQueue: 'bulgasari-builder',
      projectOwnerMap: new Map([['isac322/cc-lb', 'isac322']]),
      temporalClient,
      trustedLookup: async (_repo, login) => {
        if (throwTrust) {
          const { TrustUnavailableError } = await import('../src/bulgasari/intake.js');
          throw new TrustUnavailableError('GitHub 503');
        }
        return login === 'isac322';
      },
      pullRequestLookup: async () => ({
        number: 88,
        headRef: 'bulgasaribot/issue-12',
        headSha: 'a'.repeat(40),
        headRepoFullName: 'forker/cc-lb', // fork repo must be ignored!
      }),
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

      // 1. Bad signature -> 401
      const badRes = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'x-github-event': 'ping',
          'x-github-delivery': 'd-bad',
          'x-hub-signature-256': 'sha256=0000',
        },
        body: '{}',
      });
      expect(badRes.status).toBe(401);

      // 2. Signed ping -> 200
      const pingRes = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'x-github-event': 'ping',
          'x-github-delivery': 'd-ping',
          'x-hub-signature-256': signPayload('bulgasari-secret', '{}'),
        },
        body: '{}',
      });
      expect(pingRes.status).toBe(200);

      // 3. Trust unavailable -> 503
      throwTrust = true;
      const mentionBody = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'isac322', type: 'User' },
        issue: { number: 12, title: 'T', body: 'orig issue body', user: { login: 'isac322' }, labels: [] },
        comment: { id: 91, body: '@bulgasaribot check this', user: { login: 'isac322', type: 'User' } },
      });
      const err503 = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'd-503',
          'x-hub-signature-256': signPayload('bulgasari-secret', mentionBody),
        },
        body: mentionBody,
      });
      expect(err503.status).toBe(503);

      // 4. Valid issue_comment mention -> preserves issueBody in workflow start arg & comment in signal
      throwTrust = false;
      const okComment = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'd-comment-ok',
          'x-hub-signature-256': signPayload('bulgasari-secret', mentionBody),
        },
        body: mentionBody,
      });
      expect(okComment.status).toBe(202);
      expect(signalWithStart).toHaveBeenCalledTimes(1);
      const swsCall = signalWithStart.mock.calls[0]![1];
      expect(swsCall.args[0].body).toBe('orig issue body');
      expect(swsCall.signalArgs[0].body).toBe('@bulgasaribot check this');

      // 5. Fork PR comment is rejected as pull_request_not_managed
      const forkPrComment = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'isac322', type: 'User' },
        issue: {
          number: 88,
          title: 'Fork PR',
          pull_request: { url: 'https://api.github.com/repos/isac322/cc-lb/pulls/88' },
          user: { login: 'forker' },
        },
        comment: { id: 92, body: '@bulgasaribot fix', user: { login: 'isac322', type: 'User' } },
      });
      const forkRes = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'd-fork-pr',
          'x-hub-signature-256': signPayload('bulgasari-secret', forkPrComment),
        },
        body: forkPrComment,
      });
      expect(forkRes.status).toBe(202);
      expect(await forkRes.json()).toEqual({ ok: true, status: 'pull_request_not_managed' });

      // 6. Redelivery with same delivery ID after 503 succeeds instead of being dropped as duplicate
      const retry503Res = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'd-503',
          'x-hub-signature-256': signPayload('bulgasari-secret', mentionBody),
        },
        body: mentionBody,
      });
      expect(retry503Res.status).toBe(202);
      expect(await retry503Res.json()).toEqual({ ok: true, status: 'queued', kind: 'issue_comment' });

      // 7. issue_opened handles WorkflowExecutionAlreadyStartedError gracefully without crashing
      const dupErr = Object.assign(new Error('Workflow execution already started'), {
        name: 'WorkflowExecutionAlreadyStartedError',
      });
      start.mockRejectedValueOnce(dupErr);
      const dupOpenedBody = JSON.stringify({
        action: 'opened',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'collaborator', type: 'User' },
        issue: { number: 77, title: 'Collab issue', body: 'details', user: { login: 'collaborator' }, labels: [] },
      });
      const dupOpenedServer = createWebhookServer({
        webhookSecret: 'haechi-secret',
        bulgasariWebhookSecret: 'bulgasari-secret',
        controlTaskQueue: 'agent-control',
        sandboxTaskQueue: 'haechi-sandbox',
        builderTaskQueue: 'bulgasari-builder',
        projectOwnerMap: new Map([['isac322/cc-lb', 'isac322']]),
        temporalClient,
        trustedLookup: async (_repo, login) => login === 'collaborator' || login === 'isac322',
      });
      await new Promise<void>((resolve) => dupOpenedServer.listen(0, '127.0.0.1', resolve));
      try {
        const dAddr = dupOpenedServer.address();
        const dUrl = `http://127.0.0.1:${typeof dAddr === 'object' && dAddr ? dAddr.port : 0}`;
        const dupRes = await fetch(`${dUrl}/webhooks/github/bulgasaribot`, {
          method: 'POST',
          headers: {
            'x-github-event': 'issues',
            'x-github-delivery': 'd-opened-dup',
            'x-hub-signature-256': signPayload('bulgasari-secret', dupOpenedBody),
          },
          body: dupOpenedBody,
        });
        expect(dupRes.status).toBe(200);
        expect(await dupRes.json()).toEqual({
          ok: true,
          status: 'already_running',
          kind: 'issue_opened',
        });
      } finally {
        await new Promise<void>((resolve) => dupOpenedServer.close(() => resolve()));
      }

      // 8. Non-NotFound Temporal outages return 5xx and allow webhook retry, while WorkflowNotFoundError returns 202/200.
      const signalMock = vi.fn();
      const closeOutageClient = {
        workflow: {
          signalWithStart,
          start,
          getHandle: () => ({ signal: signalMock }),
        },
      } as unknown as WebhookServerDeps['temporalClient'];

      const outageServer = createWebhookServer({
        webhookSecret: 'haechi-secret',
        bulgasariWebhookSecret: 'bulgasari-secret',
        controlTaskQueue: 'agent-control',
        sandboxTaskQueue: 'haechi-sandbox',
        builderTaskQueue: 'bulgasari-builder',
        projectOwnerMap: new Map([['isac322/cc-lb', 'isac322']]),
        temporalClient: closeOutageClient,
        trustedLookup: async (_repo, login) => login === 'isac322',
      });
      await new Promise<void>((resolve) => outageServer.listen(0, '127.0.0.1', resolve));
      try {
        const oAddr = outageServer.address();
        const oUrl = `http://127.0.0.1:${typeof oAddr === 'object' && oAddr ? oAddr.port : 0}`;
        const issueClosedPayload = JSON.stringify({
          action: 'closed',
          repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
          sender: { login: 'isac322', type: 'User' },
          issue: { number: 88, title: 'Closed issue', body: 'desc', user: { login: 'isac322' }, labels: [] },
        });

        signalMock.mockRejectedValueOnce(new Error('Temporal cluster unavailable'));
        const close503 = await fetch(`${oUrl}/webhooks/github/bulgasaribot`, {
          method: 'POST',
          headers: {
            'x-github-event': 'issues',
            'x-github-delivery': 'd-close-outage',
            'x-hub-signature-256': signPayload('bulgasari-secret', issueClosedPayload),
          },
          body: issueClosedPayload,
        });
        expect(close503.status).toBe(503);

        // Retry same delivery ID must succeed once Temporal recovers (and ignore WorkflowNotFoundError)
        const notFoundErr = Object.assign(new Error('workflow not found'), { name: 'WorkflowNotFoundError' });
        signalMock.mockRejectedValueOnce(notFoundErr);
        const closeRetryOk = await fetch(`${oUrl}/webhooks/github/bulgasaribot`, {
          method: 'POST',
          headers: {
            'x-github-event': 'issues',
            'x-github-delivery': 'd-close-outage',
            'x-hub-signature-256': signPayload('bulgasari-secret', issueClosedPayload),
          },
          body: issueClosedPayload,
        });
        expect(closeRetryOk.status).toBe(202);

        const prClosedPayload = JSON.stringify({
          action: 'closed',
          repository: { full_name: 'isac322/cc-lb' },
          pull_request: {
            number: 99,
            draft: false,
            state: 'closed',
            base: { sha: 'b' },
            head: { sha: 'h' },
            user: { login: 'isac322' },
          },
        });
        signalMock.mockRejectedValueOnce(new Error('Temporal gRPC unavailable'));
        const haechi500 = await fetch(`${oUrl}/webhooks/github`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-github-event': 'pull_request',
            'x-github-delivery': 'd-haechi-close-outage',
            'x-hub-signature-256': signPayload('haechi-secret', prClosedPayload),
          },
          body: prClosedPayload,
        });
        expect(haechi500.status).toBeGreaterThanOrEqual(500);
      } finally {
        await new Promise<void>((resolve) => outageServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('disables auto-review on external fork PRs while allowing trusted maintainer mentions, and prevents passive signals from starting new lifecycle workflows', async () => {
    const signalWithStart = vi.fn().mockResolvedValue(undefined);
    const start = vi.fn().mockResolvedValue(undefined);
    const passiveSignal = vi.fn().mockResolvedValue(undefined);
    const getHandle = vi.fn().mockReturnValue({ signal: passiveSignal });

    const server = createWebhookServer({
      webhookSecret: 'haechi-secret',
      bulgasariWebhookSecret: 'bulgasari-secret',
      controlTaskQueue: 'agent-control',
      sandboxTaskQueue: 'haechi-sandbox',
      builderTaskQueue: 'bulgasari-builder',
      projectOwnerMap: new Map([['isac322/cc-lb', 'isac322']]),
      temporalClient: {
        workflow: { signalWithStart, start, getHandle },
      } as unknown as WebhookServerDeps['temporalClient'],
      trustedLookup: async (_repo, login) => login === 'isac322' || login === 'trusted-dev',
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

      // 1. External fork PR synchronize must NOT auto-start haechi review
      const forkSyncBody = JSON.stringify({
        action: 'synchronize',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 901,
          draft: false,
          state: 'open',
          base: { sha: 'a'.repeat(40) },
          head: { sha: 'b'.repeat(40), repo: { full_name: 'contributor/cc-lb' } },
          user: { login: 'contributor' },
        },
      });
      const forkSyncRes = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'd-fork-sync',
          'x-hub-signature-256': signPayload('haechi-secret', forkSyncBody),
        },
        body: forkSyncBody,
      });
      expect(forkSyncRes.status).toBe(200);
      expect(signalWithStart).not.toHaveBeenCalled();

      // 2. Untrusted fork PR author mentioning @haechibot is rejected
      const untrustedForkMention = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 901,
          state: 'open',
          draft: false,
          user: { login: 'contributor' },
          base: { sha: 'a'.repeat(40) },
          head: { sha: 'b'.repeat(40), repo: { full_name: 'contributor/cc-lb' } },
        },
        comment: { id: 101, user: { login: 'contributor' }, body: '@haechibot please review' },
      });
      await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request_review_comment',
          'x-github-delivery': 'd-fork-untrusted',
          'x-hub-signature-256': signPayload('haechi-secret', untrustedForkMention),
        },
        body: untrustedForkMention,
      });
      expect(signalWithStart).not.toHaveBeenCalled();

      // 3. Owner/trusted mention on external fork PR triggers haechi review
      const trustedForkMention = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 901,
          state: 'open',
          draft: false,
          user: { login: 'contributor' },
          base: { sha: 'a'.repeat(40) },
          head: { sha: 'b'.repeat(40), repo: { full_name: 'contributor/cc-lb' } },
        },
        comment: { id: 102, user: { login: 'isac322' }, body: '@haechibot please review' },
      });
      await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request_review_comment',
          'x-github-delivery': 'd-fork-owner',
          'x-hub-signature-256': signPayload('haechi-secret', trustedForkMention),
        },
        body: trustedForkMention,
      });
      expect(signalWithStart).toHaveBeenCalledTimes(1);

      // 4. Bulgasari passive pull_request.closed uses getHandle().signal (never signalWithStart)
      const bulgClosedBody = JSON.stringify({
        action: 'closed',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'isac322', type: 'User' },
        pull_request: {
          number: 902,
          state: 'closed',
          draft: false,
          user: { login: 'bulgasaribot[bot]' },
          head: { ref: 'bulgasaribot/issue-77', sha: 'c'.repeat(40), repo: { full_name: 'isac322/cc-lb' } },
        },
      });
      const bulgClosedRes = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'd-bulg-closed',
          'x-hub-signature-256': signPayload('bulgasari-secret', bulgClosedBody),
        },
        body: bulgClosedBody,
      });
      expect(bulgClosedRes.status).toBe(202);
      expect(signalWithStart).toHaveBeenCalledTimes(1);
      expect(getHandle).toHaveBeenCalledWith('issue-lifecycle:isac322/cc-lb#77');
      expect(passiveSignal).toHaveBeenCalled();

      // 5. Malformed X-GitHub-Delivery header is rejected with 400
      const badDeliveryRes = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'bad/delivery?id',
          'x-hub-signature-256': signPayload('bulgasari-secret', bulgClosedBody),
        },
        body: bulgClosedBody,
      });
      expect(badDeliveryRes.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns 503 permission_unavailable on transient trustedLookup failure and fails closed on issue_comment pullRequestLookup failure', async () => {
    const signalWithStart = vi.fn().mockResolvedValue(undefined);
    const server = createWebhookServer({
      webhookSecret: 'haechi-secret',
      bulgasariWebhookSecret: 'bulgasari-secret',
      controlTaskQueue: 'agent-control',
      sandboxTaskQueue: 'haechi-sandbox',
      builderTaskQueue: 'bulgasari-builder',
      projectOwnerMap: new Map([['isac322/cc-lb', 'isac322']]),
      temporalClient: {
        workflow: {
          signalWithStart,
          start: vi.fn().mockResolvedValue(undefined),
          getHandle: vi.fn().mockReturnValue({ signal: vi.fn().mockResolvedValue(undefined) }),
        },
      } as unknown as WebhookServerDeps['temporalClient'],
      trustedLookup: async (_repo, login) => {
        if (login === 'transient-user') {
          throw new GitHubTransientError('GitHub API 503');
        }
        return login === 'trusted-dev';
      },
      pullRequestLookup: async () => {
        throw new Error('GitHub PR lookup timed out');
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

      // 1. Bulgasari collaborator lookup transient failure -> HTTP 503 (never 500)
      const bulgOpenedBody = JSON.stringify({
        action: 'opened',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'transient-user', type: 'User' },
        issue: {
          number: 88,
          title: 'Bug report',
          user: { login: 'transient-user', type: 'User' },
          labels: [],
        },
      });
      const transientRes = await fetch(`${baseUrl}/webhooks/github/bulgasaribot`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issues',
          'x-github-delivery': 'd-bulg-transient',
          'x-hub-signature-256': signPayload('bulgasari-secret', bulgOpenedBody),
        },
        body: bulgOpenedBody,
      });
      expect(transientRes.status).toBe(503);
      expect(await transientRes.json()).toMatchObject({ error: 'permission_unavailable' });

      // 2. issue_comment.created: non-owner prAuthor fails closed when pullRequestLookup rejects
      const untrustedIssueComment = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        issue: {
          number: 903,
          pull_request: { url: 'https://api.github.com/repos/isac322/cc-lb/pulls/903' },
          user: { login: 'external-author' },
        },
        comment: { id: 301, body: '@haechibot check please', user: { login: 'external-author' } },
      });
      const failClosedRes = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'd-issue-comment-fail-closed',
          'x-hub-signature-256': signPayload('haechi-secret', untrustedIssueComment),
        },
        body: untrustedIssueComment,
      });
      expect(failClosedRes.status).toBe(200);
      expect(signalWithStart).not.toHaveBeenCalled();

      // 3. issue_comment.created: confirmed trusted maintainer still triggers even if pullRequestLookup rejects
      const trustedIssueComment = JSON.stringify({
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        issue: {
          number: 903,
          pull_request: { url: 'https://api.github.com/repos/isac322/cc-lb/pulls/903' },
          user: { login: 'external-author' },
        },
        comment: { id: 302, body: '@haechibot check please', user: { login: 'trusted-dev' } },
      });
      const trustedRes = await fetch(`${baseUrl}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'issue_comment',
          'x-github-delivery': 'd-issue-comment-trusted',
          'x-hub-signature-256': signPayload('haechi-secret', trustedIssueComment),
        },
        body: trustedIssueComment,
      });
      expect(trustedRes.status).toBe(200);
      expect(signalWithStart).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

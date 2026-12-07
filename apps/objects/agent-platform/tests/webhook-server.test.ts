import crypto from 'node:crypto';
import type { Client } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';
import {
  createWebhookServer,
  evaluateMentionGuard,
} from '../src/runtime/webhook-server.js';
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
    port: 0,
    shadowMode: true,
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
        shadowMode: true,
        repos: ['isac322/cc-lb'],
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
});

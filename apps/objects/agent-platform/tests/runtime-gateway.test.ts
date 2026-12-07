import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAgentGatewayServer,
  evaluateGitHubWebhook,
  findClosedTrackedPrKeys,
  verifyGitHubSignature,
} from '../src/runtime/agent-gateway.js';
import { createHindsightBrokerServer } from '../src/runtime/hindsight-broker.js';

describe('agent-gateway security & D4 guard', () => {
  const secret = 'test-webhook-secret';
  const owners = new Map([['isac322/cc-lb', 'isac322']]);

  it('validates GitHub X-Hub-Signature-256 HMAC strictly', () => {
    const body = Buffer.from('{"hello":"world"}');
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(verifyGitHubSignature(body, sig, secret).valid).toBe(true);
    expect(verifyGitHubSignature(body, 'sha256=deadbeef', secret).valid).toBe(false);
    expect(verifyGitHubSignature(body, undefined, secret).valid).toBe(false);
  });

  it('blocks spoofed pull_request_review_comment is_author bypass (Decision D4 Option B)', () => {
    // Non-author outsider spoofing `is_author: true` in payload
    const spoofed = evaluateGitHubWebhook(
      'pull_request_review_comment',
      {
        action: 'created',
        is_author: true,
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 42,
          base: { sha: 'base' },
          head: { sha: 'head' },
          user: { login: 'real-pr-author' },
        },
        comment: {
          id: 9001,
          body: '@haechibot please re-check',
          user: { login: 'untrusted-outsider' },
        },
      },
      owners,
    );
    expect(spoofed.accepted).toBe(false);
    expect(spoofed.reason).toContain('D4 guard');

    // Genuine PR author mentioning @haechibot is accepted
    const validAuthor = evaluateGitHubWebhook(
      'pull_request_review_comment',
      {
        action: 'created',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 42,
          base: { sha: 'base' },
          head: { sha: 'head' },
          user: { login: 'real-pr-author' },
        },
        comment: {
          id: 9002,
          body: '@haechibot fixed, PTAL',
          user: { login: 'real-pr-author' },
        },
      },
      owners,
    );
    expect(validAuthor.accepted).toBe(true);
    expect(validAuthor.signalType).toBe('mention');
  });

  it('enforces HMAC on POST /webhooks/github endpoint', async () => {
    const server = createAgentGatewayServer({
      port: 0,
      shadowMode: true,
      webhookSecret: secret,
      controlTaskQueue: 'agent-control',
      sandboxTaskQueue: 'haechi-sandbox',
      projectOwnerMap: owners,
      store: null,
      temporalClient: null,
      triggerPullRequestShadow: async () => ({ workflowId: 'test-wf' }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const badRes = await fetch(`http://127.0.0.1:${port}/webhooks/github`, {
        method: 'POST',
        headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=bad' },
        body: '{}',
      });
      expect(badRes.status).toBe(401);

      const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(healthRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('dispatches pull_request.closed events to close the PR workflow', () => {
    const closed = evaluateGitHubWebhook(
      'pull_request',
      {
        action: 'closed',
        repository: { full_name: 'isac322/cc-lb' },
        pull_request: {
          number: 1458,
          state: 'closed',
        },
      },
      owners,
    );
    expect(closed.accepted).toBe(true);
    expect(closed.signalType).toBe('closed');
    expect(closed.workflowId).toBe('pr-review:isac322/cc-lb#1458');
  });

  it('detects closed PRs from Shadow poller seen map while respecting repo boundaries and page truncation', () => {
    const seen = {
      'isac322/cc-lb#992': 'sha-992',
      'isac322/cc-lb#1458': 'sha-1458',
      'isac322/cc-lb#1459': 'sha-1459',
      'isac322/krema#10': 'sha-krema-10',
    };
    const openSet = new Set([992, 1459]);

    const closed = findClosedTrackedPrKeys('isac322/cc-lb', seen, openSet, false);
    expect(closed).toEqual([
      {
        mapKey: 'isac322/cc-lb#1458',
        prNumber: 1458,
        workflowId: 'pr-review:isac322/cc-lb#1458',
      },
    ]);

    expect(findClosedTrackedPrKeys('isac322/cc-lb', seen, openSet, true)).toEqual([]);
  });
});

describe('hindsight-broker bank allowlist & shadow retain dry-run', () => {
  let mockHindsight: http.Server;
  let broker: http.Server;
  let brokerPort = 0;

  beforeAll(async () => {
    mockHindsight = http.createServer((req, res) => {
      if (req.url?.includes('/memories/recall')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [{ id: 'm1', text: 'Use sqlx-prepare', tags: ['bot:haechi'] }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockHindsight.listen(0, '127.0.0.1', resolve));
    const upPort = (mockHindsight.address() as { port: number }).port;

    broker = createHindsightBrokerServer({
      port: 0,
      hindsightApiUrl: `http://127.0.0.1:${upPort}`,
      hindsightApiKey: 'hs-secret',
      brokerAuthToken: 'broker-secret',
      shadowMode: true,
    });
    await new Promise<void>((resolve) => broker.listen(0, '127.0.0.1', resolve));
    brokerPort = (broker.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => broker?.close(() => resolve()));
    await new Promise<void>((resolve) => mockHindsight?.close(() => resolve()));
  });

  it('rejects unauthenticated or non-repo bank recall, allows valid bank, and dry-runs retain in shadowMode', async () => {
    const unauth = await fetch(`http://127.0.0.1:${brokerPort}/recall`, { method: 'POST', body: '{}' });
    expect(unauth.status).toBe(401);

    const badBank = await fetch(`http://127.0.0.1:${brokerPort}/recall`, {
      method: 'POST',
      headers: { Authorization: 'Bearer broker-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank: 'personal-private-bank', query: 'secrets' }),
    });
    expect(badBank.status).toBe(403);

    const okRecall = await fetch(`http://127.0.0.1:${brokerPort}/recall`, {
      method: 'POST',
      headers: { Authorization: 'Bearer broker-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank: 'repo--isac322--cc-lb', query: 'sqlx check' }),
    });
    expect(okRecall.status).toBe(200);
    const data = (await okRecall.json()) as { items: Array<{ content: string }> };
    expect(data.items[0]?.content).toContain('sqlx');

    const shadowRetain = await fetch(`http://127.0.0.1:${brokerPort}/retain`, {
      method: 'POST',
      headers: { Authorization: 'Bearer broker-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank: 'repo--isac322--cc-lb', summary: 'test note' }),
    });
    expect(shadowRetain.status).toBe(200);
    const retainJson = (await shadowRetain.json()) as { shadowDryRun: boolean };
    expect(retainJson.shadowDryRun).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import {
  createAgentGatewayServer,
  findClosedTrackedPrKeys,
} from '../src/runtime/agent-gateway.js';

describe('agent-gateway shadow dashboard & poller', () => {
  const owners = new Map([['isac322/cc-lb', 'isac322']]);

  it('serves /healthz and rejects moved /webhooks/github with 404', async () => {
    const server = createAgentGatewayServer({
      port: 0,
      shadowMode: true,
      projectOwnerMap: owners,
      store: null,
      triggerPullRequestShadow: async () => ({ workflowId: 'test-wf' }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(healthRes.status).toBe(200);
      const body = (await healthRes.json()) as { role?: string };
      expect(body.role).toBe('agent-gateway');

      const webhookRes = await fetch(`http://127.0.0.1:${port}/webhooks/github`, {
        method: 'POST',
        headers: { 'x-github-event': 'pull_request' },
        body: '{}',
      });
      expect(webhookRes.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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

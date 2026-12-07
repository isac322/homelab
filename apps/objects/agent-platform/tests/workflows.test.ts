import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Context } from '@temporalio/activity';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import type { BulgasariActivities, HaechiActivities } from '../src/activities/index.js';
import {
  ciResultSignal,
  getIssueStateQuery,
  issueLifecycleWorkflow,
} from '../src/workflows/issue-lifecycle.js';
import {
  closedSignal as prClosedSignal,
  getReviewStateQuery,
  mentionSignal,
  prReviewWorkflow,
  synchronizeSignal,
} from '../src/workflows/pr-review.js';

let testEnv: TestWorkflowEnvironment;
let workflowBundle: Awaited<ReturnType<typeof bundleWorkflowCode>>;

beforeAll(async () => {
  testEnv = await TestWorkflowEnvironment.createTimeSkipping();
  const workflowsPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../src/workflows/index.ts',
  );
  workflowBundle = await bundleWorkflowCode({ workflowsPath });
}, 60000);

afterAll(async () => {
  await testEnv?.teardown();
});

describe('Temporal Entity Workflows', () => {
  it('prReviewWorkflow cancels active lenses on synchronize, handles clean carryover, and retries 502 publish', async () => {
    let publishCalls = 0;
    let carryoverPublishSeen = false;
    const statusStates: string[] = [];
    let resolveSha1Started!: () => void;
    const sha1Started = new Promise<void>((res) => {
      resolveSha1Started = res;
    });
    let sha1Aborted = false;

    const mockHaechiActivities: HaechiActivities = {
      async preflightPrActivity(input) {
        if (input.previousPatchIds?.length && input.previousPatchIds.join(',') === input.currentPatchIds?.join(',')) {
          return {
            shouldReview: false,
            skipReason: 'clean_carryover',
            carryoverApproved: true,
            projectOwner: 'isac322',
            baseRef: 'main',
            changedFiles: ['src/lib.rs'],
            currentPatchIds: input.currentPatchIds ?? [],
          };
        }
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'main',
          baseSha: input.baseSha || 'resolved-base-sha',
          headSha: input.headSha || 'resolved-head-sha',
          changedFiles: ['src/lib.rs'],
          currentPatchIds: input.currentPatchIds ?? ['patch-1'],
          reviewTier: 'deep',
          reasoningEffort: 'high',
          enableCodeGraph: true,
          tierTriggers: ['high-risk-path'],
        };
      },
      async runCodexReviewActivity(input) {
        expect(input.baseSha).toBeTruthy();
        expect(input.headSha).toBeTruthy();
        if (input.headSha === 'sha-1') {
          const ctx = Context.current();
          resolveSha1Started();
          await new Promise<void>((_, reject) => {
            const abortHandler = () => {
              sha1Aborted = true;
              reject(ctx.cancellationSignal.reason ?? new Error('Cancelled'));
            };
            if (ctx.cancellationSignal.aborted) {
              abortHandler();
              return;
            }
            ctx.cancellationSignal.addEventListener('abort', abortHandler, { once: true });
            const hb = setInterval(() => {
              if (!ctx.cancellationSignal.aborted) {
                ctx.heartbeat({ waiting: true });
              }
            }, 250);
            ctx.cancellationSignal.addEventListener('abort', () => clearInterval(hb), { once: true });
          });
        }
        return {
          verdict: {
            event: 'APPROVE',
            blockingFindings: [],
            nonBlockingFindings: [],
            escalateToOwner: false,
          },
          summary: 'ok',
          modelSummary: 'codex (gpt-6.2-sol high)',
        };
      },
      async publishReviewActivity(input) {
        publishCalls += 1;
        if (input.carryover) {
          carryoverPublishSeen = true;
        }
        if (publishCalls === 1) {
          throw new Error('HTTP 502 Bad Gateway from GitHub GraphQL');
        }
        return { reviewId: input.idempotencyKey, status: 'published' };
      },
      async setReviewStatusActivity(input) {
        statusStates.push(input.state);
      },
    };

    const taskQueue = 'test-haechi-queue';
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: mockHaechiActivities,
    });

    await worker.runUntil(async () => {
      const handle = await testEnv.client.workflow.start(prReviewWorkflow, {
        taskQueue,
        workflowId: `pr-review:isac322/cc-lb#999-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            prNumber: 999,
            baseSha: 'base-0',
            headSha: 'sha-1',
            isBotAuthor: false,
            isDependabot: false,
            normalDebounceMs: 50,
            forcePushDebounceMs: 100,
          },
        ],
      });

      // Wait until sha-1 lens activity is actively running, then interrupt with sha-2
      await sha1Started;
      await handle.signal(synchronizeSignal, {
        baseSha: 'base-0',
        headSha: 'sha-2',
        currentPatchIds: ['patch-2'],
      });

      // Wait for sha-1 cancellation + sha-2 review + 502 retry -> publishCalls should reach 2
      await testEnv.sleep('5 seconds');
      let state = await handle.query(getReviewStateQuery);
      expect(sha1Aborted).toBe(true);
      expect(state.cancelledRunsCount).toBeGreaterThanOrEqual(1);
      expect(state.lastReviewedSha).toBe('sha-2');
      expect(state.publishedCount).toBe(1);
      expect(publishCalls).toBe(2);

      // Clean rebase/merge carryover -> skips LLM without publishing another full review
      await handle.signal(synchronizeSignal, {
        baseSha: 'base-1',
        headSha: 'sha-3-rebased',
        previousPatchIds: ['patch-2'],
        currentPatchIds: ['patch-2'],
      });

      await testEnv.sleep('5 seconds');
      state = await handle.query(getReviewStateQuery);
      expect(state.carryoverSkippedCount).toBe(1);
      expect(state.lastReviewedSha).toBe('sha-3-rebased');
      expect(state.publishedCount).toBe(2);
      expect(carryoverPublishSeen).toBe(true);
      expect(statusStates).toContain('pending');

      await handle.signal(prClosedSignal);
      const finalState = await handle.result();
      expect(finalState.status).toBe('closed');
    });
  }, 30000);

  it('prReviewWorkflow hydrates empty SHAs from preflight on issue_comment mention start and forwards lastReviewedSha on R2', async () => {
    const seenReviewInputs: Array<{
      baseSha: string;
      headSha: string;
      round: number;
      lastReviewedSha?: string;
      reviewTier?: string;
    }> = [];

    const mockHaechiActivities: HaechiActivities = {
      async preflightPrActivity(input) {
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'main',
          baseSha: input.baseSha || 'fetched-base-sha',
          headSha: input.headSha || 'fetched-head-sha',
          changedFiles: ['README.md'],
          currentPatchIds: ['patch-mention'],
          reviewTier: 'fast',
          reasoningEffort: 'medium',
          enableCodeGraph: false,
          tierTriggers: [],
        };
      },
      async runCodexReviewActivity(input) {
        seenReviewInputs.push({
          baseSha: input.baseSha,
          headSha: input.headSha,
          round: input.round,
          lastReviewedSha: input.lastReviewedSha,
          reviewTier: input.reviewTier,
        });
        return {
          verdict: {
            event: 'APPROVE',
            blockingFindings: [],
            nonBlockingFindings: [],
            escalateToOwner: false,
          },
          summary: 'ok',
          modelSummary: 'codex (gpt-6.2-sol fast/medium)',
        };
      },
      async publishReviewActivity(input) {
        return { reviewId: input.idempotencyKey, status: 'shadow-recorded:APPROVE' };
      },
      async setReviewStatusActivity() {
        return;
      },
    };

    const taskQueue = 'test-haechi-mention-queue';
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: mockHaechiActivities,
    });

    await worker.runUntil(async () => {
      const handle = await testEnv.client.workflow.signalWithStart(prReviewWorkflow, {
        taskQueue,
        workflowId: `pr-review:isac322/cc-lb#888-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            prNumber: 888,
            baseSha: '',
            headSha: '',
            isBotAuthor: false,
            isDependabot: false,
            normalDebounceMs: 20,
            forcePushDebounceMs: 20,
          },
        ],
        signal: mentionSignal,
        signalArgs: [
          {
            commentId: 1,
            author: 'isac322',
            body: '@haechibot review',
          },
        ],
      });

      await testEnv.sleep('1 second');
      await handle.signal(synchronizeSignal, {
        baseSha: 'fetched-base-sha',
        headSha: 'second-head-sha',
      });
      await testEnv.sleep('1 second');
      await handle.signal(prClosedSignal);
      await handle.result();
    });

    expect(seenReviewInputs).toEqual([
      {
        baseSha: 'fetched-base-sha',
        headSha: 'fetched-head-sha',
        round: 1,
        lastReviewedSha: undefined,
        reviewTier: 'fast',
      },
      {
        baseSha: 'fetched-base-sha',
        headSha: 'second-head-sha',
        round: 2,
        lastReviewedSha: 'fetched-head-sha',
        reviewTier: 'fast',
      },
    ]);
  }, 30000);

  it('issueLifecycleWorkflow halts on security_advisory and enforces MAX_PR_REPAIR_STREAK=3', async () => {
    const notifications: string[] = [];
    const mockActivities: BulgasariActivities = {
      async runCodingTaskActivity(input) {
        if (input.issueNumber === 101) {
          return {
            engine: 'codex-sdk',
            mode: input.mode,
            securityAdvisory: true,
            triageOutcome: 'reproduced',
            summary: 'Leaked token path found',
            changedFiles: [],
            checksExecuted: [],
            passedAllChecks: false,
          };
        }
        return {
          engine: 'codex-sdk',
          mode: input.mode,
          securityAdvisory: false,
          triageOutcome: 'reproduced',
          summary: `Completed ${input.mode}`,
          changedFiles: ['src/fix.rs'],
          checksExecuted: [{ command: 'cargo test', exitCode: 0 }],
          passedAllChecks: true,
        };
      },
      async createBundleArtifactActivity(input) {
        return {
          bundleRef: { uri: `s3://b/${input.headSha}`, sha256: 'abc', bytes: 10 },
          visualRefs: [],
          branchName: input.branchName,
          headSha: input.headSha,
        };
      },
      async publishPullRequestActivity(input) {
        return { prNumber: input.existingPrNumber ?? 501, url: 'https://github.com/isac322/cc-lb/pull/501' };
      },
      async notifyOwnerActivity(input) {
        notifications.push(`${input.issueNumber}:${input.privateSecurityHold ? 'SECURITY' : 'ESCALATE'}:${input.reason}`);
      },
    };

    const taskQueue = 'test-bulgasari-queue';
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: mockActivities,
    });

    await worker.runUntil(async () => {
      // 1. Security advisory locks workflow immediately without creating PR
      const secHandle = await testEnv.client.workflow.start(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-sec-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 101,
            title: 'Sec bug',
            body: 'desc',
            author: 'reporter',
            projectOwner: 'isac322',
            authorizedToImplement: true,
          },
        ],
      });
      const secResult = await secHandle.result();
      expect(secResult.phase).toBe('security_hold');
      expect(secResult.securityAdvisoryLocked).toBe(true);
      expect(secResult.prNumber).toBeUndefined();

      // 2. Normal issue -> implement -> 4 consecutive CI failures -> MAX_PR_REPAIR_STREAK escalation
      const handle = await testEnv.client.workflow.start(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-repair-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 202,
            title: 'Fix bug',
            body: 'desc',
            author: 'isac322',
            projectOwner: 'isac322',
            authorizedToImplement: true,
          },
        ],
      });

      await testEnv.sleep('1 second');
      let state = await handle.query(getIssueStateQuery);
      expect(state.prNumber).toBe(501);
      expect(state.phase).toBe('monitoring');

      for (let i = 1; i <= 4; i += 1) {
        await handle.signal(ciResultSignal, {
          headSha: `sha-${i}`,
          prNumber: 501,
          passed: false,
          summary: `clippy failure #${i}`,
        });
        await testEnv.sleep('500 milliseconds');
      }

      const escalated = await handle.result();
      expect(escalated.phase).toBe('escalated');
      expect(notifications.some((n) => n.startsWith('202:ESCALATE:'))).toBe(true);
      expect(notifications.some((n) => n.startsWith('101:SECURITY:'))).toBe(true);
    });
  }, 30000);
});

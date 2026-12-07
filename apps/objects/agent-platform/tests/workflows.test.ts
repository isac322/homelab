import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Context } from '@temporalio/activity';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import type { BulgasariActivities, HaechiActivities } from '../src/activities/index.js';
import type { EvaluatedReviewVerdict } from '../src/context-pack/r2-policy.js';
import {
  ciResultSignal,
  getIssueStateQuery,
  issueLifecycleWorkflow,
} from '../src/workflows/issue-lifecycle.js';
import {
  closedSignal as prClosedSignal,
  draftSignal,
  getReviewStateQuery,
  mentionSignal,
  prReviewWorkflow,
  synchronizeSignal,
} from '../src/workflows/pr-review.js';

let testEnv: TestWorkflowEnvironment;
let workflowBundle: Awaited<ReturnType<typeof bundleWorkflowCode>>;

function okVerdict(): EvaluatedReviewVerdict {
  return {
    event: 'APPROVE',
    blockingFindings: [],
    nonBlockingFindings: [],
    threadActions: [],
    remainingOpenThreadIds: [],
    suppressedWaivedFingerprints: [],
    escalateToOwner: false,
  };
}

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
  it('prReviewWorkflow cancels active run on synchronize, handles clean carryover, and retries 502 publish', async () => {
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
            baseRef: 'master',
            currentPatchIds: input.currentPatchIds ?? [],
          };
        }
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'master',
          baseSha: input.baseSha || 'resolved-base-sha',
          headSha: input.headSha || 'resolved-head-sha',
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
          verdict: okVerdict(),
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
        return {
          reviewId: input.idempotencyKey,
          status: 'published:APPROVE',
          publishedAt: '2026-12-07T00:00:00Z',
        };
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
            isDependabot: false,
            normalDebounceMs: 50,
            forcePushDebounceMs: 100,
          },
        ],
      });

      await sha1Started;
      await handle.signal(synchronizeSignal, {
        baseSha: 'base-0',
        headSha: 'sha-2',
        currentPatchIds: ['patch-2'],
      });

      await testEnv.sleep('5 seconds');
      let state = await handle.query(getReviewStateQuery);
      expect(sha1Aborted).toBe(true);
      expect(state.cancelledRunsCount).toBeGreaterThanOrEqual(1);
      expect(state.lastReviewedSha).toBe('sha-2');
      expect(state.publishedCount).toBe(1);
      expect(publishCalls).toBe(2);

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

  it('forwards mention payloads, cancels active runs on mention, and fences SHAs mid-preflight', async () => {
    const seenReviewInputs: Array<{
      baseSha: string;
      headSha: string;
      round: number;
      lastReviewedSha?: string;
      mentionBodies: string[];
    }> = [];
    let releasePreflight1!: () => void;
    const preflight1Gate = new Promise<void>((res) => {
      releasePreflight1 = res;
    });
    let preflightCount = 0;

    const mockHaechiActivities: HaechiActivities = {
      async preflightPrActivity(input) {
        preflightCount += 1;
        if (preflightCount === 1) {
          await preflight1Gate;
        }
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'master',
          baseSha: input.baseSha || 'fetched-base-sha',
          headSha: input.headSha || 'fetched-head-sha',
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
          mentionBodies: (input.mentions ?? []).map((m) => m.body),
        });
        return {
          verdict: okVerdict(),
          summary: 'ok',
          modelSummary: 'codex (gpt-6.2-sol fast/medium)',
        };
      },
      async publishReviewActivity(input) {
        return {
          reviewId: input.idempotencyKey,
          status: 'shadow-recorded:APPROVE',
          publishedAt: '2026-12-07T00:05:00Z',
        };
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
            body: '@haechibot check forward-only migration',
          },
        ],
      });

      // Push arrives while preflight #1 is still in flight -> must not review stale SHA and must preserve mention.
      await testEnv.sleep('100 milliseconds');
      await handle.signal(synchronizeSignal, {
        baseSha: 'fetched-base-sha',
        headSha: 'newer-head-sha',
      });
      releasePreflight1();

      await testEnv.sleep('1 second');
      const state = await handle.query(getReviewStateQuery);
      expect(state.lastReviewedSha).toBe('newer-head-sha');
      expect(seenReviewInputs).toHaveLength(1);
      expect(seenReviewInputs[0]).toEqual({
        baseSha: 'fetched-base-sha',
        headSha: 'newer-head-sha',
        round: 1,
        lastReviewedSha: undefined,
        mentionBodies: ['@haechibot check forward-only migration'],
      });

      await handle.signal(prClosedSignal);
      await handle.result();
    });
  }, 30000);

  it('survives non-cancellation activity errors and skips phantom re-review on continueAsNew hydration', async () => {
    let codexCalls = 0;
    const statusHistory: string[] = [];

    const mockHaechiActivities: HaechiActivities = {
      async preflightPrActivity(input) {
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'master',
          baseSha: input.baseSha,
          headSha: input.headSha,
          currentPatchIds: ['p1'],
          reviewTier: 'fast',
          reasoningEffort: 'medium',
          enableCodeGraph: false,
        };
      },
      async runCodexReviewActivity() {
        codexCalls += 1;
        if (codexCalls <= 2) {
          throw new Error('Model proxy temporary failure');
        }
        return {
          verdict: okVerdict(),
          summary: 'Recovered cleanly',
          modelSummary: 'codex (gpt-6.2-sol fast/medium)',
        };
      },
      async publishReviewActivity(input) {
        return {
          reviewId: input.idempotencyKey,
          status: 'published:APPROVE',
          publishedAt: '2026-12-07T00:10:00Z',
        };
      },
      async setReviewStatusActivity(input) {
        statusHistory.push(input.state);
      },
    };

    const taskQueue = 'test-haechi-error-queue';
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: mockHaechiActivities,
    });

    await worker.runUntil(async () => {
      // 1. continueAsNew idle hydration must NOT trigger phantom review
      const idleCan = await testEnv.client.workflow.start(prReviewWorkflow, {
        taskQueue,
        workflowId: `pr-review:can-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            prNumber: 777,
            baseSha: 'b1',
            headSha: 'h1',
            isDependabot: false,
            normalDebounceMs: 20,
            forcePushDebounceMs: 20,
            round: 4,
            lastReviewedSha: 'h1',
            lastVerdictEvent: 'APPROVE',
            ownerNotified: true,
            publishedCount: 3,
            isContinueAsNew: true,
            initialPendingSync: null,
          },
        ],
      });
      await testEnv.sleep('300 milliseconds');
      const canState = await idleCan.query(getReviewStateQuery);
      expect(canState.status).toBe('idle');
      expect(canState.round).toBe(4);
      expect(canState.publishedCount).toBe(3);
      expect(canState.ownerNotified).toBe(true);
      expect(codexCalls).toBe(0);
      await idleCan.signal(prClosedSignal);
      await idleCan.result();

      // 2. Non-cancellation error sets status='error' without killing workflow, then recovers on next push
      const errWf = await testEnv.client.workflow.start(prReviewWorkflow, {
        taskQueue,
        workflowId: `pr-review:err-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            prNumber: 778,
            baseSha: 'b1',
            headSha: 'h-err',
            isDependabot: false,
            normalDebounceMs: 20,
            forcePushDebounceMs: 20,
          },
        ],
      });

      await testEnv.sleep('10 seconds');
      let errState = await errWf.query(getReviewStateQuery);
      expect(errState.status).toBe('error');
      expect(statusHistory).toContain('error');

      await errWf.signal(synchronizeSignal, { baseSha: 'b1', headSha: 'h-ok' });
      await testEnv.sleep('2 seconds');
      errState = await errWf.query(getReviewStateQuery);
      expect(errState.status).toBe('idle');
      expect(errState.lastReviewedSha).toBe('h-ok');
      expect(errState.publishedCount).toBe(1);

      await errWf.signal(draftSignal);
      await errWf.signal(prClosedSignal);
      await errWf.result();
    });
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
      const state = await handle.query(getIssueStateQuery);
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

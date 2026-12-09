import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import type {
  BulgasariBuilderActivities,
  BulgasariControlActivities,
  HaechiActivities,
} from '../src/activities/index.js';
import type { EvaluatedReviewVerdict } from '../src/context-pack/r2-policy.js';
import {
  closedSignal as issueClosedSignal,
  getIssueStateQuery,
  issueCommentSignal,
  issueLifecycleWorkflow,
  operatorRetrySignal,
  prSignal,
} from '../src/workflows/issue-lifecycle.js';
import {
  closedSignal as prClosedSignal,
  draftSignal,
  getReviewStateQuery,
  internalRereviewSignal,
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

    const patchIdsByHeadSha: Record<string, string[]> = {
      'sha-2': ['patch-2'],
      'sha-3-rebased': ['patch-2'],
    };
    const mockHaechiActivities: HaechiActivities = {
      async preflightPrActivity(input) {
        const currentPatchIds = patchIdsByHeadSha[input.headSha] ?? ['patch-1'];
        if (input.previousPatchIds?.length && input.previousPatchIds.join(',') === currentPatchIds.join(',')) {
          return {
            shouldReview: false,
            skipReason: 'clean_carryover',
            projectOwner: 'isac322',
            baseRef: 'master',
            currentPatchIds,
          };
        }
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'master',
          baseSha: input.baseSha || 'resolved-base-sha',
          headSha: input.headSha || 'resolved-head-sha',
          currentPatchIds,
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
            normalDebounceMs: 50,
          },
        ],
      });

      await sha1Started;
      await handle.signal(synchronizeSignal, {
        baseSha: 'base-0',
        headSha: 'sha-2',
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
          status: 'published:APPROVE',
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
            normalDebounceMs: 20,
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
            normalDebounceMs: 20,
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
            normalDebounceMs: 20,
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

  it('issueLifecycleWorkflow enforces private GHSA hold, triage->implement->visual->PR, 3-layer repair loop-breaker, haechi re-review, and merge', async () => {
    const actions: string[] = [];
    const prState = {
      ready: false,
      checksPending: false,
      behind: false,
      conflicts: false,
      failedChecks: [] as Array<{ name: string; conclusionOrState: string }>,
      changeRequests: [] as Array<{ author: string; reviewId: number; commitId: string; body: string }>,
      triggeredByReviewerBot: false,
      headSha: 'head-sha-1',
    };
    let nextImplementStatus: 'ready' | 'no_change' = 'ready';
    let secTriagePromise: Promise<void> | null = null;

    const mockBuilder: BulgasariBuilderActivities = {
      async runBulgasariCodingActivity(input) {
        actions.push(`code:${input.mode}:${input.issueNumber}`);
        if (input.issueNumber === 101 && input.mode === 'triage') {
          if (secTriagePromise) {
            await secTriagePromise;
          }
          return {
            mode: 'triage',
            codexThreadId: 'th-sec',
            turnCount: 1,
            inputTokens: 100,
            cachedInputTokens: 0,
            outputTokens: 20,
            resumed: false,
            triageResult: {
              status: 'triaged',
              verdict: 'CONFIRMED_CURRENT',
              fault_domain: 'product',
              duplicate_of: null,
              labels: { add: [], remove: [] },
              comment: null,
              next_action: 'none',
              implementation_brief: null,
              questions: [],
              summary: 'Vulnerability confirmed; filed privately.',
              blockers: [],
              security_advisory: {
                summary: 'Auth bypass',
                description: 'Details',
                severity: 'high',
                cwe_ids: ['CWE-287'],
                vulnerabilities: [
                  {
                    ecosystem: 'rust',
                    package: 'cc-lb',
                    vulnerable_version_range: '< 1.0.0',
                    patched_versions: null,
                  },
                ],
              },
            },
          };
        }
        if (input.mode === 'triage') {
          return {
            mode: 'triage',
            codexThreadId: 'th-202',
            turnCount: 1,
            inputTokens: 100,
            cachedInputTokens: 20,
            outputTokens: 30,
            resumed: false,
            triageResult: {
              status: 'triaged',
              verdict: 'CONFIRMED_CURRENT',
              fault_domain: 'product',
              duplicate_of: null,
              labels: { add: ['repro:reproduced', 'triage:fix-direction-decided', 'bug'], remove: [] },
              comment: 'Root cause confirmed.',
              next_action: 'implement',
              implementation_brief: 'Fix the handler and add regression test.',
              questions: [],
              summary: 'Confirmed and ready to implement.',
              blockers: [],
              security_advisory: null,
            },
          };
        }
        if (nextImplementStatus === 'no_change') {
          nextImplementStatus = 'ready';
          return {
            mode: input.mode,
            codexThreadId: 'th-202',
            turnCount: 3,
            inputTokens: 100,
            cachedInputTokens: 80,
            outputTokens: 20,
            resumed: true,
            implementResult: {
              status: 'no_change',
              pr: null,
              issue_comment: 'Verified the lock already prevents this interleaving.',
              questions: [],
              summary: 'Rebutted reviewer suspicion.',
              blockers: [],
              local_checks: [{ command: 'cargo test', exit_code: 0 }],
              visual_evidence_manifest: null,
            },
          };
        }
        return {
          mode: input.mode,
          codexThreadId: 'th-202',
          turnCount: 2,
          inputTokens: 120,
          cachedInputTokens: 90,
          outputTokens: 40,
          resumed: true,
          implementResult: {
            status: 'ready',
            pr: { title: 'fix: handle edge case', body: `Fixes #${input.issueNumber}` },
            issue_comment: null,
            questions: [],
            summary: `Completed ${input.mode}`,
            blockers: [],
            local_checks: [{ command: 'cargo test', exit_code: 0 }],
            visual_evidence_manifest: input.mode === 'implement' ? 'artifacts/visual.json' : null,
          },
        };
      },
      async packageAndUploadWorkspaceActivity(input) {
        return {
          hasChanges: true,
          branchName: input.branchName,
          baseSha: '0'.repeat(40),
          headSha: 'a'.repeat(40),
          remoteHeadSha: null,
          bundleS3Key: input.bundleS3Key,
          bundleSha256: 'b'.repeat(64),
          bundleBytes: 128,
          visualArtifacts: input.manifestPath
            ? [
                {
                  id: 'after-1',
                  role: 'after',
                  relpath: 'artifacts/after.png',
                  sha256: 'c'.repeat(64),
                  bytes: 64,
                  media_type: 'image/png',
                  source_sha: 'a'.repeat(40),
                  caption: 'Fixed UI',
                  s3Key: 'staging/v0',
                },
              ]
            : [],
        };
      },
      async cleanupIssueWorkspaceActivity(input) {
        actions.push(`cleanup:${input.issueNumber}`);
        return { removedWorktree: true, removedCodexHome: true };
      },
      async runBuilderMaintenanceActivity() {
        return { prunedCaches: false, requestedDockerJanitor: false };
      },
    };

    const mockControl: BulgasariControlActivities = {
      async postCommentReactionActivity(input) {
        actions.push(`react:${input.commentId}:${input.content}`);
      },
      async applyIssueLabelsActivity(input) {
        actions.push(`labels:${input.issueNumber}:${input.add.join(',')}`);
        return { applied: input.add, removed: input.remove };
      },
      async postIdempotentCommentActivity(input) {
        actions.push(`comment:${input.issueNumber}:${input.markerKey}`);
        return { id: 1, htmlUrl: 'https://github.com/test/comment/1', created: true };
      },
      async createSecurityAdvisoryActivity(input) {
        actions.push(`ghsa:${input.issueNumber}`);
        return { ghsaId: 'GHSA-test-1234', htmlUrl: 'https://github.com/test/advisories/1', created: true };
      },
      async mintStagingUploadTicketsActivity(input) {
        return {
          bundleS3Key: `staging/${input.issueNumber}/b`,
          bundlePutUrl: 'http://127.0.0.1/b',
          logS3Key: `staging/${input.issueNumber}/l`,
          logPutUrl: 'http://127.0.0.1/l',
          visualPutTickets: [{ s3Key: 'staging/v0', putUrl: 'http://127.0.0.1/v0' }],
        };
      },
      async publishBundleAndPrActivity(input) {
        actions.push(`publishPr:${input.issueNumber}:${input.branchName}`);
        return { prNumber: 501, url: 'https://github.com/isac322/cc-lb/pull/501', headSha: input.headSha, created: true };
      },
      async publishVisualEvidenceActivity(input) {
        actions.push(`visual:${input.prNumber}:${input.artifacts.length}`);
        return { evidenceUrl: 'https://github.com/isac322/cc-lb/tree/issue-agent-visual/pr-501', bodyUpdated: true };
      },
      async reconcilePrStateActivity(input) {
        return {
          prNumber: input.prNumber,
          state: 'OPEN',
          draft: false,
          known: true,
          ready: prState.ready,
          checksPending: prState.checksPending,
          mergeable: 'MERGEABLE',
          mergeState: prState.ready ? 'CLEAN' : 'BLOCKED',
          reviewStatusState: 'SUCCESS',
          reviewStatusFailed: false,
          expectsHaechiReview: true,
          headSha: prState.headSha,
          headBranch: 'bulgasaribot/issue-202',
          defaultBranch: 'master',
          defaultSha: 'd'.repeat(40),
          title: 'fix: handle edge case',
          body: 'Fixes #202',
          url: 'https://github.com/isac322/cc-lb/pull/501',
          findings: {
            behind: prState.behind,
            conflicts: prState.conflicts,
            failedChecks: prState.failedChecks,
            changeRequests: prState.changeRequests,
            reviewThreads: [],
            triggeredByReviewerBot: prState.triggeredByReviewerBot,
          },
        };
      },
      async assignAndNotifyPrReadyActivity(input) {
        actions.push(`prReady:${input.prNumber}`);
        return { notified: true, assigned: true };
      },
      async signalHaechiRereviewActivity(input) {
        actions.push(`rereview:${input.prNumber}:${input.headSha}`);
      },
      async sweepStaleStagingObjectsActivity() {
        return { deletedCount: 0 };
      },
    };

    const taskQueue = 'test-bulgasari-queue';
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: { ...mockBuilder, ...mockControl },
    });

    await worker.runUntil(async () => {
      // 1. Security advisory locks immediately without any public comments or labels,
      //    and queued comments cannot trigger additional turns.
      let releaseSecTriage!: () => void;
      secTriagePromise = new Promise<void>((resolve) => {
        releaseSecTriage = resolve;
      });

      const secHandle = await testEnv.client.workflow.start(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-sec-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 101,
            defaultBranch: 'master',
            title: 'Sec bug',
            body: 'desc',
            actor: 'reporter',
            actorTrusted: true,
            projectOwner: 'isac322',
            builderTaskQueue: taskQueue,
            controlTaskQueue: taskQueue,
          },
        ],
      });
      await testEnv.sleep('100 milliseconds');
      // Queue a comment while triage is still running
      await secHandle.signal(issueCommentSignal, {
        deliveryId: 'd-sec-queued',
        commentId: 99,
        author: 'reporter',
        actorTrusted: true,
        title: 'Sec bug',
        body: '@bulgasaribot also check this',
      });
      releaseSecTriage();
      secTriagePromise = null;
      await testEnv.sleep('500 milliseconds');
      const secState = await secHandle.query(getIssueStateQuery);
      expect(secState.phase).toBe('security_hold');
      expect(secState.securityAdvisoryLocked).toBe(true);
      expect(actions).toContain('ghsa:101');
      expect(actions.filter((a) => a === 'code:triage:101')).toHaveLength(1);
      expect(actions.some((a) => a.startsWith('comment:101:'))).toBe(false);
      await secHandle.signal(issueClosedSignal);
      await secHandle.result();
      expect(actions).toContain('cleanup:101');

      // 2. Owner-mentioned comment starts triage ONCE -> implement -> visual -> haechi rebuttal -> merge!
      const handle = await testEnv.client.workflow.signalWithStart(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-full-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 202,
            defaultBranch: 'master',
            title: 'Fix bug',
            body: 'original issue body',
            actor: 'isac322',
            actorTrusted: true,
            projectOwner: 'isac322',
            triggerKind: 'issue_comment',
            builderTaskQueue: taskQueue,
            controlTaskQueue: taskQueue,
          },
        ],
        signal: issueCommentSignal,
        signalArgs: [
          {
            deliveryId: 'd-202',
            commentId: 77,
            author: 'isac322',
            actorTrusted: true,
            title: 'Fix bug',
            body: '@bulgasaribot please handle this',
          },
        ],
      });

      await testEnv.sleep('1 second');
      const st = await handle.query(getIssueStateQuery);
      expect(st.prNumber).toBe(501);
      expect(st.phase).toBe('monitoring');
      expect(actions).toContain('react:77:eyes');
      expect(actions.filter((a) => a === 'code:triage:202')).toHaveLength(1);
      expect(actions).toContain('visual:501:1');

      // Simulate haechibot REQUEST_CHANGES + rebuttal with no_change -> triggers rereview signal!
      prState.changeRequests = [
        { author: 'haechibot[bot]', reviewId: 9, commitId: prState.headSha, body: 'prove or fix' },
      ];
      prState.triggeredByReviewerBot = true;
      nextImplementStatus = 'no_change';
      await handle.signal(prSignal, { deliveryId: 'd-rev', prNumber: 501, headSha: prState.headSha });
      await testEnv.sleep('1 second');
      expect(actions.some((a) => a.startsWith('rereview:501:'))).toBe(true);

      // Now PR becomes merge_ready -> notifies maintainer without auto-merging, and cleans up when closed!
      prState.changeRequests = [];
      prState.triggeredByReviewerBot = false;
      prState.ready = true;
      await handle.signal(prSignal, {
        deliveryId: 'd-ready',
        prNumber: 501,
        headSha: prState.headSha,
      });
      await testEnv.sleep('500 milliseconds');
      const readyState = await handle.query(getIssueStateQuery);
      expect(readyState.phase).toBe('monitoring');
      expect(readyState.notifiedHead).toBe(prState.headSha);
      expect(actions).toContain('prReady:501');

      await handle.signal(issueClosedSignal);
      const done = await handle.result();
      expect(done.phase).toBe('closed');
      expect(actions).toContain('cleanup:202');
    });
  }, 30000);

  it('wakes issueLifecycleWorkflow from needs_attention on trusted @bulgasaribot mention and flags empty ready commits', async () => {
    let failTriageOnce = true;
    const appliedLabels: string[][] = [];
    const comments: string[] = [];

    const builder: BulgasariBuilderActivities = {
      async runBulgasariCodingActivity(input) {
        if (input.mode === 'triage' && failTriageOnce) {
          failTriageOnce = false;
          throw ApplicationFailure.nonRetryable('simulated triage failure', 'BulgasariNonRetryableError');
        }
        return {
          mode: input.mode,
          codexThreadId: 'th-attn',
          turnCount: 1,
          inputTokens: 50,
          cachedInputTokens: 0,
          outputTokens: 20,
          resumed: false,
          ...(input.mode === 'triage'
            ? {
                triageResult: {
                  status: 'triaged' as const,
                  verdict: 'CONFIRMED_CURRENT' as const,
                  fault_domain: 'product' as const,
                  duplicate_of: null,
                  labels: { add: ['repro:reproduced', 'triage:fix-direction-decided'], remove: [] },
                  comment: 'Confirmed.',
                  next_action: 'implement' as const,
                  implementation_brief: 'Implement fix.',
                  questions: [],
                  summary: 'Ready.',
                  blockers: [],
                  security_advisory: null,
                },
              }
            : {
                implementResult: {
                  status: 'ready' as const,
                  pr: { title: 'fix: noop', body: 'Fixes #303' },
                  issue_comment: null,
                  questions: [],
                  summary: 'Ready without commits.',
                  blockers: [],
                  local_checks: [{ command: 'cargo test', exit_code: 0 }],
                  visual_evidence_manifest: null,
                },
              }),
        };
      },
      async packageAndUploadWorkspaceActivity() {
        return {
          hasChanges: false,
          branchName: 'bulgasaribot/issue-303',
          baseSha: 'b'.repeat(40),
          headSha: 'b'.repeat(40),
          remoteHeadSha: null,
          visualArtifacts: [],
        };
      },
      async cleanupIssueWorkspaceActivity() {
        return { removedWorktree: true, removedCodexHome: true };
      },
      async runBuilderMaintenanceActivity() {
        return { prunedCaches: false, requestedDockerJanitor: false };
      },
    };

    const control: BulgasariControlActivities = {
      async postCommentReactionActivity() {},
      async applyIssueLabelsActivity(input) {
        appliedLabels.push(input.add);
        return { applied: input.add, removed: input.remove };
      },
      async postIdempotentCommentActivity(input) {
        comments.push(input.body);
        return { id: 1, htmlUrl: 'https://github.com/isac322/cc-lb/issues/303#1', created: true };
      },
      async createSecurityAdvisoryActivity() {
        return { ghsaId: 'GHSA-1', htmlUrl: 'https://github.com/isac322/cc-lb/security/advisories/GHSA-1', created: true };
      },
      async mintStagingUploadTicketsActivity(input) {
        return {
          bundleS3Key: `staging/${input.repo}/issue-${input.issueNumber}/${input.runId}/changes.bundle`,
          bundlePutUrl: 'http://s3/bundle',
          logS3Key: `staging/${input.repo}/issue-${input.issueNumber}/${input.runId}/turn.jsonl`,
          logPutUrl: 'http://s3/log',
          visualPutTickets: [],
        };
      },
      async publishBundleAndPrActivity() {
        throw new Error('should not push bundle when hasChanges is false');
      },
      async publishVisualEvidenceActivity() {
        return { evidenceUrl: 'http://x', bodyUpdated: false };
      },
      async reconcilePrStateActivity() {
        throw new Error('unused');
      },
      async assignAndNotifyPrReadyActivity() {
        return { notified: false, assigned: false };
      },
      async signalHaechiRereviewActivity() {},
      async sweepStaleStagingObjectsActivity() {
        return { deletedCount: 0 };
      },
    };

    const taskQueue = `test-bulgasari-attn-${Date.now()}`;
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: { ...builder, ...control },
    });

    await worker.runUntil(async () => {
      const handle = await testEnv.client.workflow.start(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-attn-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 303,
            defaultBranch: 'master',
            title: 'Retry test',
            body: 'desc',
            actor: 'collaborator',
            actorTrusted: true,
            projectOwner: 'isac322',
            builderTaskQueue: taskQueue,
            controlTaskQueue: taskQueue,
          },
        ],
      });

      let st = await handle.query(getIssueStateQuery);
      for (let i = 0; i < 20 && st.phase !== 'needs_attention'; i += 1) {
        await testEnv.sleep('1 second');
        st = await handle.query(getIssueStateQuery);
      }
      expect(st.phase).toBe('needs_attention');

      await handle.signal(issueCommentSignal, {
        deliveryId: 'd-wake',
        commentId: 12,
        author: 'isac322',
        actorTrusted: true,
        title: 'Retry test',
        body: '@bulgasaribot try again please',
      });
      await testEnv.sleep('500 milliseconds');

      st = await handle.query(getIssueStateQuery);
      expect(st.phase).toBe('needs_attention');
      expect(comments.some((c) => c.includes('no commits ahead of base branch'))).toBe(true);
      expect(appliedLabels.some((a) => a.includes('agent:needs-attention'))).toBe(true);

      await handle.signal(issueClosedSignal);
      await handle.result();
    });
  }, 30000);

  it('ignores repo-wide prSignal without prNumber without spinning and handles operatorRetry', async () => {
    let reconcileCalls = 0;
    let repairCalls = 0;
    let prReady = false;
    const removedLabels: Array<{ issueNumber: number; remove: string[] }> = [];

    const builder: BulgasariBuilderActivities = {
      async runBulgasariCodingActivity(input) {
        if (input.mode === 'pr_repair') {
          repairCalls += 1;
          if (repairCalls === 1) {
            throw ApplicationFailure.nonRetryable('transient repair fail', 'BulgasariNonRetryableError');
          }
          prReady = true;
          return {
            mode: 'pr_repair',
            codexThreadId: 'th-repair',
            turnCount: 1,
            inputTokens: 40,
            cachedInputTokens: 0,
            outputTokens: 10,
            resumed: false,
            implementResult: {
              status: 'ready' as const,
              pr: { title: 'fix: repair', body: 'Fixes #401' },
              issue_comment: null,
              questions: [],
              summary: 'Fixed CI.',
              blockers: [],
              local_checks: [{ command: 'pnpm test', exit_code: 0 }],
              visual_evidence_manifest: null,
            },
          };
        }
        return {
          mode: 'triage',
          codexThreadId: 'th-triage',
          turnCount: 1,
          inputTokens: 20,
          cachedInputTokens: 0,
          outputTokens: 10,
          resumed: false,
          triageResult: {
            status: 'triaged' as const,
            verdict: 'CONFIRMED_CURRENT' as const,
            fault_domain: 'product' as const,
            duplicate_of: null,
            labels: { add: ['repro:reproduced', 'triage:needs-structural-change'], remove: [] },
            comment: 'Confirmed.',
            next_action: 'await_decision' as const,
            implementation_brief: null,
            questions: ['Which option should we proceed with?'],
            summary: 'Waiting.',
            blockers: [],
            security_advisory: null,
          },
        };
      },
      async packageAndUploadWorkspaceActivity(input) {
        return {
          hasChanges: true,
          branchName: input.branchName,
          baseSha: 'a'.repeat(40),
          headSha: 'c'.repeat(40),
          remoteHeadSha: 'b'.repeat(40),
          bundleS3Key: `staging/${input.repo}/issue-${input.issueNumber}/r/changes.bundle`,
          bundleSha256: 'sha',
          bundleBytes: 12,
          visualArtifacts: [],
        };
      },
      async cleanupIssueWorkspaceActivity() {
        return { removedWorktree: true, removedCodexHome: true };
      },
      async runBuilderMaintenanceActivity() {
        return { prunedCaches: false, requestedDockerJanitor: false };
      },
    };

    const control: BulgasariControlActivities = {
      async postCommentReactionActivity() {},
      async applyIssueLabelsActivity(input) {
        if (input.remove.length > 0) {
          removedLabels.push({ issueNumber: input.issueNumber, remove: input.remove });
        }
        return { applied: input.add, removed: input.remove };
      },
      async postIdempotentCommentActivity() {
        return { id: 1, htmlUrl: 'https://github.com/isac322/cc-lb/issues/401#1', created: true };
      },
      async createSecurityAdvisoryActivity() {
        return { ghsaId: 'GHSA-1', htmlUrl: 'https://github.com/isac322/cc-lb/security/advisories/GHSA-1', created: true };
      },
      async mintStagingUploadTicketsActivity(input) {
        return {
          bundleS3Key: `staging/${input.repo}/issue-${input.issueNumber}/${input.runId}/changes.bundle`,
          bundlePutUrl: 'http://s3/bundle',
          logS3Key: `staging/${input.repo}/issue-${input.issueNumber}/${input.runId}/turn.jsonl`,
          logPutUrl: 'http://s3/log',
          visualPutTickets: [],
        };
      },
      async publishBundleAndPrActivity(input) {
        return {
          prNumber: 601,
          url: `https://github.com/${input.repo}/pull/601`,
          headSha: input.headSha,
          created: false,
        };
      },
      async publishVisualEvidenceActivity() {
        return { evidenceUrl: 'http://x', bodyUpdated: false };
      },
      async reconcilePrStateActivity() {
        reconcileCalls += 1;
        return {
          prNumber: 601,
          state: 'OPEN' as const,
          draft: false,
          known: true,
          ready: prReady,
          checksPending: false,
          mergeable: 'MERGEABLE',
          mergeState: prReady ? 'CLEAN' : 'BLOCKED',
          reviewStatusState: 'SUCCESS' as const,
          reviewStatusFailed: false,
          expectsHaechiReview: true,
          headSha: prReady ? 'c'.repeat(40) : 'b'.repeat(40),
          headBranch: 'bulgasaribot/issue-402',
          defaultBranch: 'master',
          defaultSha: 'a'.repeat(40),
          title: 'fix: ci',
          body: 'Fixes #402',
          url: 'https://github.com/isac322/cc-lb/pull/601',
          findings: {
            behind: false,
            conflicts: false,
            failedChecks: prReady ? [] : [{ name: 'ci', conclusionOrState: 'FAILURE' }],
            changeRequests: [],
            reviewThreads: [],
          },
        };
      },
      async assignAndNotifyPrReadyActivity() {
        return { notified: true, assigned: true };
      },
      async signalHaechiRereviewActivity() {},
      async sweepStaleStagingObjectsActivity() {
        return { deletedCount: 0 };
      },
    };

    const taskQueue = `test-bulgasari-hardening-${Date.now()}`;
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: { ...builder, ...control },
    });

    await worker.runUntil(async () => {
      // 1) Issue without prNumber must not spin on repo-wide prSignal
      const noPrHandle = await testEnv.client.workflow.start(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-nopr-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 401,
            defaultBranch: 'master',
            title: 'No PR yet',
            body: 'desc',
            actor: 'collaborator',
            actorTrusted: true,
            projectOwner: 'isac322',
            triggerKind: 'issue_opened',
            builderTaskQueue: taskQueue,
            controlTaskQueue: taskQueue,
          },
        ],
      });
      await testEnv.sleep('500 milliseconds');
      await noPrHandle.signal(prSignal, { deliveryId: 'p-sweep-1', headSha: 'a'.repeat(40) });
      await noPrHandle.signal(prSignal, { deliveryId: 'p-sweep-2', headSha: 'b'.repeat(40) });
      await testEnv.sleep('500 milliseconds');
      const noPrState = await noPrHandle.query(getIssueStateQuery);
      expect(noPrState.phase).toBe('triaged');
      expect(reconcileCalls).toBe(0);
      await noPrHandle.signal(issueClosedSignal);
      await noPrHandle.result();

      // 2) operatorRetry after pr_repair failure resets repairStreaks + removes PR attention label
      const prHandle = await testEnv.client.workflow.start(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-retry-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 402,
            defaultBranch: 'master',
            title: 'PR repair retry',
            body: 'desc',
            actor: 'collaborator',
            actorTrusted: true,
            projectOwner: 'isac322',
            phase: 'monitoring',
            prNumber: 601,
            branchName: 'bulgasaribot/issue-402',
            headSha: 'b'.repeat(40),
            prDirty: true,
            isContinueAsNew: true,
            builderTaskQueue: taskQueue,
            controlTaskQueue: taskQueue,
          },
        ],
      });

      let st = await prHandle.query(getIssueStateQuery);
      for (let i = 0; i < 20 && st.phase !== 'needs_attention'; i += 1) {
        await testEnv.sleep('1 second');
        st = await prHandle.query(getIssueStateQuery);
      }
      expect(st.phase).toBe('needs_attention');
      expect(repairCalls).toBe(1);

      await prHandle.signal(operatorRetrySignal);
      await testEnv.sleep('1 second');
      st = await prHandle.query(getIssueStateQuery);
      expect(repairCalls).toBe(2);
      expect(st.phase).toBe('monitoring');
      expect(removedLabels.some((r) => r.issueNumber === 601 && r.remove.includes('agent:needs-attention'))).toBe(true);

      await prHandle.signal(issueClosedSignal);
      await prHandle.result();
    });
  }, 30000);

  it('preserves targetMentions in prReviewWorkflow when publishReviewActivity returns skipped:stale', async () => {
    let preflightCalls = 0;
    let publishCalls = 0;
    const codexMentionsSeen: number[][] = [];

    const activities: HaechiActivities = {
      async preflightPrActivity(input) {
        preflightCalls += 1;
        const headSha = preflightCalls === 1 ? 'a'.repeat(40) : 'b'.repeat(40);
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'master',
          baseSha: '0'.repeat(40),
          headSha,
          currentPatchIds: [`patch-${preflightCalls}`],
        };
      },
      async setReviewStatusActivity() {},
      async runCodexReviewActivity(input) {
        codexMentionsSeen.push((input.mentions ?? []).map((m) => m.commentId));
        return {
          verdict: okVerdict(),
          summary: 'ok',
          reviewBody: 'looks good',
          modelSummary: 'codex (mock)',
        };
      },
      async publishReviewActivity(input) {
        publishCalls += 1;
        if (publishCalls === 1) {
          return {
            reviewId: 'skipped-stale',
            eventSubmitted: 'APPROVE',
            stale: true,
            status: 'skipped:stale',
          };
        }
        return {
          reviewId: `rev-${input.headSha}`,
          eventSubmitted: input.verdict.event,
          stale: false,
          status: 'created',
          publishedAt: '2026-12-09T00:00:00Z',
        };
      },
    };

    const taskQueue = `test-haechi-stale-mentions-${Date.now()}`;
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities,
    });

    await worker.runUntil(async () => {
      const handle = await testEnv.client.workflow.start(prReviewWorkflow, {
        taskQueue,
        workflowId: `pr-stale-mentions-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            prNumber: 777,
            baseSha: '0'.repeat(40),
            headSha: 'a'.repeat(40),
            normalDebounceMs: 10,
            sandboxTaskQueue: taskQueue,
          },
        ],
      });

      await handle.signal(mentionSignal, {
        commentId: 4242,
        author: 'isac322',
        body: '@haechibot check this',
      });
      await testEnv.sleep('500 milliseconds');
      const st = await handle.query(getReviewStateQuery);
      expect(st.publishedCount).toBe(1);
      expect(st.lastReviewedSha).toBe('b'.repeat(40));
      expect(codexMentionsSeen).toEqual([[4242], [4242]]);

      await handle.signal(prClosedSignal);
      await handle.result();
    });
  }, 30000);

  it('replays pre-v2 prReviewWorkflow history cleanly via patched() and supports internalRereviewSignal', async () => {
    let preflightCalls = 0;
    const seenReasons: string[] = [];

    const activities: HaechiActivities = {
      async preflightPrActivity(input) {
        preflightCalls += 1;
        for (const m of input.mentions ?? []) {
          seenReasons.push(m.body);
        }
        return {
          shouldReview: true,
          projectOwner: 'isac322',
          baseRef: 'master',
          baseSha: '0'.repeat(40),
          headSha: input.headSha,
          currentPatchIds: [`patch-${preflightCalls}`],
        };
      },
      async setReviewStatusActivity() {},
      async runCodexReviewActivity() {
        return {
          verdict: okVerdict(),
          summary: 'ok',
          reviewBody: 'looks good',
          modelSummary: 'codex (mock)',
        };
      },
      async publishReviewActivity(input) {
        return {
          reviewId: `rev-${input.headSha}-${input.round}`,
          eventSubmitted: input.verdict.event,
          stale: false,
          status: 'created',
          publishedAt: '2026-12-09T00:00:00Z',
        };
      },
    };

    const taskQueue = `test-haechi-replay-${Date.now()}`;
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities,
    });

    const recordedHistory = await worker.runUntil(async () => {
      const handle = await testEnv.client.workflow.start(prReviewWorkflow, {
        taskQueue,
        workflowId: `pr-replay-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            prNumber: 778,
            baseSha: '0'.repeat(40),
            headSha: 'a'.repeat(40),
            normalDebounceMs: 10,
            sandboxTaskQueue: taskQueue,
          },
        ],
      });
      await testEnv.sleep('500 milliseconds');
      await handle.signal(internalRereviewSignal, {
        requestId: 'req-1',
        headSha: 'a'.repeat(40),
        reason: 'bulgasaribot fixed the failing case',
      });
      await testEnv.sleep('500 milliseconds');
      await handle.signal(prClosedSignal);
      await handle.result();
      expect(seenReasons).toEqual(['bulgasaribot fixed the failing case']);
      return await handle.fetchHistory();
    });

    await expect(Worker.runReplayHistory({ workflowBundle }, recordedHistory)).resolves.toBeUndefined();

    const isPatchMarker = (ev: NonNullable<typeof recordedHistory.events>[number]) =>
      ev.markerRecordedEventAttributes?.markerName === 'core_patch';
    const isPatchHistoryEvent = (ev: NonNullable<typeof recordedHistory.events>[number]) =>
      isPatchMarker(ev) ||
      ev.upsertWorkflowSearchAttributesEventAttributes?.searchAttributes?.indexedFields
        ?.TemporalChangeVersion != null;
    expect((recordedHistory.events ?? []).some(isPatchMarker)).toBe(true);

    const idMap = new Map<string, number>();
    const keptEvents: NonNullable<typeof recordedHistory.events> = [];
    for (const ev of recordedHistory.events ?? []) {
      if (isPatchHistoryEvent(ev)) continue;
      const newId = keptEvents.length + 1;
      if (ev.eventId != null) {
        idMap.set(String(ev.eventId), newId);
      }
      keptEvents.push({ ...ev, eventId: newId as unknown as typeof ev.eventId });
    }
    const remapEventIds = (obj: unknown): void => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (k.endsWith('EventId') && v != null) {
          const mapped = idMap.get(String(v));
          if (mapped !== undefined) {
            (obj as Record<string, unknown>)[k] = mapped;
          }
        } else if (typeof v === 'object') {
          remapEventIds(v);
        }
      }
    };
    for (const ev of keptEvents) {
      remapEventIds(ev);
    }
    const preV2History = { ...recordedHistory, events: keptEvents };

    await expect(Worker.runReplayHistory({ workflowBundle }, preV2History)).resolves.toBeUndefined();
  }, 30000);

  it('reconciles pending_setup (known=false) on 5m pending timer instead of 6h idle timeout', async () => {
    let reconcileCalls = 0;
    const readyNotifications: number[] = [];

    const builder: BulgasariBuilderActivities = {
      async runBulgasariCodingActivity() {
        throw new Error('unexpected coding turn');
      },
      async packageAndUploadWorkspaceActivity() {
        throw new Error('unexpected package');
      },
      async cleanupIssueWorkspaceActivity() {
        return { removedWorktree: true, removedCodexHome: true };
      },
      async runBuilderMaintenanceActivity() {
        return { prunedCaches: false, requestedDockerJanitor: false };
      },
    };
    const control: BulgasariControlActivities = {
      async postCommentReactionActivity() {},
      async applyIssueLabelsActivity() {
        return { applied: [], removed: [] };
      },
      async postIdempotentCommentActivity() {
        return { id: 1, htmlUrl: 'https://github.com/isac322/cc-lb/issues/779', created: true };
      },
      async createSecurityAdvisoryActivity() {
        throw new Error('unexpected advisory');
      },
      async mintStagingUploadTicketsActivity() {
        throw new Error('unexpected staging upload');
      },
      async publishBundleAndPrActivity() {
        throw new Error('unexpected pr publish');
      },
      async publishVisualEvidenceActivity() {
        throw new Error('unexpected visual publish');
      },
      async reconcilePrStateActivity() {
        reconcileCalls += 1;
        if (reconcileCalls === 1) {
          return {
            known: false,
            state: 'OPEN',
            draft: false,
            prNumber: 779,
            title: 'Pending setup',
            body: 'Body',
            url: 'https://github.com/isac322/cc-lb/pull/779',
            headBranch: 'bulgasaribot/issue-779',
            headSha: 'a'.repeat(40),
            defaultBranch: 'master',
            defaultSha: '0'.repeat(40),
            mergeable: 'UNKNOWN',
            mergeState: 'UNKNOWN',
            checksPending: false,
            failedCheckCount: 0,
            reviewStatusFailed: false,
            reviewStatusState: 'MISSING',
            expectsHaechiReview: true,
            ready: false,
            findings: {
              behind: false,
              conflicts: false,
              failedChecks: [],
              changeRequests: [],
              reviewThreads: [],
              prComments: [],
              triggeredByReviewerBot: false,
            },
          };
        }
        return {
          known: true,
          state: 'OPEN',
          draft: false,
          prNumber: 779,
          title: 'Pending setup',
          body: 'Body',
          url: 'https://github.com/isac322/cc-lb/pull/779',
          headBranch: 'bulgasaribot/issue-779',
          headSha: 'a'.repeat(40),
          defaultBranch: 'master',
          defaultSha: '0'.repeat(40),
          mergeable: 'MERGEABLE',
          mergeState: 'CLEAN',
          checksPending: false,
          failedCheckCount: 0,
          reviewStatusFailed: false,
          reviewStatusState: 'SUCCESS',
          expectsHaechiReview: true,
          ready: true,
          findings: {
            behind: false,
            conflicts: false,
            failedChecks: [],
            changeRequests: [],
            reviewThreads: [],
            prComments: [],
            triggeredByReviewerBot: false,
          },
        };
      },
      async assignAndNotifyPrReadyActivity(input) {
        readyNotifications.push(input.prNumber);
        return { notified: true, assigned: true };
      },
      async signalHaechiRereviewActivity() {},
      async sweepStaleStagingObjectsActivity() {
        return { deletedCount: 0 };
      },
    };

    const taskQueue = `test-bulgasari-pending-setup-${Date.now()}`;
    const worker = await Worker.create({
      connection: testEnv.nativeConnection,
      namespace: testEnv.namespace,
      taskQueue,
      workflowBundle,
      activities: { ...builder, ...control },
    });

    await worker.runUntil(async () => {
      const handle = await testEnv.client.workflow.start(issueLifecycleWorkflow, {
        taskQueue,
        workflowId: `issue-pending-setup-${Date.now()}`,
        args: [
          {
            repo: 'isac322/cc-lb',
            issueNumber: 779,
            defaultBranch: 'master',
            title: 'Pending setup test',
            body: 'body',
            actor: 'isac322',
            actorTrusted: true,
            projectOwner: 'isac322',
            triggerKind: 'issue_comment',
            builderTaskQueue: taskQueue,
            controlTaskQueue: taskQueue,
            phase: 'monitoring',
            prNumber: 779,
            branchName: 'bulgasaribot/issue-779',
            headSha: 'a'.repeat(40),
          },
        ],
      });

      await handle.signal(prSignal, {
        deliveryId: 'd-pending-init',
        prNumber: 779,
        headSha: 'a'.repeat(40),
      });
      await testEnv.sleep('100 milliseconds');
      expect(reconcileCalls).toBe(1);
      expect(readyNotifications).toEqual([]);

      await testEnv.sleep('6 minutes');
      expect(reconcileCalls).toBeGreaterThanOrEqual(2);
      expect(readyNotifications).toEqual([779]);
      await handle.signal(issueClosedSignal);
      const res = await handle.result();
      expect(res.phase).toBe('closed');
    });
  }, 30000);
});

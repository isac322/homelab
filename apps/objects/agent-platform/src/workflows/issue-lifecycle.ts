import {
  CancellationScope,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  isCancellation,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type {
  BulgasariBuilderActivities,
  BulgasariControlActivities,
} from '../activities/index.js';
import {
  type BulgasariRunMode,
  type ImplementResultPayload,
  type TriageResultPayload,
} from '../bulgasari/contracts.js';
import {
  type ManualPrSignal,
  type PrFindingsSnapshot,
  createEmptyRepairStreaks,
  formatDefaultManagedBranch,
  hasActionableFindings,
  planAutoRepair,
} from '../bulgasari/workflow-utils.js';
import {
  CONTINUE_AS_NEW_HISTORY_THRESHOLD,
  type IssueCommentSignalEvent,
  type IssueEditedSignalEvent,
  type IssueLifecycleState,
  type IssueLifecycleWorkflowInput,
  type PrSignalEvent,
} from './types.js';

export const issueCommentSignal = defineSignal<[IssueCommentSignalEvent]>('issueComment');
export const issueEditedSignal = defineSignal<[IssueEditedSignalEvent]>('issueEdited');
export const prSignal = defineSignal<[PrSignalEvent]>('prSignal');
export const closedSignal = defineSignal('closed');
export const operatorRetrySignal = defineSignal('operatorRetry');
export const operatorDismissSignal = defineSignal('operatorDismiss');
export const getIssueStateQuery = defineQuery<IssueLifecycleState>('getIssueState');

const MAX_QUEUED_SIGNALS = 50;
const CHECKS_PENDING_POLL_MS = 5 * 60_000;
const POST_PUSH_PENDING_POLL_MS = 30_000;
const POST_PUSH_POLL_WINDOW_MS = 90_000;
const OPEN_PR_IDLE_SWEEP_MS = 6 * 3600_000;

function errorSummary(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.slice(0, 400);
}

/**
 * Durable per-issue lifecycle workflow (`issue-lifecycle:<repo>#<num>`):
 * - Serializes triage, implement, followup, and bounded pr_repair per issue
 * - Separates builder execution (`bulgasari-builder`) from GitHub writes (`agent-control`)
 * - Enforces private GHSA hold, visual evidence GitHub hosting, 3-layer repair loop-breaker,
 *   merge-ready mentions / authorized squash merge, and immediate cleanup on close
 */
export async function issueLifecycleWorkflow(
  input: IssueLifecycleWorkflowInput,
): Promise<IssueLifecycleState> {
  const builderQueue = input.builderTaskQueue ?? 'bulgasari-builder';
  const controlQueue = input.controlTaskQueue ?? 'agent-control';

  const triageCoder = proxyActivities<Pick<BulgasariBuilderActivities, 'runBulgasariCodingActivity'>>({
    taskQueue: builderQueue,
    startToCloseTimeout: '75 minutes',
    heartbeatTimeout: '3 minutes',
    cancellationType: 'WAIT_CANCELLATION_COMPLETED',
    retry: {
      maximumAttempts: 4,
      initialInterval: '2 minutes',
      backoffCoefficient: 2,
      maximumInterval: '30 minutes',
      nonRetryableErrorTypes: ['BulgasariNonRetryableError'],
    },
  });

  const implementCoder = proxyActivities<
    Pick<BulgasariBuilderActivities, 'runBulgasariCodingActivity'>
  >({
    taskQueue: builderQueue,
    startToCloseTimeout: '375 minutes',
    heartbeatTimeout: '3 minutes',
    cancellationType: 'WAIT_CANCELLATION_COMPLETED',
    retry: {
      maximumAttempts: 4,
      initialInterval: '2 minutes',
      backoffCoefficient: 2,
      maximumInterval: '30 minutes',
      nonRetryableErrorTypes: ['BulgasariNonRetryableError'],
    },
  });

  const builderUtils = proxyActivities<
    Pick<
      BulgasariBuilderActivities,
      'packageAndUploadWorkspaceActivity' | 'cleanupIssueWorkspaceActivity'
    >
  >({
    taskQueue: builderQueue,
    startToCloseTimeout: '15 minutes',
    retry: {
      maximumAttempts: 3,
      initialInterval: '10s',
      backoffCoefficient: 2,
    },
  });

  const control = proxyActivities<BulgasariControlActivities>({
    taskQueue: controlQueue,
    startToCloseTimeout: '5 minutes',
    retry: {
      maximumAttempts: 10,
      initialInterval: '2s',
      maximumInterval: '60s',
      backoffCoefficient: 2,
    },
  });

  const state: IssueLifecycleState = {
    repo: input.repo,
    issueNumber: input.issueNumber,
    phase: input.phase ?? (input.prNumber ? 'monitoring' : 'triage'),
    prNumber: input.prNumber,
    branchName: input.branchName ?? formatDefaultManagedBranch(input.issueNumber),
    headSha: input.headSha,
    autoMerge: input.autoMerge ?? false,
    notifiedHead: input.notifiedHead,
    repairStreaks: input.repairStreaks ?? createEmptyRepairStreaks(),
    securityAdvisoryLocked: input.securityAdvisoryLocked ?? false,
    codexThreadId: input.codexThreadId ?? null,
    codexTurnCount: input.codexTurnCount ?? 0,
    attentionState: input.attentionState ?? { active: false, reason: '', stage: '' },
    lastSummary: input.lastSummary,
  };

  let currentTitle = input.title;
  let currentBody = input.body;
  let implementationBrief = input.implementationBrief ?? null;
  let codexLastTurnAtMs = input.codexLastTurnAtMs ?? null;
  let codexLastInputTokens = input.codexLastInputTokens ?? null;
  let isClosed = false;
  let prDirty =
    input.prDirty ??
    Boolean(input.prNumber && !input.isContinueAsNew && input.triggerKind === 'pr_signal');
  let checksPending = input.checksPending ?? false;
  let lastPushAtMs = 0;
  let activeScope: CancellationScope | null = null;
  let attentionActionRequested: 'retry' | 'dismiss' | null = null;

  const pendingComments: IssueCommentSignalEvent[] = [...(input.pendingComments ?? [])];
  const pendingEdits: IssueEditedSignalEvent[] = [...(input.pendingEdits ?? [])];
  const pendingPrSignals: PrSignalEvent[] = [...(input.pendingPrSignals ?? [])];

  setHandler(getIssueStateQuery, () => state);

  setHandler(closedSignal, () => {
    isClosed = true;
    state.phase = 'closed';
    if (activeScope) {
      activeScope.cancel();
    }
  });

  setHandler(issueCommentSignal, (event) => {
    if (pendingComments.length < MAX_QUEUED_SIGNALS) {
      pendingComments.push(event);
    }
    if (
      state.phase === 'needs_attention' &&
      event.actorTrusted &&
      /@bulgasaribot\b/i.test(event.body)
    ) {
      attentionActionRequested = 'retry';
    }
  });

  setHandler(issueEditedSignal, (event) => {
    currentTitle = event.title;
    currentBody = event.body;
    if (pendingEdits.length < MAX_QUEUED_SIGNALS) {
      pendingEdits.push(event);
    }
  });

  setHandler(prSignal, (event) => {
    if (event.prNumber && !state.prNumber) {
      state.prNumber = event.prNumber;
    }
    if (event.branchName) {
      state.branchName = event.branchName;
    }
    if (!state.prNumber) {
      return;
    }
    prDirty = true;
    if (pendingPrSignals.length < MAX_QUEUED_SIGNALS) {
      pendingPrSignals.push(event);
    }
    if (state.phase === 'needs_attention' && event.manual?.actorTrusted) {
      attentionActionRequested = 'retry';
    }
  });

  setHandler(operatorRetrySignal, () => {
    attentionActionRequested = 'retry';
  });

  setHandler(operatorDismissSignal, () => {
    attentionActionRequested = 'dismiss';
  });

  const enterNeedsAttention = async (stage: string, reason: string, targetNumber: number) => {
    state.attentionState = { active: true, stage, reason };
    state.phase = 'needs_attention';
    const cleanReason = reason.slice(0, 1000);
    await control
      .applyIssueLabelsActivity({
        repo: state.repo,
        issueNumber: targetNumber,
        add: ['agent:needs-attention'],
        remove: [],
        managed: true,
      })
      .catch(() => undefined);
    await control
      .postIdempotentCommentActivity({
        repo: state.repo,
        issueNumber: targetNumber,
        markerKey: `attention:${workflowInfo().runId}:${stage}:${workflowInfo().historyLength}`,
        body: `⚠️ **Bulgasaribot needs attention** (stage: \`${stage}\`)\n\n${cleanReason}\n\nSend \`operatorRetry\` or mention \`@bulgasaribot\` after fixing the blocker, or \`operatorDismiss\` to clear.`,
      })
      .catch(() => undefined);
  };

  const clearAttentionIfActive = async () => {
    if (!state.attentionState.active) return;
    state.attentionState = { active: false, reason: '', stage: '' };
    await control
      .applyIssueLabelsActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        add: [],
        remove: ['agent:needs-attention'],
        managed: true,
      })
      .catch(() => undefined);
    if (state.prNumber && state.prNumber !== state.issueNumber) {
      await control
        .applyIssueLabelsActivity({
          repo: state.repo,
          issueNumber: state.prNumber,
          add: [],
          remove: ['agent:needs-attention'],
          managed: true,
        })
        .catch(() => undefined);
    }
  };

  const runCodingStage = async (params: {
    mode: BulgasariRunMode;
    runId: string;
    title: string;
    body: string;
    actor: string;
    actorTrusted: boolean;
    prFindings?: PrFindingsSnapshot | null;
    manualSignal?: ManualPrSignal | null;
  }) => {
    const tickets = await control.mintStagingUploadTicketsActivity({
      repo: state.repo,
      issueNumber: state.issueNumber,
      runId: params.runId,
      maxVisualCount: 0,
    });
    const budgetMs = params.mode === 'triage' ? 60 * 60_000 : 360 * 60_000;
    const deadlineUtcIso = new Date(Date.now() + budgetMs).toISOString();
    const proxy = params.mode === 'triage' ? triageCoder : implementCoder;

    const scope = new CancellationScope();
    activeScope = scope;
    try {
      const out = await scope.run(() =>
        proxy.runBulgasariCodingActivity({
          runId: params.runId,
          repo: state.repo,
          issueNumber: state.issueNumber,
          prNumber: state.prNumber ?? null,
          branchName: state.branchName,
          defaultBranch: input.defaultBranch,
          mode: params.mode,
          title: params.title,
          body: params.body,
          actor: params.actor,
          actorTrusted: params.actorTrusted,
          implementationBrief,
          prFindings: params.prFindings,
          manualSignal: params.manualSignal,
          deadlineUtcIso,
          priorSummaryHandoff: state.lastSummary ?? null,
          resumeThreadId: state.codexThreadId,
          priorTurnCount: state.codexTurnCount,
          priorLastTurnAtMs: codexLastTurnAtMs,
          priorLastInputTokens: codexLastInputTokens,
          logPutUrl: tickets.logPutUrl,
          logS3Key: tickets.logS3Key,
        }),
      );
      state.codexThreadId = out.codexThreadId;
      state.codexTurnCount = out.turnCount;
      codexLastTurnAtMs = Date.now();
      codexLastInputTokens = out.inputTokens;
      return out;
    } finally {
      if (activeScope === scope) {
        activeScope = null;
      }
    }
  };

  const publishImplementOutcome = async (params: {
    mode: 'implement' | 'followup' | 'pr_repair';
    deliveryId: string;
    result: ImplementResultPayload;
    triggeredByReviewerBot?: boolean;
  }): Promise<void> => {
    const res = params.result;
    state.lastSummary = res.summary;

    if (res.status === 'ready' && res.pr) {
      const tickets = await control.mintStagingUploadTicketsActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        runId: params.deliveryId,
        maxVisualCount: res.visual_evidence_manifest ? 20 : 0,
      });

      const packaged = await builderUtils.packageAndUploadWorkspaceActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        branchName: state.branchName,
        defaultBranch: input.defaultBranch,
        manifestPath: res.visual_evidence_manifest,
        bundlePutUrl: tickets.bundlePutUrl,
        bundleS3Key: tickets.bundleS3Key,
        visualPutTickets: tickets.visualPutTickets,
      });

      let targetPrNumber = state.prNumber;
      if (packaged.hasChanges && packaged.bundleS3Key && packaged.bundleSha256 && packaged.bundleBytes) {
        const pushed = await control.publishBundleAndPrActivity({
          repo: state.repo,
          issueNumber: state.issueNumber,
          defaultBranch: input.defaultBranch,
          branchName: packaged.branchName,
          baseSha: packaged.baseSha,
          headSha: packaged.headSha,
          remoteHeadSha: packaged.remoteHeadSha,
          bundleS3Key: packaged.bundleS3Key,
          bundleSha256: packaged.bundleSha256,
          bundleBytes: packaged.bundleBytes,
          title: res.pr.title,
          body: res.pr.body,
          existingPrNumber: state.prNumber,
        });
        targetPrNumber = pushed.prNumber;
        state.prNumber = pushed.prNumber;
        state.headSha = pushed.headSha;
        prDirty = true;
        lastPushAtMs = Date.now();

        if (packaged.visualArtifacts.length > 0) {
          await control.publishVisualEvidenceActivity({
            repo: state.repo,
            issueNumber: state.issueNumber,
            prNumber: pushed.prNumber,
            headSha: pushed.headSha,
            defaultBranch: input.defaultBranch,
            bodyIntro: res.summary,
            artifacts: packaged.visualArtifacts,
            reuseExisting: false,
          });
        }

        const noteBody =
          params.mode === 'pr_repair'
            ? res.issue_comment || `Pushed repair commit \`${pushed.headSha.slice(0, 12)}\` for ${pushed.url}.`
            : `Opened/updated pull request #${pushed.prNumber}: ${pushed.url}${res.issue_comment ? `\n\n${res.issue_comment}` : ''}`;

        await control.postIdempotentCommentActivity({
          repo: state.repo,
          issueNumber: params.mode === 'pr_repair' && targetPrNumber ? targetPrNumber : state.issueNumber,
          markerKey: `pr-note:${params.deliveryId}:${pushed.headSha.slice(0, 12)}`,
          body: noteBody,
        });
      } else if (!state.prNumber) {
        await enterNeedsAttention(
          params.mode,
          'Agent returned status="ready" with no commits ahead of base branch.',
          state.issueNumber,
        );
        return;
      } else {
        if (packaged.visualArtifacts.length > 0 && state.headSha) {
          await control.publishVisualEvidenceActivity({
            repo: state.repo,
            issueNumber: state.issueNumber,
            prNumber: state.prNumber,
            headSha: state.headSha,
            defaultBranch: input.defaultBranch,
            bodyIntro: res.summary,
            artifacts: packaged.visualArtifacts,
            reuseExisting: false,
          });
        }
        const noopNote = res.issue_comment || (params.mode === 'pr_repair' ? res.summary : '');
        if (noopNote) {
          await control.postIdempotentCommentActivity({
            repo: state.repo,
            issueNumber: state.prNumber,
            markerKey: `ready-noop:${params.deliveryId}`,
            body: noopNote,
          });
          if (params.mode === 'pr_repair' && params.triggeredByReviewerBot && state.headSha) {
            await control
              .signalHaechiRereviewActivity({
                repo: state.repo,
                prNumber: state.prNumber,
                headSha: state.headSha,
                reason: `bulgasaribot completed pr_repair with no new commits: ${res.summary}`,
              })
              .catch(() => undefined);
          }
        } else if (params.mode === 'pr_repair') {
          await enterNeedsAttention(
            'pr_repair',
            'Agent returned status="ready" with no commits ahead of remote PR head and no explanation.',
            state.prNumber,
          );
          return;
        }
      }

      await clearAttentionIfActive();
      state.phase = 'monitoring';
      return;
    }

    if (res.status === 'no_change') {
      if (res.visual_evidence_manifest && state.prNumber && state.headSha) {
        const tickets = await control.mintStagingUploadTicketsActivity({
          repo: state.repo,
          issueNumber: state.issueNumber,
          runId: `${params.deliveryId}-visual`,
          maxVisualCount: 20,
        });
        const packaged = await builderUtils.packageAndUploadWorkspaceActivity({
          repo: state.repo,
          issueNumber: state.issueNumber,
          branchName: state.branchName,
          defaultBranch: input.defaultBranch,
          manifestPath: res.visual_evidence_manifest,
          bundlePutUrl: tickets.bundlePutUrl,
          bundleS3Key: tickets.bundleS3Key,
          visualPutTickets: tickets.visualPutTickets,
        });
        if (packaged.visualArtifacts.length > 0) {
          await control.publishVisualEvidenceActivity({
            repo: state.repo,
            issueNumber: state.issueNumber,
            prNumber: state.prNumber,
            headSha: state.headSha,
            defaultBranch: input.defaultBranch,
            bodyIntro: res.summary,
            artifacts: packaged.visualArtifacts,
            reuseExisting: true,
          });
        }
      }

      if (res.issue_comment) {
        await control.postIdempotentCommentActivity({
          repo: state.repo,
          issueNumber: params.mode === 'pr_repair' && state.prNumber ? state.prNumber : state.issueNumber,
          markerKey: `reply:${params.deliveryId}`,
          body: res.issue_comment,
        });
      }

      if (
        params.mode === 'pr_repair' &&
        params.triggeredByReviewerBot &&
        state.prNumber &&
        state.headSha
      ) {
        await control
          .signalHaechiRereviewActivity({
            repo: state.repo,
            prNumber: state.prNumber,
            headSha: state.headSha,
            reason: `bulgasaribot completed pr_repair with no_change rebuttal: ${res.summary}`,
          })
          .catch(() => undefined);
      }

      await clearAttentionIfActive();
      state.phase = state.prNumber ? 'monitoring' : 'triaged';
      return;
    }

    if (res.status === 'needs_info') {
      await control.applyIssueLabelsActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        add: ['triage:needs-info'],
        remove: [],
      });
      const qList = res.questions.map((q, idx) => `${idx + 1}. ${q}`).join('\n');
      const bodyText = res.issue_comment
        ? `${res.issue_comment.trimEnd()}\n\n## Questions\n\n${qList}`
        : `## Questions\n\n${qList}`;
      await control.postIdempotentCommentActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        markerKey: `needs-info:${params.deliveryId}`,
        body: bodyText,
      });
      await clearAttentionIfActive();
      state.phase = state.prNumber ? 'monitoring' : 'triaged';
      return;
    }

    // blocked
    await enterNeedsAttention(params.mode, res.blockers.join('\n'), state.issueNumber);
  };

  const applyTriageAndMaybeImplement = async (params: {
    deliveryId: string;
    actor: string;
    actorTrusted: boolean;
    commentBody?: string;
    triage: TriageResultPayload;
  }): Promise<void> => {
    const t = params.triage;
    state.lastSummary = t.summary;

    if (t.security_advisory !== null) {
      await control.createSecurityAdvisoryActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        idempotencyKey: params.deliveryId,
        advisory: t.security_advisory,
      });
      state.securityAdvisoryLocked = true;
      state.phase = 'security_hold';
      return;
    }

    if (t.status === 'blocked') {
      await enterNeedsAttention('triage', t.blockers.join('\n') || t.summary, state.issueNumber);
      return;
    }

    if (t.labels.add.length > 0 || t.labels.remove.length > 0) {
      await control.applyIssueLabelsActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        add: t.labels.add,
        remove: t.labels.remove,
      });
    }

    if (t.comment) {
      await control.postIdempotentCommentActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        markerKey: `triage:${params.deliveryId}`,
        body: t.comment,
      });
    }

    await clearAttentionIfActive();
    state.phase = 'triaged';

    if (!isClosed && t.next_action === 'implement' && t.implementation_brief) {
      implementationBrief = t.implementation_brief;
      state.phase = 'implementing';
      const implOut = await runCodingStage({
        mode: 'implement',
        runId: `${params.deliveryId}-impl`,
        title: currentTitle,
        body: params.commentBody
          ? `${currentBody}\n\n---\nComment trigger by ${params.actor}:\n${params.commentBody}`
          : currentBody,
        actor: params.actor,
        actorTrusted: params.actorTrusted,
      });
      if (implOut.implementResult) {
        await publishImplementOutcome({
          mode: 'implement',
          deliveryId: `${params.deliveryId}-impl`,
          result: implOut.implementResult,
        });
      }
    }
  };

  if (state.securityAdvisoryLocked) {
    state.phase = 'security_hold';
    await condition(() => isClosed);
    if (isClosed) {
      await builderUtils
        .cleanupIssueWorkspaceActivity({
          repo: state.repo,
          issueNumber: state.issueNumber,
          branchName: state.branchName,
        })
        .catch(() => undefined);
    }
    return state;
  }

  // Initial triage if launched directly via issues.opened (comments go through signalWithStart -> pendingComments)
  if (
    !input.isContinueAsNew &&
    input.triggerKind !== 'pr_signal' &&
    input.triggerKind !== 'issue_comment' &&
    state.phase === 'triage' &&
    !isClosed
  ) {
    const initialDelivery = input.deliveryId ?? workflowInfo().runId;
    try {
      const triageOut = await runCodingStage({
        mode: 'triage',
        runId: initialDelivery,
        title: currentTitle,
        body: currentBody,
        actor: input.actor,
        actorTrusted: input.actorTrusted,
      });
      if (triageOut.triageResult) {
        await applyTriageAndMaybeImplement({
          deliveryId: initialDelivery,
          actor: input.actor,
          actorTrusted: input.actorTrusted,
          triage: triageOut.triageResult,
        });
      }
    } catch (err) {
      if (!isCancellation(err)) {
        await enterNeedsAttention('triage', errorSummary(err), state.issueNumber);
      }
    }
  }

  while (!isClosed) {
    if (wfHasSecurityHold(state)) {
      pendingComments.length = 0;
      pendingEdits.length = 0;
      pendingPrSignals.length = 0;
      prDirty = false;
      await condition(() => isClosed);
      break;
    }

    if (attentionActionRequested === 'dismiss') {
      attentionActionRequested = null;
      await clearAttentionIfActive();
      state.phase = state.prNumber ? 'monitoring' : 'triaged';
    } else if (attentionActionRequested === 'retry') {
      attentionActionRequested = null;
      await clearAttentionIfActive();
      if (state.prNumber) {
        state.phase = 'monitoring';
        state.repairStreaks = createEmptyRepairStreaks();
        prDirty = true;
      } else {
        state.phase = 'triage';
        if (pendingComments.length === 0) {
          pendingComments.unshift({
            deliveryId: `retry-${workflowInfo().historyLength}`,
            commentId: 0,
            author: input.projectOwner,
            actorTrusted: true,
            title: currentTitle,
            body: 'Operator requested retry.',
          });
        }
      }
    }

    if (pendingComments.length > 0 && state.phase !== 'needs_attention') {
      const comment = pendingComments.shift()!;
      if (comment.commentId > 0) {
        await control
          .postCommentReactionActivity({
            repo: state.repo,
            targetType: 'issue_comment',
            commentId: comment.commentId,
            content: 'eyes',
          })
          .catch(() => undefined);
      }
      currentTitle = comment.title || currentTitle;
      try {
        const inImplPhase =
          Boolean(state.prNumber) ||
          state.phase === 'implementing' ||
          state.phase === 'monitoring' ||
          state.phase === 'pr_repair';

        if (inImplPhase) {
          state.phase = 'implementing';
          const out = await runCodingStage({
            mode: 'followup',
            runId: comment.deliveryId,
            title: currentTitle,
            body: `Follow-up comment by ${comment.author}:\n\n${comment.body}`,
            actor: comment.author,
            actorTrusted: comment.actorTrusted,
          });
          if (out.implementResult) {
            await publishImplementOutcome({
              mode: 'followup',
              deliveryId: comment.deliveryId,
              result: out.implementResult,
            });
          }
        } else {
          state.phase = 'triage';
          const out = await runCodingStage({
            mode: 'triage',
            runId: comment.deliveryId,
            title: currentTitle,
            body: `${currentBody}\n\n---\nNew comment by ${comment.author}:\n${comment.body}`,
            actor: comment.author,
            actorTrusted: comment.actorTrusted,
          });
          if (out.triageResult) {
            await applyTriageAndMaybeImplement({
              deliveryId: comment.deliveryId,
              actor: comment.author,
              actorTrusted: comment.actorTrusted,
              commentBody: comment.body,
              triage: out.triageResult,
            });
          }
        }
      } catch (err) {
        if (!isCancellation(err)) {
          await enterNeedsAttention('comment_turn', errorSummary(err), state.issueNumber);
        }
      }
      continue;
    }

    if (pendingEdits.length > 0 && state.phase !== 'needs_attention') {
      const latestEdit = pendingEdits.splice(0, pendingEdits.length).pop()!;
      const inImplPhase =
        Boolean(state.prNumber) ||
        state.phase === 'implementing' ||
        state.phase === 'monitoring' ||
        state.phase === 'pr_repair';
      if (inImplPhase) {
        try {
          const out = await runCodingStage({
            mode: 'followup',
            runId: latestEdit.deliveryId,
            title: latestEdit.title,
            body: `Issue title/body edited by ${latestEdit.author}.\n\nUpdated body:\n${latestEdit.body}`,
            actor: latestEdit.author,
            actorTrusted: latestEdit.actorTrusted,
          });
          if (out.implementResult) {
            await publishImplementOutcome({
              mode: 'followup',
              deliveryId: latestEdit.deliveryId,
              result: out.implementResult,
            });
          }
        } catch (err) {
          if (!isCancellation(err)) {
            await enterNeedsAttention('issue_edit', errorSummary(err), state.issueNumber);
          }
        }
      }
      continue;
    }

    if ((pendingPrSignals.length > 0 || prDirty) && state.prNumber && state.phase !== 'needs_attention') {
      let latestManual: ManualPrSignal | null = null;
      let anyClosed = false;
      const events = pendingPrSignals.splice(0, pendingPrSignals.length);
      for (const ev of events) {
        if (ev.reactionKind && ev.reactionCommentId) {
          await control
            .postCommentReactionActivity({
              repo: state.repo,
              targetType: ev.reactionKind,
              commentId: ev.reactionCommentId,
              content: 'eyes',
            })
            .catch(() => undefined);
        }
        if (ev.prClosed) anyClosed = true;
        if (ev.manual) {
          if (ev.manual.cancelMerge) {
            state.autoMerge = false;
            if (!ev.manual.pureCancelMerge) {
              latestManual = ev.manual;
              state.repairStreaks = createEmptyRepairStreaks();
            }
          } else {
            if (ev.manual.mergeRequested) {
              state.autoMerge = true;
            }
            latestManual = ev.manual;
            // Human repair signal resets repair budget
            state.repairStreaks = createEmptyRepairStreaks();
          }
        }
      }
      prDirty = false;

      if (anyClosed) {
        state.autoMerge = false;
      }

      try {
        const recon = await control.reconcilePrStateActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          projectOwner: input.projectOwner,
        });
        state.branchName = recon.headBranch || state.branchName;
        state.headSha = recon.headSha;
        checksPending = recon.checksPending;

        if (recon.state !== 'OPEN') {
          state.autoMerge = false;
          checksPending = false;
          await builderUtils
            .cleanupIssueWorkspaceActivity({
              repo: state.repo,
              issueNumber: state.issueNumber,
              branchName: state.branchName,
            })
            .catch(() => undefined);
          if (recon.state === 'MERGED') {
            state.phase = 'closed';
            return state;
          }
          state.prNumber = undefined;
          prDirty = false;
          pendingPrSignals.length = 0;
          state.phase = 'triaged';
          continue;
        }

        if (!recon.known || recon.draft) {
          continue;
        }

        if (recon.ready && (!latestManual || latestManual.pureMerge)) {
          if (!recon.checksPending) {
            if (state.autoMerge) {
              const mergeRes = await control.squashMergePrActivity({
                repo: state.repo,
                prNumber: recon.prNumber,
                expectedHeadSha: recon.headSha,
              });
              if (mergeRes.merged) {
                state.autoMerge = false;
                state.repairStreaks = createEmptyRepairStreaks();
                await builderUtils
                  .cleanupIssueWorkspaceActivity({
                    repo: state.repo,
                    issueNumber: state.issueNumber,
                    branchName: state.branchName,
                  })
                  .catch(() => undefined);
                state.phase = 'closed';
                return state;
              }
              state.autoMerge = false;
            }
            if (state.notifiedHead !== recon.headSha) {
              const notifyRes = await control.assignAndNotifyPrReadyActivity({
                repo: state.repo,
                prNumber: recon.prNumber,
                projectOwner: input.projectOwner,
                expectedHeadSha: recon.headSha,
              });
              if (notifyRes.notified) {
                state.notifiedHead = recon.headSha;
              }
            }
            state.repairStreaks = createEmptyRepairStreaks();
          }
          continue;
        }

        if (recon.checksPending) {
          continue;
        }

        const actionable = hasActionableFindings(recon.findings);
        if (!actionable && !latestManual) {
          continue;
        }

        const fingerprint = JSON.stringify({
          head: recon.headSha,
          base: recon.defaultSha,
          findings: recon.findings,
          manualId: latestManual?.id ?? null,
        });
        const unchanged = state.repairStreaks.attemptedFingerprint === fingerprint;
        const nowMs = Date.now();

        let shouldRepair = false;
        if (latestManual) {
          if (!unchanged) {
            shouldRepair = true;
            state.repairStreaks = {
              ...createEmptyRepairStreaks(),
              attemptedFingerprint: fingerprint,
            };
          }
        } else {
          const plan = planAutoRepair(state.repairStreaks, recon.findings, unchanged, nowMs);
          if (plan.kind === 'stop') {
            state.repairStreaks = { ...plan.streaks, attemptedFingerprint: fingerprint };
            if (plan.reason) {
              await control.postIdempotentCommentActivity({
                repo: state.repo,
                issueNumber: recon.prNumber,
                markerKey: `pr-repair-limit:${recon.prNumber}:${nowMs}`,
                body: `**Automatic repair stopped** — bulgasaribot stopped repairing this pull request at \`${recon.headSha}\`: ${plan.reason}. Mention \`@bulgasaribot\` in a comment to request another repair, or fix the cause manually; the limits reset when the pull request becomes merge-ready.`,
              });
            }
          } else if (plan.kind === 'start_cooling') {
            state.repairStreaks = plan.streaks;
          } else if (plan.kind === 'queue') {
            state.repairStreaks = { ...plan.streaks, attemptedFingerprint: fingerprint };
            shouldRepair = true;
          }
        }

        if (shouldRepair) {
          state.phase = 'pr_repair';
          const repairDelivery = `pr-repair-${recon.prNumber}-${recon.headSha.slice(0, 8)}-${nowMs}`;
          const repairOut = await runCodingStage({
            mode: 'pr_repair',
            runId: repairDelivery,
            title: recon.title || currentTitle,
            body:
              latestManual?.body ??
              `Automated PR repair for PR #${recon.prNumber} at head \`${recon.headSha}\`.`,
            actor: latestManual?.author ?? 'bulgasaribot[bot]',
            actorTrusted: latestManual ? latestManual.actorTrusted : true,
            prFindings: recon.findings,
            manualSignal: latestManual,
          });
          if (repairOut.implementResult) {
            await publishImplementOutcome({
              mode: 'pr_repair',
              deliveryId: repairDelivery,
              result: repairOut.implementResult,
              triggeredByReviewerBot: recon.findings.triggeredByReviewerBot,
            });
          }
        }
      } catch (err) {
        if (!isCancellation(err)) {
          await enterNeedsAttention('pr_repair', errorSummary(err), reconOrIssue(state));
        }
      }
      continue;
    }

    if (
      (workflowInfo().continueAsNewSuggested ||
        workflowInfo().historyLength >= CONTINUE_AS_NEW_HISTORY_THRESHOLD) &&
      !isClosed
    ) {
      await continueAsNew<typeof issueLifecycleWorkflow>({
        ...input,
        title: currentTitle,
        body: currentBody,
        isContinueAsNew: true,
        phase: state.phase,
        prNumber: state.prNumber,
        branchName: state.branchName,
        headSha: state.headSha,
        autoMerge: state.autoMerge,
        notifiedHead: state.notifiedHead,
        repairStreaks: state.repairStreaks,
        securityAdvisoryLocked: state.securityAdvisoryLocked,
        implementationBrief,
        lastSummary: state.lastSummary,
        codexThreadId: state.codexThreadId,
        codexTurnCount: state.codexTurnCount,
        codexLastTurnAtMs,
        codexLastInputTokens,
        attentionState: state.attentionState,
        checksPending,
        prDirty,
        pendingComments,
        pendingEdits,
        pendingPrSignals,
      });
    }

    const wakePredicate = () =>
      isClosed ||
      attentionActionRequested !== null ||
      (state.phase !== 'needs_attention' &&
        (pendingComments.length > 0 ||
          pendingEdits.length > 0 ||
          (Boolean(state.prNumber) && (pendingPrSignals.length > 0 || prDirty))));

    if (state.prNumber && state.phase !== 'needs_attention') {
      const nowMs = Date.now();
      let timeoutMs = OPEN_PR_IDLE_SWEEP_MS;
      if (checksPending) {
        timeoutMs =
          lastPushAtMs > 0 && nowMs - lastPushAtMs < POST_PUSH_POLL_WINDOW_MS
            ? POST_PUSH_PENDING_POLL_MS
            : CHECKS_PENDING_POLL_MS;
      } else if (state.repairStreaks.coolUntilMs && state.repairStreaks.coolUntilMs > nowMs) {
        timeoutMs = Math.min(OPEN_PR_IDLE_SWEEP_MS, state.repairStreaks.coolUntilMs - nowMs);
      }
      const fired = await condition(wakePredicate, Math.max(1000, timeoutMs));
      if (!fired && !isClosed && state.prNumber) {
        prDirty = true;
      }
    } else {
      await condition(wakePredicate);
    }
  }

  if (isClosed) {
    await builderUtils
      .cleanupIssueWorkspaceActivity({
        repo: state.repo,
        issueNumber: state.issueNumber,
        branchName: state.branchName,
      })
      .catch(() => undefined);
  }
  return state;
}

function wfHasSecurityHold(state: IssueLifecycleState): boolean {
  return state.securityAdvisoryLocked;
}

function reconOrIssue(state: IssueLifecycleState): number {
  return state.prNumber ?? state.issueNumber;
}

/**
 * Scheduled maintenance workflow running every 30 minutes on Temporal Schedule to prune stale
 * S3 staging artifacts and trigger builder cache/dockerd-janitor GC when idle.
 */
export async function bulgasariMaintenanceWorkflow(): Promise<{
  deletedStagingObjects: number;
  prunedCaches: boolean;
  requestedDockerJanitor: boolean;
}> {
  const control = proxyActivities<Pick<BulgasariControlActivities, 'sweepStaleStagingObjectsActivity'>>({
    taskQueue: 'agent-control',
    startToCloseTimeout: '5 minutes',
  });
  const builder = proxyActivities<Pick<BulgasariBuilderActivities, 'runBuilderMaintenanceActivity'>>({
    taskQueue: 'bulgasari-builder',
    startToCloseTimeout: '10 minutes',
  });
  const [s3Res, builderRes] = await Promise.all([
    control.sweepStaleStagingObjectsActivity(),
    builder.runBuilderMaintenanceActivity(),
  ]);
  return {
    deletedStagingObjects: s3Res.deletedCount,
    prunedCaches: builderRes.prunedCaches,
    requestedDockerJanitor: builderRes.requestedDockerJanitor,
  };
}

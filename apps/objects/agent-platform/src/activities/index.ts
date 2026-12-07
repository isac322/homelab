import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Context } from '@temporalio/activity';
import { resolveModelPolicy } from '../config/models.js';
import { loadRepoProfile } from '../config/profiles.js';
import {
  evaluateReviewVerdict,
  isCleanMergeOrRebaseCarryover,
} from '../context-pack/r2-policy.js';
import {
  runCodexIssueTask,
  runCodexPrReview,
  type CodingRunResult,
  type IssueTaskMode,
} from '../harness/codex-runner.js';
import type {
  BundleHandoffResult,
  CodexReviewActivityInput,
  CodexReviewActivityOutput,
  HindsightRetainInput,
  PreflightResult,
  PublishPrInput,
  PublishReviewInput,
} from '../workflows/types.js';

export interface HaechiActivities {
  preflightPrActivity(input: {
    repo: string;
    prNumber: number;
    baseSha: string;
    headSha: string;
    isDependabot: boolean;
    previousPatchIds?: string[];
    currentPatchIds?: string[];
    changedFiles?: string[];
    baseRef?: string;
  }): Promise<PreflightResult>;

  runCodexReviewActivity(input: CodexReviewActivityInput): Promise<CodexReviewActivityOutput>;

  publishReviewActivity(
    input: PublishReviewInput,
  ): Promise<{ reviewId: string; status: string; shadowReportUri?: string }>;

  retainHindsightActivity(input: HindsightRetainInput): Promise<{ retained: boolean; model: string }>;
}

export interface BulgasariActivities {
  runCodingTaskActivity(input: {
    repo: string;
    issueNumber: number;
    title: string;
    body: string;
    mode: IssueTaskMode;
    repoRoot: string;
  }): Promise<CodingRunResult>;

  createBundleArtifactActivity(input: {
    repo: string;
    issueNumber: number;
    branchName: string;
    headSha: string;
  }): Promise<BundleHandoffResult>;

  publishPullRequestActivity(input: PublishPrInput): Promise<{ prNumber: number; url: string }>;

  notifyOwnerActivity(input: {
    repo: string;
    issueNumber: number;
    projectOwner: string;
    reason: string;
    privateSecurityHold?: boolean;
  }): Promise<void>;
}

export interface DefaultActivitiesOptions {
  profilesDir: string;
  contractsDir: string;
}

function safeHeartbeat(details: unknown): void {
  try {
    Context.current().heartbeat(details);
  } catch {
    // Allow direct execution outside Temporal Activity runtime during local unit tests.
  }
}

export function createDefaultHaechiActivities(options: DefaultActivitiesOptions): HaechiActivities {
  return {
    async preflightPrActivity(input) {
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const changedFiles = input.changedFiles ?? [];
      const prevPatchIds = input.previousPatchIds ?? [];
      const currPatchIds = input.currentPatchIds ?? [];
      const baseRef = input.baseRef ?? profile.defaultBranch;

      if (isCleanMergeOrRebaseCarryover(prevPatchIds, currPatchIds)) {
        return {
          shouldReview: false,
          skipReason: 'clean_carryover',
          carryoverApproved: true,
          projectOwner: profile.projectOwner,
          baseRef,
          changedFiles,
          currentPatchIds: currPatchIds,
        };
      }

      return {
        shouldReview: true,
        projectOwner: profile.projectOwner,
        baseRef,
        changedFiles,
        currentPatchIds: currPatchIds,
      };
    },

    async runCodexReviewActivity(input) {
      safeHeartbeat({ stage: 'starting', prNumber: input.prNumber });
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const coreContract = await fs
        .readFile(path.join(options.contractsDir, 'haechibot-core.md'), 'utf8')
        .catch(() => '');

      let abortSignal: AbortSignal | undefined;
      try {
        abortSignal = Context.current().cancellationSignal;
      } catch {
        abortSignal = undefined;
      }

      const codexOutput = await runCodexPrReview({
        repo: input.repo,
        prNumber: input.prNumber,
        baseRef: input.baseRef,
        baseSha: input.baseSha,
        headSha: input.headSha,
        round: input.round,
        profile,
        repoRoot: process.cwd(),
        coreContract,
        signal: abortSignal,
        onProgress: (eventType) => safeHeartbeat({ stage: 'codex', eventType }),
      });

      const verdict = evaluateReviewVerdict({
        round: input.round,
        isBotAuthor: input.isBotAuthor,
        projectOwner: input.projectOwner,
        findings: codexOutput.findings,
      });

      return {
        verdict,
        summary: codexOutput.summary,
        modelSummary: 'codex (gpt-6.2-sol high)',
      };
    },

    async publishReviewActivity(input) {
      safeHeartbeat({ idempotencyKey: input.idempotencyKey, prNumber: input.prNumber });
      return {
        reviewId: `dryrun-${input.idempotencyKey}`,
        status: `published:${input.verdict.event}`,
      };
    },

    async retainHindsightActivity(input) {
      const policy = resolveModelPolicy('post_retain');
      return {
        retained: input.summary.trim().length > 0,
        model: policy.model,
      };
    },
  };
}

export function createDefaultBulgasariActivities(options: DefaultActivitiesOptions): BulgasariActivities {
  return {
    async runCodingTaskActivity(input) {
      safeHeartbeat({ issueNumber: input.issueNumber, mode: input.mode });
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const coreContract = await fs
        .readFile(path.join(options.contractsDir, 'bulgasaribot-core.md'), 'utf8')
        .catch(() => '');

      let abortSignal: AbortSignal | undefined;
      try {
        abortSignal = Context.current().cancellationSignal;
      } catch {
        abortSignal = undefined;
      }

      return runCodexIssueTask({
        issueNumber: input.issueNumber,
        title: input.title,
        body: input.body,
        mode: input.mode,
        profile,
        repoRoot: input.repoRoot,
        coreContract,
        signal: abortSignal,
        onProgress: (eventType) => safeHeartbeat({ stage: 'codex', eventType }),
      });
    },

    async createBundleArtifactActivity(input) {
      const digest = crypto
        .createHash('sha256')
        .update(`${input.repo}:${input.issueNumber}:${input.headSha}`)
        .digest('hex');
      return {
        bundleRef: {
          uri: `s3://agent-artifacts/${input.repo}/issue-${input.issueNumber}/${input.headSha}.bundle`,
          sha256: digest,
          bytes: 0,
        },
        visualRefs: [],
        branchName: input.branchName,
        headSha: input.headSha,
      };
    },

    async publishPullRequestActivity(input) {
      return {
        prNumber: input.existingPrNumber ?? input.issueNumber + 1000,
        url: `https://github.com/${input.repo}/pull/${input.existingPrNumber ?? input.issueNumber + 1000}`,
      };
    },

    async notifyOwnerActivity(_input) {
      return;
    },
  };
}

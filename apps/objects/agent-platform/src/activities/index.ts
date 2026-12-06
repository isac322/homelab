import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Context } from '@temporalio/activity';
import { resolveModelPolicy, type ModelScope } from '../config/models.js';
import { loadRepoProfile } from '../config/profiles.js';
import { buildContextPack } from '../context-pack/builder.js';
import {
  classifyDependabotPr,
  classifyPrChangeKind,
  isCleanMergeOrRebaseCarryover,
  isDependencyFile,
} from '../context-pack/classifier.js';
import { evaluateReviewVerdict } from '../context-pack/r2-policy.js';
import { SandboxAgentAdapter, type CodingAgentAdapter } from '../harness/bulgasari-adapter.js';
import { deduplicateFindings, runReviewLens, type LensOutput, type ReviewLensId } from '../harness/lens-runner.js';
import type { IssueTaskMode, CodingRunResult } from '../harness/bulgasari-adapter.js';
import type {
  BundleHandoffResult,
  ContextPackHandle,
  HindsightRetainInput,
  PreflightResult,
  PublishPrInput,
  PublishReviewInput,
  SynthesizeChallengeInput,
} from '../workflows/types.js';
import type { EvaluatedReviewVerdict } from '../context-pack/r2-policy.js';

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
  }): Promise<PreflightResult>;

  buildContextPackActivity(input: {
    repo: string;
    prNumber: number;
    baseSha: string;
    headSha: string;
    repoRoot: string;
    unifiedDiff: string;
    s3BaseUri?: string;
  }): Promise<ContextPackHandle>;

  runReviewLensActivity(input: {
    repo: string;
    prNumber: number;
    round: number;
    lens: ReviewLensId;
    scope: ModelScope;
    repoRoot: string;
    contextPackHandle: ContextPackHandle;
  }): Promise<LensOutput>;

  synthesizeAndChallengeActivity(
    input: SynthesizeChallengeInput,
  ): Promise<EvaluatedReviewVerdict>;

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
  codingAdapter?: CodingAgentAdapter;
}

function safeHeartbeat(details: unknown): void {
  try {
    Context.current().heartbeat(details);
  } catch {
    // Allow direct execution outside Temporal Activity runtime during local unit tests or CLI benchmarks.
  }
}

export function createDefaultHaechiActivities(options: DefaultActivitiesOptions): HaechiActivities {
  return {
    async preflightPrActivity(input) {
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const changedFiles = input.changedFiles ?? [];
      const prevPatchIds = input.previousPatchIds ?? [];
      const currPatchIds = input.currentPatchIds ?? [];

      if (isCleanMergeOrRebaseCarryover(prevPatchIds, currPatchIds)) {
        return {
          shouldReview: false,
          skipReason: 'clean_carryover',
          carryoverApproved: true,
          isDependabot: input.isDependabot,
          changeKind: classifyPrChangeKind(changedFiles),
          lenses: [],
          modelScope: 'docs_convention_p3',
          projectOwner: profile.projectOwner,
          changedFiles,
          currentPatchIds: currPatchIds,
        };
      }

      if (input.isDependabot) {
        const depClass = classifyDependabotPr(
          {
            isDependabot: true,
            changedFiles,
            hasCodeChanges: changedFiles.some((f) => !isDependencyFile(f)),
            updates: [],
          },
          profile,
        );
        if (depClass.tier === 'D0') {
          return {
            shouldReview: false,
            skipReason: 'dependabot_d0',
            carryoverApproved: true,
            isDependabot: true,
            dependabotTier: 'D0',
            changeKind: 'code',
            lenses: [],
            modelScope: 'dependabot_d1',
            projectOwner: profile.projectOwner,
            changedFiles,
            currentPatchIds: currPatchIds,
          };
        }
        return {
          shouldReview: true,
          isDependabot: true,
          dependabotTier: depClass.tier,
          changeKind: 'code',
          lenses: depClass.tier === 'D1' ? ['correctness', 'security'] : ['correctness', 'security', 'test_audit'],
          modelScope: depClass.modelScope ?? 'dependabot_d2',
          projectOwner: profile.projectOwner,
          changedFiles,
          currentPatchIds: currPatchIds,
        };
      }

      const changeKind = classifyPrChangeKind(changedFiles);
      const isDocsOnly = changeKind === 'docs_prose';

      return {
        shouldReview: true,
        isDependabot: false,
        changeKind,
        lenses: isDocsOnly
          ? ['docs_convention']
          : ['correctness', 'concurrency', 'security', 'test_audit'],
        modelScope: isDocsOnly ? 'docs_convention_p3' : 'core_review',
        projectOwner: profile.projectOwner,
        changedFiles,
        currentPatchIds: currPatchIds,
      };
    },

    async buildContextPackActivity(input) {
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const pack = await buildContextPack({
        repoRoot: input.repoRoot,
        profile,
        prNumber: input.prNumber,
        baseSha: input.baseSha,
        headSha: input.headSha,
        unifiedDiff: input.unifiedDiff,
        s3SpilloverBaseUri: input.s3BaseUri,
      });

      if (pack.spilloverRequired && pack.artifactRef) {
        return {
          spilloverRef: pack.artifactRef,
          sha256: pack.sha256,
          bytes: pack.totalBytes,
        };
      }

      return {
        inlinePack: pack,
        sha256: pack.sha256,
        bytes: pack.totalBytes,
      };
    },

    async runReviewLensActivity(input) {
      safeHeartbeat({ lens: input.lens, stage: 'starting' });
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const coreContract = await fs.readFile(
        path.join(options.contractsDir, 'haechibot-core.md'),
        'utf8',
      );
      if (!input.contextPackHandle.inlinePack) {
        throw new Error(
          `Context Pack spilled to S3 (${input.contextPackHandle.spilloverRef?.uri ?? 'unknown'}); attach S3 hydration before live run.`,
        );
      }

      let abortSignal: AbortSignal | undefined;
      try {
        abortSignal = Context.current().cancellationSignal;
      } catch {
        abortSignal = undefined;
      }

      const output = await runReviewLens({
        lens: input.lens,
        scope: input.scope,
        coreContract,
        profile,
        contextPack: input.contextPackHandle.inlinePack,
        toolsContext: {
          repoRoot: input.repoRoot,
          hindsightBank: profile.hindsightBank,
          botTag: 'bot:haechi',
        },
        round: input.round,
        signal: abortSignal,
      });

      safeHeartbeat({ lens: input.lens, stage: 'completed', findings: output.findings.length });
      return output;
    },

    async synthesizeAndChallengeActivity(input) {
      const merged = deduplicateFindings(input.lensOutputs);
      return evaluateReviewVerdict({
        round: input.round,
        isBotAuthor: input.isBotAuthor,
        projectOwner: input.projectOwner,
        findings: merged,
      });
    },

    async publishReviewActivity(input) {
      safeHeartbeat({ idempotencyKey: input.idempotencyKey, prNumber: input.prNumber });
      // Concrete GitHub REST/GraphQL client will live in github-publisher; Phase 0 returns deterministic ack.
      return {
        reviewId: `dryrun-${input.idempotencyKey}`,
        status: `published:${input.verdict.event}`,
      };
    },

    async retainHindsightActivity(input) {
      const policy = resolveModelPolicy('post_retain');
      // Async post-retain summary uses gpt-6-luna; Phase 0 verifies contract & model routing.
      return {
        retained: input.summary.trim().length > 0,
        model: policy.model,
      };
    },
  };
}

export function createDefaultBulgasariActivities(options: DefaultActivitiesOptions): BulgasariActivities {
  const adapter = options.codingAdapter ?? new SandboxAgentAdapter();

  return {
    async runCodingTaskActivity(input) {
      safeHeartbeat({ issueNumber: input.issueNumber, mode: input.mode });
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const coreContract = await fs.readFile(
        path.join(options.contractsDir, 'bulgasaribot-core.md'),
        'utf8',
      );
      let abortSignal: AbortSignal | undefined;
      try {
        abortSignal = Context.current().cancellationSignal;
      } catch {
        abortSignal = undefined;
      }

      return adapter.runTask({
        issueNumber: input.issueNumber,
        title: input.title,
        body: input.body,
        mode: input.mode,
        profile,
        coreContract,
        repoRoot: input.repoRoot,
        toolsContext: {
          repoRoot: input.repoRoot,
          hindsightBank: profile.hindsightBank,
          botTag: 'bot:bulgasari',
        },
        signal: abortSignal,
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

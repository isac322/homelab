import {
  BULGASARI_BOT_LOGIN,
  HAECHI_BOT_LOGIN,
  KNOWN_TRIGGER_BOTS,
  OPEN_DISCUSSION_LABEL,
  buildManualPrSignal,
  isAgentMarkerText,
  mentionsBot,
} from './contracts.js';
import {
  type ManualPrSignal,
  parseIssueNumberFromManagedBranch,
} from './workflow-utils.js';

export class TrustUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrustUnavailableError';
  }
}

export type TrustedLookupFn = (repo: string, login: string) => Promise<boolean>;

const SHA_RE = /^[0-9a-f]{40}$/i;

export type ClassifiedBulgasariEvent =
  | {
      kind: 'issue_opened';
      deliveryId: string;
      repo: string;
      defaultBranch: string;
      issueNumber: number;
      title: string;
      body: string;
      actor: string;
      trusted: boolean;
    }
  | {
      kind: 'issue_edited';
      deliveryId: string;
      repo: string;
      defaultBranch: string;
      issueNumber: number;
      title: string;
      body: string;
      actor: string;
      trusted: boolean;
    }
  | {
      kind: 'issue_comment';
      deliveryId: string;
      repo: string;
      defaultBranch: string;
      issueNumber: number;
      commentId: number;
      title: string;
      issueBody: string;
      body: string;
      actor: string;
      trusted: boolean;
    }
  | {
      kind: 'pr_signal';
      deliveryId: string;
      repo: string;
      defaultBranch?: string;
      prNumber?: number;
      managedIssue?: number;
      headSha?: string;
      branchName?: string;
      prClosed?: boolean;
      passiveOnly?: boolean;
      allPrs?: boolean;
      prNumbersFromCheck?: number[];
      manual?: ManualPrSignal;
      reactionKind?: 'pull_request_review_comment' | 'issue_comment';
      reactionCommentId?: number;
    }
  | {
      kind: 'issue_closed';
      deliveryId: string;
      repo: string;
      issueNumber: number;
    }
  | {
      kind: 'ignored';
      reason: string;
      httpStatus: 202 | 400;
    };

function isPositiveInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val > 0;
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractLabels(issue: Record<string, unknown>): Set<string> {
  const labels = issue.labels;
  if (!Array.isArray(labels)) return new Set();
  const out = new Set<string>();
  for (const item of labels) {
    const obj = asObj(item);
    if (obj && typeof obj.name === 'string') {
      out.add(obj.name.toLowerCase());
    }
  }
  return out;
}

function isBotSenderLogin(login: string, senderType?: unknown): boolean {
  const lower = login.toLowerCase();
  if (typeof senderType === 'string' && senderType !== 'User') return true;
  return (
    lower.endsWith('[bot]') ||
    lower === 'dependabot' ||
    lower === 'bulgasaribot' ||
    lower === 'haechibot'
  );
}

function extractManagedBranchFromPr(
  repo: string,
  pr: Record<string, unknown>,
): { branchName: string; issueNumber: number } | null {
  const head = asObj(pr.head);
  const headRepo = asObj(head?.repo);
  const headRepoName = typeof headRepo?.full_name === 'string' ? headRepo.full_name : null;
  if (headRepoName !== repo) return null;
  const ref = typeof head?.ref === 'string' ? head.ref : null;
  const issueNumber = parseIssueNumberFromManagedBranch(ref);
  if (!ref || issueNumber === null) return null;
  return { branchName: ref, issueNumber };
}

export async function classifyBulgasariEvent(params: {
  event: string;
  deliveryId: string;
  payload: unknown;
  trusted: TrustedLookupFn;
  projectOwnerResolver?: (repo: string) => string;
  botLogin?: string;
}): Promise<ClassifiedBulgasariEvent> {
  const botLogin = params.botLogin ?? BULGASARI_BOT_LOGIN;
  const payload = asObj(params.payload);
  if (!payload) {
    return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
  }

  const repoObj = asObj(payload.repository);
  const repo = typeof repoObj?.full_name === 'string' ? repoObj.full_name : null;
  const defaultBranch =
    typeof repoObj?.default_branch === 'string' && repoObj.default_branch.length > 0
      ? repoObj.default_branch
      : null;
  const sender = asObj(payload.sender);
  const login = typeof sender?.login === 'string' ? sender.login : null;

  if (!repo || !repo.includes('/') || !defaultBranch || !login) {
    return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
  }

  const isSelf = login.toLowerCase() === botLogin.toLowerCase();
  const action = typeof payload.action === 'string' ? payload.action : '';

  const checkAllowedActor = async (actorLogin: string, allowKnownBots = false): Promise<boolean> => {
    if (allowKnownBots && KNOWN_TRIGGER_BOTS.has(actorLogin.toLowerCase())) {
      return true;
    }
    return params.trusted(repo, actorLogin);
  };

  if (params.event === 'pull_request') {
    const pr = asObj(payload.pull_request);
    const prUser = asObj(pr?.user);
    const prAuthorLogin = typeof prUser?.login === 'string' ? prUser.login : null;
    const prNumber = pr?.number;
    if (!pr || !prAuthorLogin || !isPositiveInt(prNumber)) {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    if (!(await checkAllowedActor(prAuthorLogin, true))) {
      return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
    }
    if (
      ![
        'opened',
        'reopened',
        'ready_for_review',
        'synchronize',
        'closed',
        'converted_to_draft',
        'edited',
      ].includes(action)
    ) {
      return { kind: 'ignored', reason: 'action_ignored', httpStatus: 202 };
    }
    if (['opened', 'reopened', 'ready_for_review'].includes(action) && Boolean(pr.draft)) {
      return { kind: 'ignored', reason: 'draft_ignored', httpStatus: 202 };
    }
    const managed = extractManagedBranchFromPr(repo, pr);
    if (!managed) {
      return { kind: 'ignored', reason: 'pull_request_not_managed', httpStatus: 202 };
    }
    const head = asObj(pr.head);
    const headSha = typeof head?.sha === 'string' && SHA_RE.test(head.sha) ? head.sha : undefined;
    return {
      kind: 'pr_signal',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      prNumber,
      managedIssue: managed.issueNumber,
      branchName: managed.branchName,
      headSha,
      prClosed: action === 'closed',
      passiveOnly: action === 'closed' || action === 'converted_to_draft',
    };
  }

  if (params.event === 'pull_request_review') {
    const pr = asObj(payload.pull_request);
    const review = asObj(payload.review);
    const prNumber = pr?.number;
    if (!pr || !review || !isPositiveInt(prNumber)) {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    if (!['submitted', 'edited', 'dismissed'].includes(action)) {
      return { kind: 'ignored', reason: 'action_ignored', httpStatus: 202 };
    }
    const managed = extractManagedBranchFromPr(repo, pr);
    if (!managed) {
      return { kind: 'ignored', reason: 'pull_request_not_managed', httpStatus: 202 };
    }
    const head = asObj(pr.head);
    const headSha = typeof head?.sha === 'string' && SHA_RE.test(head.sha) ? head.sha : undefined;

    if (action === 'submitted' || action === 'edited') {
      const reviewId = review.id;
      const rbody = typeof review.body === 'string' ? review.body : '';
      if (
        rbody.trim() &&
        isPositiveInt(reviewId) &&
        !isAgentMarkerText(rbody) &&
        !isBotSenderLogin(login, sender?.type) &&
        !isSelf &&
        mentionsBot(rbody, botLogin)
      ) {
        const isTrusted = await checkAllowedActor(login);
        if (!isTrusted) {
          return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
        }
        return {
          kind: 'pr_signal',
          deliveryId: params.deliveryId,
          repo,
          defaultBranch,
          prNumber,
          managedIssue: managed.issueNumber,
          branchName: managed.branchName,
          headSha,
          manual: buildManualPrSignal({
            id: reviewId,
            author: login,
            actorTrusted: isTrusted,
            body: rbody,
            kind: 'pull_request_review',
            reviewState: typeof review.state === 'string' ? review.state : null,
          }),
        };
      }
    }

    const isReviewerBot = login.toLowerCase() === HAECHI_BOT_LOGIN;
    if (!isReviewerBot && !(await checkAllowedActor(login))) {
      return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
    }

    return {
      kind: 'pr_signal',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      prNumber,
      managedIssue: managed.issueNumber,
      branchName: managed.branchName,
      headSha,
      passiveOnly: true,
    };
  }

  if (params.event === 'pull_request_review_comment') {
    const pr = asObj(payload.pull_request);
    const comment = asObj(payload.comment);
    const prNumber = pr?.number;
    if (!pr || !isPositiveInt(prNumber)) {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    const managed = extractManagedBranchFromPr(repo, pr);
    if (!managed) {
      return { kind: 'ignored', reason: 'pull_request_not_managed', httpStatus: 202 };
    }
    const head = asObj(pr.head);
    const headSha = typeof head?.sha === 'string' && SHA_RE.test(head.sha) ? head.sha : undefined;

    if ((action === 'created' || action === 'edited') && comment) {
      const commentId = comment.id;
      const body = comment.body;
      if (
        typeof body === 'string' &&
        isPositiveInt(commentId) &&
        !isAgentMarkerText(body) &&
        !isBotSenderLogin(login, sender?.type) &&
        !isSelf
      ) {
        const repairMention = mentionsBot(body, botLogin);
        if (repairMention) {
          const isTrusted = await params.trusted(repo, login);
          if (!isTrusted) {
            return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
          }
          return {
            kind: 'pr_signal',
            deliveryId: params.deliveryId,
            repo,
            defaultBranch,
            prNumber,
            managedIssue: managed.issueNumber,
            branchName: managed.branchName,
            headSha,
            reactionKind: action === 'created' ? 'pull_request_review_comment' : undefined,
            reactionCommentId: action === 'created' ? commentId : undefined,
            manual: buildManualPrSignal({
              id: commentId,
              author: login,
              actorTrusted: true,
              body,
              kind: 'pull_request_review_comment',
              path: typeof comment.path === 'string' ? comment.path : null,
              line: isPositiveInt(comment.line)
                ? comment.line
                : isPositiveInt(comment.original_line)
                  ? comment.original_line
                  : null,
            }),
          };
        }
      }
    }

    const isReviewerBot = login.toLowerCase() === HAECHI_BOT_LOGIN;
    if (!isReviewerBot && !(await checkAllowedActor(login))) {
      return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
    }

    return {
      kind: 'pr_signal',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      prNumber,
      managedIssue: managed.issueNumber,
      branchName: managed.branchName,
      headSha,
      passiveOnly: true,
    };
  }

  if (params.event === 'push') {
    if (payload.ref !== `refs/heads/${defaultBranch}`) {
      return { kind: 'ignored', reason: 'push_ignored', httpStatus: 202 };
    }
    return {
      kind: 'pr_signal',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      passiveOnly: true,
      allPrs: true,
    };
  }

  if (params.event === 'status') {
    const sha = payload.sha;
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    const statusState = typeof payload.state === 'string' ? payload.state.toLowerCase() : '';
    if (statusState === 'pending') {
      return { kind: 'ignored', reason: 'status_pending_ignored', httpStatus: 202 };
    }
    return {
      kind: 'pr_signal',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      passiveOnly: true,
      headSha: sha,
    };
  }

  if (params.event === 'check_run' || params.event === 'check_suite') {
    const check = asObj(payload[params.event]);
    if (!check) {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    const checkStatus = typeof check.status === 'string' ? check.status.toLowerCase() : '';
    if (
      action === 'created' ||
      action === 'in_progress' ||
      action === 'queued' ||
      (checkStatus !== '' && checkStatus !== 'completed' && action !== 'rerequested' && action !== 'requested_action')
    ) {
      return { kind: 'ignored', reason: 'check_not_completed', httpStatus: 202 };
    }
    const rawPrs = Array.isArray(check.pull_requests) ? check.pull_requests : [];
    const prNumbers = rawPrs
      .map((item) => asObj(item)?.number)
      .filter((n): n is number => isPositiveInt(n));
    const headSha = typeof check.head_sha === 'string' && SHA_RE.test(check.head_sha) ? check.head_sha : undefined;
    return {
      kind: 'pr_signal',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      passiveOnly: true,
      prNumbersFromCheck: prNumbers,
      headSha,
    };
  }

  const issue = asObj(payload.issue);
  const number = issue?.number;
  const title = issue?.title;

  // Issue closure cleanup must fire even when a bot (e.g. automation/stale bot) closes the issue.
  if (params.event === 'issues' && action === 'closed') {
    if (!issue || !isPositiveInt(number) || typeof title !== 'string') {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    if ('pull_request' in issue && issue.pull_request != null) {
      return { kind: 'ignored', reason: 'pull_request', httpStatus: 202 };
    }
    return {
      kind: 'issue_closed',
      deliveryId: params.deliveryId,
      repo,
      issueNumber: number,
    };
  }

  // Remaining events require human user sender (never bots).
  if (isBotSenderLogin(login, sender?.type) || isSelf) {
    return { kind: 'ignored', reason: 'bot_sender', httpStatus: 202 };
  }

  if (!issue || !isPositiveInt(number) || typeof title !== 'string') {
    return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
  }
  const onPr = 'pull_request' in issue && issue.pull_request != null;
  const issueUser = asObj(issue.user);
  const issueAuthorLogin = typeof issueUser?.login === 'string' ? issueUser.login : null;
  const openDiscussion = extractLabels(issue).has(OPEN_DISCUSSION_LABEL);

  if (params.event === 'issues') {
    if (onPr) {
      return { kind: 'ignored', reason: 'pull_request', httpStatus: 202 };
    }
    if (action !== 'opened' && action !== 'edited') {
      return { kind: 'ignored', reason: 'action_ignored', httpStatus: 202 };
    }
    const body = issue.body;
    if (body !== null && body !== undefined && typeof body !== 'string') {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    if (action === 'opened') {
      if (!issueAuthorLogin || issueAuthorLogin.toLowerCase() !== login.toLowerCase()) {
        return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
      }
      const repoOwner = repo.split('/', 1)[0]!;
      if (login.toLowerCase() === repoOwner.toLowerCase()) {
        return { kind: 'ignored', reason: 'owner_issue_ignored', httpStatus: 202 };
      }
      const isTrusted = await params.trusted(repo, login);
      if (!isTrusted) {
        return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
      }
      return {
        kind: 'issue_opened',
        deliveryId: params.deliveryId,
        repo,
        defaultBranch,
        issueNumber: number,
        title,
        body: body ?? '',
        actor: login,
        trusted: true,
      };
    }

    const changes = asObj(payload.changes);
    if (!changes || (!('body' in changes) && !('title' in changes))) {
      return { kind: 'ignored', reason: 'edit_ignored', httpStatus: 202 };
    }
    const isTrusted = await params.trusted(repo, login);
    if (!isTrusted) {
      return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
    }
    return {
      kind: 'issue_edited',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      issueNumber: number,
      title,
      body: body ?? '',
      actor: login,
      trusted: true,
    };
  }

  if (params.event === 'issue_comment') {
    if (action !== 'created') {
      return { kind: 'ignored', reason: 'action_ignored', httpStatus: 202 };
    }
    const comment = asObj(payload.comment);
    const commentId = comment?.id;
    const cuser = asObj(comment?.user);
    const cuserLogin = typeof cuser?.login === 'string' ? cuser.login : null;
    const body = comment?.body;
    if (!comment || !isPositiveInt(commentId) || !cuser || typeof body !== 'string') {
      return { kind: 'ignored', reason: 'malformed', httpStatus: 400 };
    }
    if (
      cuser.type !== 'User' ||
      !cuserLogin ||
      cuserLogin.toLowerCase() !== login.toLowerCase()
    ) {
      return { kind: 'ignored', reason: 'bot_sender', httpStatus: 202 };
    }
    if (isAgentMarkerText(body)) {
      return { kind: 'ignored', reason: 'bot_sender', httpStatus: 202 };
    }

    if (onPr) {
      if (!mentionsBot(body, botLogin)) {
        return { kind: 'ignored', reason: 'pull_request_comment_ignored', httpStatus: 202 };
      }
      const isTrusted = await params.trusted(repo, login);
      if (!isTrusted) {
        return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
      }
      return {
        kind: 'pr_signal',
        deliveryId: params.deliveryId,
        repo,
        defaultBranch,
        prNumber: number,
        reactionKind: 'issue_comment',
        reactionCommentId: commentId,
        manual: buildManualPrSignal({
          id: commentId,
          author: login,
          actorTrusted: isTrusted,
          body,
          kind: 'issue_comment',
        }),
      };
    }

    // Regular issue comment (open or closed).
    const projectOwner =
      params.projectOwnerResolver?.(repo) ?? repo.split('/', 1)[0]!;
    if (issue.state === 'closed') {
      if (
        login.toLowerCase() !== projectOwner.toLowerCase() &&
        !(await params.trusted(repo, login))
      ) {
        return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
      }
    }
    if (!openDiscussion && !mentionsBot(body, botLogin)) {
      return { kind: 'ignored', reason: 'issue_comment_ignored', httpStatus: 202 };
    }
    const isTrusted = await params.trusted(repo, login);
    if (!isTrusted) {
      return { kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 };
    }
    return {
      kind: 'issue_comment',
      deliveryId: params.deliveryId,
      repo,
      defaultBranch,
      issueNumber: number,
      commentId,
      title,
      issueBody: typeof issue.body === 'string' ? issue.body : '',
      body,
      actor: login,
      trusted: true,
    };
  }

  return { kind: 'ignored', reason: 'event_ignored', httpStatus: 202 };
}

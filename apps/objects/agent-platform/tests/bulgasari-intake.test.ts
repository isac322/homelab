import { describe, expect, it } from 'vitest';
import { TrustUnavailableError, classifyBulgasariEvent } from '../src/bulgasari/intake.js';

describe('Bulgasaribot Intake Classifier', () => {
  const trustMap = new Map<string, boolean>([
    ['isac322/cc-lb:collaborator', true],
    ['isac322/cc-lb:isac322', true],
    ['isac322/cc-lb:outsider', false],
  ]);

  const trusted = async (repo: string, login: string): Promise<boolean> => {
    return trustMap.get(`${repo}:${login}`) ?? false;
  };

  it('ignores owner-opened issues until mentioned, while auto-triaging collaborator issues', async () => {
    const baseIssue = {
      action: 'opened',
      repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
      issue: { number: 12, title: 'Bug', body: 'Details', user: { login: 'isac322' }, labels: [] },
      sender: { login: 'isac322', type: 'User' },
    };

    expect(
      await classifyBulgasariEvent({
        event: 'issues',
        deliveryId: 'd1',
        payload: baseIssue,
        trusted,
      }),
    ).toEqual({ kind: 'ignored', reason: 'owner_issue_ignored', httpStatus: 202 });

    const collabIssue = {
      ...baseIssue,
      issue: { ...baseIssue.issue, user: { login: 'collaborator' } },
      sender: { login: 'collaborator', type: 'User' },
    };
    const res = await classifyBulgasariEvent({
      event: 'issues',
      deliveryId: 'd2',
      payload: collabIssue,
      trusted,
    });
    expect(res.kind).toBe('issue_opened');

    // issues.reopened is ignored
    expect(
      await classifyBulgasariEvent({
        event: 'issues',
        deliveryId: 'd3',
        payload: { ...collabIssue, action: 'reopened' },
        trusted,
      }),
    ).toEqual({ kind: 'ignored', reason: 'action_ignored', httpStatus: 202 });
  });

  it('handles @bulgasaribot mentions, agent:open-discussion, closed issues, and TrustUnavailableError', async () => {
    const commentBase = {
      action: 'created',
      repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
      sender: { login: 'collaborator', type: 'User' },
      issue: {
        number: 55,
        title: 'Closed bug',
        body: 'original body',
        state: 'open',
        labels: [],
        user: { login: 'isac322' },
      },
      comment: {
        id: 500,
        body: 'Just a note without mention',
        user: { login: 'collaborator', type: 'User' },
      },
    };

    expect(
      await classifyBulgasariEvent({ event: 'issue_comment', deliveryId: 'c1', payload: commentBase, trusted }),
    ).toEqual({ kind: 'ignored', reason: 'issue_comment_ignored', httpStatus: 202 });

    const openDisc = {
      ...commentBase,
      issue: { ...commentBase.issue, labels: [{ name: 'agent:open-discussion' }] },
    };
    const accepted = await classifyBulgasariEvent({
      event: 'issue_comment',
      deliveryId: 'c2',
      payload: openDisc,
      trusted,
    });
    expect(accepted).toMatchObject({
      kind: 'issue_comment',
      issueNumber: 55,
      issueBody: 'original body',
      body: 'Just a note without mention',
    });

    // Outsider cannot trigger closed or mentioned issues
    expect(
      await classifyBulgasariEvent({
        event: 'issue_comment',
        deliveryId: 'c3',
        payload: {
          ...commentBase,
          sender: { login: 'outsider', type: 'User' },
          comment: { id: 501, body: '@bulgasaribot triage', user: { login: 'outsider', type: 'User' } },
        },
        trusted,
      }),
    ).toEqual({ kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 });

    await expect(
      classifyBulgasariEvent({
        event: 'issue_comment',
        deliveryId: 'c4',
        payload: {
          ...commentBase,
          comment: { id: 502, body: '@bulgasaribot triage', user: { login: 'collaborator', type: 'User' } },
        },
        trusted: async () => {
          throw new TrustUnavailableError('GitHub API 502');
        },
      }),
    ).rejects.toThrow(TrustUnavailableError);
  });

  it('routes managed bulgasaribot/issue-* PR events and forbids merge toggle on edited reviews', async () => {
    const prReviewEdited = {
      action: 'edited',
      repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
      sender: { login: 'isac322', type: 'User' },
      pull_request: {
        number: 77,
        head: { ref: 'bulgasaribot/issue-12', sha: 'a'.repeat(40), repo: { full_name: 'isac322/cc-lb' } },
        user: { login: 'bulgasaribot[bot]' },
      },
      review: { id: 80, body: '@bulgasaribot merge it', state: 'COMMENTED' },
    };
    const editedRes = await classifyBulgasariEvent({
      event: 'pull_request_review',
      deliveryId: 'pr-ed',
      payload: prReviewEdited,
      trusted,
    });
    expect(editedRes).toMatchObject({
      kind: 'pr_signal',
      prNumber: 77,
      managedIssue: 12,
      branchName: 'bulgasaribot/issue-12',
    });
    if (editedRes.kind === 'pr_signal') {
      expect(editedRes.manual?.author).toBe('isac322');
      expect(editedRes.manual?.actorTrusted).toBe(true);
    }

    const pushDefault = {
      ref: 'refs/heads/master',
      repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
      sender: { login: 'isac322', type: 'User' },
    };
    expect(
      await classifyBulgasariEvent({ event: 'push', deliveryId: 'p1', payload: pushDefault, trusted }),
    ).toMatchObject({ kind: 'pr_signal', allPrs: true, passiveOnly: true });

    expect(
      await classifyBulgasariEvent({
        event: 'status',
        deliveryId: 'st-pend',
        payload: {
          sha: 'a'.repeat(40),
          state: 'pending',
          repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
          sender: { login: 'github-actions[bot]', type: 'Bot' },
        },
        trusted,
      }),
    ).toEqual({ kind: 'ignored', reason: 'status_pending_ignored', httpStatus: 202 });

    expect(
      await classifyBulgasariEvent({
        event: 'check_run',
        deliveryId: 'chk-cr',
        payload: {
          action: 'created',
          check_run: { head_sha: 'a'.repeat(40), status: 'queued', pull_requests: [] },
          repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
          sender: { login: 'github-actions[bot]', type: 'Bot' },
        },
        trusted,
      }),
    ).toEqual({ kind: 'ignored', reason: 'check_not_completed', httpStatus: 202 });

    const untrustedAuthorReviewComment = {
      action: 'created',
      repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
      sender: { login: 'outsider', type: 'User' },
      pull_request: {
        number: 78,
        head: { ref: 'bulgasaribot/issue-15', sha: 'b'.repeat(40), repo: { full_name: 'isac322/cc-lb' } },
        user: { login: 'outsider' },
      },
      comment: { id: 90, body: '@bulgasaribot fix this', path: 'src/lib.rs', line: 12 },
    };
    const untrustedRes = await classifyBulgasariEvent({
      event: 'pull_request_review_comment',
      deliveryId: 'pr-rc-outsider',
      payload: untrustedAuthorReviewComment,
      trusted,
    });
    expect(untrustedRes).toEqual({
      kind: 'ignored',
      reason: 'actor_not_allowed',
      httpStatus: 202,
    });
  });

  it('routes issues.closed even when closed by a bot account', async () => {
    const botClosed = {
      action: 'closed',
      repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
      sender: { login: 'github-actions[bot]', type: 'Bot' },
      issue: { number: 305, title: 'Stale issue', body: 'desc', user: { login: 'isac322' }, labels: [] },
    };
    expect(
      await classifyBulgasariEvent({
        event: 'issues',
        deliveryId: 'd-bot-close',
        payload: botClosed,
        trusted,
      }),
    ).toEqual({
      kind: 'issue_closed',
      deliveryId: 'd-bot-close',
      repo: 'isac322/cc-lb',
      issueNumber: 305,
    });
  });

  it('blocks untrusted non-mention pull_request_review and pull_request_review_comment events while allowing haechibot[bot] and maintainers', async () => {
    const basePr = {
      number: 88,
      head: { ref: 'bulgasaribot/issue-22', sha: 'c'.repeat(40), repo: { full_name: 'isac322/cc-lb' } },
      user: { login: 'bulgasaribot[bot]' },
    };

    const untrustedReview = await classifyBulgasariEvent({
      event: 'pull_request_review',
      deliveryId: 'rev-outsider',
      payload: {
        action: 'submitted',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'outsider', type: 'User' },
        pull_request: basePr,
        review: { id: 101, body: 'please fix this', state: 'changes_requested' },
      },
      trusted,
    });
    expect(untrustedReview).toEqual({ kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 });

    const untrustedInline = await classifyBulgasariEvent({
      event: 'pull_request_review_comment',
      deliveryId: 'rc-outsider',
      payload: {
        action: 'created',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'outsider', type: 'User' },
        pull_request: basePr,
        comment: { id: 102, body: 'untrusted inline comment without mention' },
      },
      trusted,
    });
    expect(untrustedInline).toEqual({ kind: 'ignored', reason: 'actor_not_allowed', httpStatus: 202 });

    const haechiReview = await classifyBulgasariEvent({
      event: 'pull_request_review',
      deliveryId: 'rev-haechi',
      payload: {
        action: 'submitted',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'haechibot[bot]', type: 'Bot' },
        pull_request: basePr,
        review: { id: 103, body: 'Blocking findings', state: 'changes_requested' },
      },
      trusted,
    });
    expect(haechiReview).toMatchObject({ kind: 'pr_signal', prNumber: 88 });

    const maintainerInline = await classifyBulgasariEvent({
      event: 'pull_request_review_comment',
      deliveryId: 'rc-collab',
      payload: {
        action: 'created',
        repository: { full_name: 'isac322/cc-lb', default_branch: 'master' },
        sender: { login: 'collaborator', type: 'User' },
        pull_request: basePr,
        comment: { id: 104, body: 'nit here' },
      },
      trusted,
    });
    expect(maintainerInline).toMatchObject({ kind: 'pr_signal', prNumber: 88 });
  });
});

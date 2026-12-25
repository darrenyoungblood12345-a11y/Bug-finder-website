import type { ModelChatResponse } from './ports.ts';

/**
 * Errors that cross module boundaries. The web layer maps them to responses:
 *   NotFoundError            -> 404 (also used when the record exists but belongs to someone else)
 *   ValidationError          -> 400
 *   AuthRequiredError        -> redirect to sign-in / 401 on the API
 *   GitHubAuthRequiredError  -> ask the user to sign in with GitHub again
 *   AccessRevokedError       -> 409 with a "reconnect the repository" next action
 *   NotInvitedError          -> 403 "this account is not on the invite list"
 *   AccountNotConfirmedError -> 403 "this account cannot be matched to the one on record"
 *   RepoNotApprovedError     -> 403 "this repository is not on the operator's approved list"
 *   ReviewLimitError         -> 429, the user has as many reviews waiting or running as one user may have
 *   LabUnavailableError      -> 503 "lab offline", nothing is recorded as run
 *   LabRejectedError         -> 502, the lab refused the job (contract problem)
 *   InferenceUnavailableError-> chat reports the outage; never a silent fallback
 */
export class AppError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
    this.name = new.target.name;
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not found') {
    super('not_found', message);
  }
}
export class ValidationError extends AppError {
  constructor(message: string) {
    super('invalid_request', message);
  }
}
export class AuthRequiredError extends AppError {
  constructor(message = 'Sign in required') {
    super('auth_required', message);
  }
}
export class GitHubAuthRequiredError extends AppError {
  constructor(message = 'GitHub sign-in has expired or was revoked') {
    super('github_auth_required', message);
  }
}
export class AccessRevokedError extends AppError {
  constructor(message = 'Access to this repository was revoked') {
    super('access_revoked', message);
  }
}
export class NotInvitedError extends AppError {
  constructor(message = 'This GitHub account is not on the invite list for this site.') {
    super('not_invited', message);
  }
}
/** The record was corrected while this process still works with the wrong instance, whose account numbers would be matched to people of the right one. */
export const INSTANCE_CORRECTED_MESSAGE = 'This site is being moved to the right GitHub address and has to be restarted first. Please try again later.';

/**
 * An account of this GitHub id is on record from before the site recorded which GitHub instance its
 * accounts are from, under another login. It can be this person, renamed, or someone else's account
 * on another instance, so nobody gets in on it until the operator has said that it is this instance.
 */
export class AccountNotConfirmedError extends AppError {
  constructor(
    message = 'This site has an account with your GitHub account number on record, under another login and from before it recorded which GitHub instance its accounts are from. It cannot tell whether that account is yours. The operator can confirm it with src/github/confirm-instance.ts (see the README).',
  ) {
    super('account_not_confirmed', message);
  }
}
export class RepoNotApprovedError extends AppError {
  constructor(message = 'This repository is not on the approved list') {
    super('repo_not_approved', message);
  }
}
export class ReviewLimitError extends AppError {
  constructor(limit: number) {
    super(
      'review_limit',
      `You can have ${limit === 1 ? 'one review' : `${limit} reviews`} waiting or running at a time, over all of your projects, and that is what you have now. The review was not started and nothing was recorded. Wait until one is finished, or cancel one.`,
    );
  }
}
export class LabUnavailableError extends AppError {
  constructor(message = 'The lab is offline', options?: { cause?: unknown }) {
    super('lab_unavailable', message, options);
  }
}
export class LabRejectedError extends AppError {
  readonly labCode: string;
  constructor(labCode: string, message: string) {
    super('lab_rejected', message);
    this.labCode = labCode;
  }
}
export class InferenceUnavailableError extends AppError {
  constructor(message = 'Local inference is unavailable', options?: { cause?: unknown }) {
    super('inference_unavailable', message, options);
  }
}
/**
 * There is no answer to show, but what was asked did its work and said what that used: a run of an
 * agent that failed, or that ended with nothing or with half an answer. Only the counts come
 * along, for the user's stats; what came back in place of an answer does not. Handled like any
 * other InferenceUnavailableError.
 */
export class UnusableReplyError extends InferenceUnavailableError {
  readonly usage: NonNullable<ModelChatResponse['usage']>;
  constructor(message: string, usage: NonNullable<ModelChatResponse['usage']>) {
    super(message);
    this.usage = usage;
  }
}
/**
 * The agent is working and has no room for another question: it answers one at a time and lets
 * one more wait. Nothing is down, so the person is told to wait, not that there is an outage.
 * Still an InferenceUnavailableError, so every caller that handles an outage handles this too.
 */
export class AgentBusyError extends InferenceUnavailableError {
  constructor(message = 'The agent is busy with an earlier question') {
    super(message);
  }
}
/**
 * GitHub answered, but lists more installations or repositories than are walked, and this one was
 * not reached. Keeps the `github_unavailable` code, so it is never recorded as a revocation, but it
 * is not an outage: trying again gives the same answer, so its message says what to do instead.
 */
export class GitHubAccessInconclusiveError extends AppError {
  constructor(
    message = 'GitHub lists more installations or repositories than this site checks, so access to this repository could not be confirmed. Trying again will not help: remove the GitHub App from installations or repositories this site does not need.',
  ) {
    super('github_unavailable', message);
  }
}

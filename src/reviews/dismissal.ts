import { AppError, NotFoundError, ValidationError } from '../core/errors.ts';
import type { Store } from '../core/ports.ts';
import type { DismissalReason, Finding, FindingDismissal, FindingDismissalRecord } from '../core/types.ts';

/**
 * "Not a problem": what the owner of a project says about a finding, with a reason. It is their
 * judgement and never evidence, so it changes no status and closes nothing. The finding is kept
 * apart from the open ones and is not counted with them, reviews go on recording what they see
 * of it, and it can be brought back at any time.
 */
export const DISMISSED_LABEL = 'Not a problem';

export const DISMISSAL_REASONS: ReadonlyArray<{ reason: DismissalReason; label: string; hint: string }> = [
  { reason: 'wrong', label: 'The finding is wrong', hint: 'The check misread the code or the app.' },
  { reason: 'outdated', label: 'It no longer applies', hint: 'What was flagged is gone. If a review of another commit reports it again, the finding comes back by itself.' },
  { reason: 'accepted', label: 'It is true, but fine here', hint: 'For example demo code, or something this app does on purpose.' },
];

export const MAX_DISMISSAL_NOTE = 500;

/** What was typed, as it came. */
export interface DismissalInput {
  reason: unknown;
  note: unknown;
}

/** The finding is not in a state for what was asked: a review or another page changed it meanwhile. */
export class DismissalConflictError extends AppError {
  constructor(message: string) {
    super('finding_changed', message);
  }
}

export function reasonLabel(reason: DismissalReason): string {
  return DISMISSAL_REASONS.find((r) => r.reason === reason)?.label ?? reason;
}

const isReason = (value: unknown): value is DismissalReason => DISMISSAL_REASONS.some((r) => r.reason === value);

export function isUnresolved(finding: Pick<Finding, 'status'>): boolean {
  return finding.status === 'open' || finding.status === 'verification_required';
}

/** The mark of a finding that would be open or ask for verification without it. A resolved finding is resolved, marked or not. */
export function setAside(finding: Pick<Finding, 'status' | 'dismissal'>): FindingDismissal | null {
  return isUnresolved(finding) ? (finding.dismissal ?? null) : null;
}

/** Why and since when, in one line. `note` is what the owner wrote, as the caller shows such text. */
export function dismissalWords(dismissal: FindingDismissal, time: (iso: string) => string, note: (text: string) => string): string {
  return `${reasonLabel(dismissal.reason)}${dismissal.note ? ` ("${note(dismissal.note)}")` : ''}, marked ${time(dismissal.createdAt)}`;
}

export function dismissalEndWords(record: FindingDismissalRecord): string {
  return record.endedBy === 'seen_again'
    ? 'A review of another commit reported it again, so the mark "It no longer applies" ended by itself.'
    : 'You took the mark back.';
}

/** Marks an unresolved finding of the user as not a problem. Sending the same thing twice does it once. */
export function dismissFinding(store: Store, userId: string, findingId: string, input: DismissalInput): void {
  const { reason } = input;
  if (!isReason(reason)) throw new ValidationError('Choose why this is not a problem.');
  if (input.note !== undefined && typeof input.note !== 'string') throw new ValidationError('The note must be text.');
  // A browser sends each line break as two characters, but counts it as one against the limit.
  const note = (input.note ?? '').replace(/\r\n/g, '\n').trim();
  if (note.length > MAX_DISMISSAL_NOTE) throw new ValidationError(`The note is too long: at most ${MAX_DISMISSAL_NOTE} characters.`);
  store.transaction(() => {
    const finding = store.getFinding(userId, findingId)?.finding;
    if (!finding) throw new NotFoundError();
    const standing = finding.dismissal;
    if (standing) {
      if (standing.reason === reason && standing.note === note) return;
      throw new DismissalConflictError('This finding is marked as not a problem already. Bring it back first to give another reason.');
    }
    if (!isUnresolved(finding)) throw new DismissalConflictError('A review has resolved this finding, so there is nothing to mark.');
    store.dismissFinding(findingId, { reason, note });
  });
}

/** Takes the mark off a finding of the user. Nothing happens when it has none. */
export function restoreFinding(store: Store, userId: string, findingId: string): void {
  store.transaction(() => {
    if (!store.getFinding(userId, findingId)) throw new NotFoundError();
    store.restoreFinding(findingId);
  });
}

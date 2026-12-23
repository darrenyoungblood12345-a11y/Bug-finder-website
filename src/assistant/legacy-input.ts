import { CHECK_INPUT_NOT_LOGGED } from '../checks/catalog.ts';

/** Historical passes from these versions can miss captured output; retain them as history, not evidence. */
export function isLegacyInputPass(check: { checkId: string; checkVersion: string; outcome: string }): boolean {
  return check.checkId === CHECK_INPUT_NOT_LOGGED.id && (check.checkVersion === '1' || check.checkVersion === '2') && check.outcome === 'pass';
}

export function hasLegacyInputSatisfaction(check: { checkId: string; checkVersion: string; observations: readonly { status: string }[] }): boolean {
  return check.checkId === CHECK_INPUT_NOT_LOGGED.id && (check.checkVersion === '1' || check.checkVersion === '2') && check.observations.some((o) => o.status === 'satisfied');
}

export const LEGACY_INPUT_WARNING = 'This historical pass is unreliable evidence: this version could miss input in output, so it does not establish that the check succeeded.';
export const LEGACY_INPUT_SATISFIED_WARNING = 'Historical satisfied observations are unreliable: this version could miss input in output, so they do not establish that those items succeeded. Violations remain valid observations.';

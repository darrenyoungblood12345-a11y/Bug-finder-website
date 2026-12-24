import { isLegacyInputResult, isUnreliableLegacyInputPass } from '../checks/catalog.ts';
import { whyVersionUnproven } from '../checks/input-evidence.ts';

/** Historical passes from these versions can miss captured output, or count what the app had rejected; retain them as history, not evidence. */
export function isLegacyInputPass(check: { checkId: string; checkVersion: string; outcome: string }): boolean {
  return isUnreliableLegacyInputPass(check);
}

export function hasLegacyInputSatisfaction(check: { checkId: string; checkVersion: string; observations: readonly { key: string; status: string }[] }): boolean {
  return isLegacyInputResult(check) && check.observations.some((o) => o.status === 'satisfied' && whyVersionUnproven(check.checkVersion, o.key) !== null);
}

function weakness(checkVersion: string): string {
  return checkVersion === '3' ? 'this version could count a test entry that the app had rejected' : 'this version could miss input in output';
}

export function legacyInputWarning(checkVersion: string): string {
  return `This historical pass is unreliable evidence: ${weakness(checkVersion)}, so it does not establish that the check succeeded.`;
}

/** Of version 3 only the form fields are meant: its sign-in was confirmed, so what it says of the password stands. */
export function legacyInputSatisfiedWarning(checkVersion: string): string {
  return `Historical satisfied observations${checkVersion === '3' ? ' of form fields' : ''} are unreliable: ${weakness(checkVersion)}, so they do not establish that those items succeeded. Violations remain valid observations.`;
}

/** The warnings of `checks`, each once. */
export function legacyInputWarnings(checks: ReadonlyArray<Parameters<typeof isLegacyInputPass>[0] & Parameters<typeof hasLegacyInputSatisfaction>[0]>): string[] {
  const warnings = checks.flatMap((c) => [
    ...(isLegacyInputPass(c) ? [legacyInputWarning(c.checkVersion)] : []),
    ...(hasLegacyInputSatisfaction(c) ? [legacyInputSatisfiedWarning(c.checkVersion)] : []),
  ]);
  return [...new Set(warnings)];
}

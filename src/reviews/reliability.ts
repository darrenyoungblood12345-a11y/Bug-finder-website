import { isLegacyInputResult, isUnreliableLegacyInputPass } from '../checks/catalog.ts';
import { whyVersionUnproven } from '../checks/input-evidence.ts';
import type { ObservationWithEvidence } from '../core/types.ts';
import { CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import { isUnconfirmedSession } from './ledger.ts';
import type { OwnObservation } from './ledger.ts';

type ResultIdentity = { checkId: string; checkVersion: string; outcome: string; observations?: readonly OwnObservation[] };

export const UNCONFIRMED_SESSION_WARNING = 'The sign-in was not confirmed for this session-cookie result. Satisfied observations and passes without confirmation are not reliable evidence of a fix; observed violations remain valid.';

function legacyInputWarning(checkVersion: string): string {
  return checkVersion === '3'
    ? 'Version 3 of the input check could count an entry that the app had rejected; passes and satisfied observations of form fields are not reliable negative evidence. What it says of the sign-in password does not depend on that. Observed violations remain valid.'
    : 'Historical input check versions could proceed after an unprocessed sign-in redirect; passes and satisfied observations are not reliable negative evidence. Observed violations remain valid.';
}

/** This warning concerns negative evidence only; observed violations remain valid. */
export function resultReliability(result: ResultIdentity) {
  const legacy = isLegacyInputResult(result);
  const session = result.checkId === CHECK_SESSION_COOKIE_HTTPONLY.id && result.checkVersion === '1' &&
    (result.observations?.some((o) => isUnconfirmedSession(result, o)) ||
      (result.outcome === 'pass' && !result.observations?.some((o) => o.status === 'satisfied')));
  return {
    reliability: isUnreliableLegacyInputPass(result) ? 'unreliable_legacy_pass' as const
      : legacy ? 'unreliable_legacy_negative_evidence' as const : session ? 'unconfirmed_session_negative_evidence' as const : 'normal' as const,
    reliabilityWarning: legacy
      ? legacyInputWarning(result.checkVersion)
      : session ? UNCONFIRMED_SESSION_WARNING : null,
  };
}

export function observationReliability(result: ResultIdentity, observation: ObservationWithEvidence) {
  return { ...observation, reliable: !(isLegacyInputResult(result) && observation.status === 'satisfied' && whyVersionUnproven(result.checkVersion, observation.key) !== null) && !isUnconfirmedSession(result, observation) };
}

import { CHECK_INPUT_NOT_LOGGED, isUnreliableLegacyInputPass } from '../checks/catalog.ts';
import type { ObservationWithEvidence } from '../core/types.ts';
import { CHECK_SESSION_COOKIE_HTTPONLY } from '../checks/catalog.ts';
import { isUnconfirmedSession } from './ledger.ts';

type ResultIdentity = { checkId: string; checkVersion: string; outcome: string; observations?: ObservationWithEvidence[] };

export const UNCONFIRMED_SESSION_WARNING = 'The sign-in was not confirmed for this session-cookie result. Satisfied observations and passes without confirmation are not reliable evidence of a fix; observed violations remain valid.';

function isLegacyInput(result: ResultIdentity): boolean {
  return result.checkId === CHECK_INPUT_NOT_LOGGED.id && (result.checkVersion === '1' || result.checkVersion === '2');
}

/** This warning concerns negative evidence only; observed violations remain valid. */
export function resultReliability(result: ResultIdentity) {
  const legacy = isLegacyInput(result);
  const session = result.checkId === CHECK_SESSION_COOKIE_HTTPONLY.id && result.checkVersion === '1' &&
    (result.observations?.some((o) => isUnconfirmedSession(result, o)) ||
      (result.outcome === 'pass' && !result.observations?.some((o) => o.status === 'satisfied')));
  return {
    reliability: isUnreliableLegacyInputPass(result) ? 'unreliable_legacy_pass' as const
      : legacy ? 'unreliable_legacy_negative_evidence' as const : session ? 'unconfirmed_session_negative_evidence' as const : 'normal' as const,
    reliabilityWarning: legacy
      ? 'Historical input check versions could proceed after an unprocessed sign-in redirect; passes and satisfied observations are not reliable negative evidence. Observed violations remain valid.'
      : session ? UNCONFIRMED_SESSION_WARNING : null,
  };
}

export function observationReliability(result: ResultIdentity, observation: ObservationWithEvidence) {
  return { ...observation, reliable: !(isLegacyInput(result) && observation.status === 'satisfied') && !isUnconfirmedSession(result, observation) };
}

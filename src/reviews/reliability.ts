import { CHECK_INPUT_NOT_LOGGED, isUnreliableLegacyInputPass } from '../checks/catalog.ts';
import type { ObservationWithEvidence } from '../core/types.ts';

type ResultIdentity = { checkId: string; checkVersion: string; outcome: string };

function isLegacyInput(result: ResultIdentity): boolean {
  return result.checkId === CHECK_INPUT_NOT_LOGGED.id && (result.checkVersion === '1' || result.checkVersion === '2');
}

/** This warning concerns negative evidence only; observed violations remain valid. */
export function resultReliability(result: ResultIdentity) {
  const legacy = isLegacyInput(result);
  return {
    reliability: isUnreliableLegacyInputPass(result) ? 'unreliable_legacy_pass' as const
      : legacy ? 'unreliable_legacy_negative_evidence' as const : 'normal' as const,
    reliabilityWarning: legacy
      ? 'Historical input check versions could proceed after an unprocessed sign-in redirect; passes and satisfied observations are not reliable negative evidence. Observed violations remain valid.'
      : null,
  };
}

export function observationReliability(result: ResultIdentity, observation: ObservationWithEvidence) {
  return { ...observation, reliable: !(isLegacyInput(result) && observation.status === 'satisfied') };
}

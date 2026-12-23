import type { Run } from '../core/types.ts';

/** How long a run waits, from the first time the lab said that it does not know its job. */
export const LOST_JOB_WAIT_HOURS = 24;

/**
 * What to tell a reader while the lab has nothing new to say about a run, one text per reason. Empty
 * when the lab knew the run the last time it was asked, and when the run is over.
 */
export function labWaitNotes(run: Pick<Run, 'state' | 'labJobId' | 'labUnreachableSince' | 'labJobMissingSince'>, time: (iso: string) => string): string[] {
  if (run.state === 'complete' || run.state === 'failed') return [];
  const notes: string[] = [];
  if (run.labUnreachableSince) {
    notes.push(
      run.labJobId === null
        ? `The lab has not confirmed yet that it has this review (asked since ${time(run.labUnreachableSince)}). The website sends it again until the lab answers.`
        : `The lab has been unreachable since ${time(run.labUnreachableSince)}.`,
    );
  }
  if (run.labJobMissingSince) {
    notes.push(
      `The lab has not known the job of this review since ${time(run.labJobMissingSince)}. That can pass, for example when an older version of the lab is running or its job records are not in place. ` +
        `The website keeps asking for ${LOST_JOB_WAIT_HOURS} hours and shows the results if the job comes back. After that the review ends as incomplete. A new review of this commit can be started at any time.`,
    );
  }
  return notes;
}

import { expect, it } from 'vitest';
import { LabRejectedError } from '../../src/core/errors.ts';
import { C1, C2, COOKIE, scriptedLab, service, token, world } from './helpers.ts';

it('a poller holding an older list does not submit a run that the lab refused in the meantime', async () => {
  const w = world();
  const lab = scriptedLab();
  const s = service(w, lab);
  lab.nextScript = { kind: 'status', state: 'running' };
  await s.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });

  const accept = lab.submit.bind(lab);
  const status = lab.status.bind(lab);
  let refuse!: () => void;
  let submitReached!: () => void;
  let releaseStatus!: () => void;
  const reached = new Promise<void>((resolve) => (submitReached = resolve));
  const held = new Promise<void>((resolve) => (releaseStatus = resolve));
  lab.submit = async () => {
    submitReached();
    await new Promise<void>((resolve) => (refuse = resolve));
    throw new LabRejectedError('unauthorized', 'No.');
  };
  lab.status = async (id) => {
    await held;
    return status(id);
  };

  // The second review is still being submitted when the poller lists the active runs.
  const second = s.startReview(w.alex, w.shop.id, { commitSha: C2, checks: [COOKIE], requestToken: token() }).catch((error: unknown) => error);
  await reached;
  const poll = s.syncActiveRuns();
  refuse();
  expect(await second).toBeInstanceOf(LabRejectedError);

  // The lab works again; the poller reaches its old copy of the refused run.
  lab.submit = accept;
  const before = lab.submits;
  releaseStatus();
  await poll;
  expect(lab.submits - before).toBe(0);
});

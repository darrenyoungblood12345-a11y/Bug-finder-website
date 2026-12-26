import { describe, expect, it } from 'vitest';
import { CHECK_INPUT_NOT_LOGGED } from '../../src/checks/catalog.ts';
import { ValidationError } from '../../src/core/errors.ts';
import type { LabAdapter } from '../../src/core/ports.ts';
import type { CheckRef } from '../../src/lab/contract.ts';
import { ALL_CHECKS, C1, COOKIE, COOKIE_KEY, cookieResult, scriptedLab, service, token, world } from './helpers.ts';

const INPUT_V1: CheckRef = { id: 'input-not-logged', version: '1' };

describe('starting a review with a worker on another release', () => {
  function advertising(checks: CheckRef[]) {
    const w = world();
    const lab = scriptedLab();
    const adapter: LabAdapter = {
      async health() {
        return { online: true, health: { contract_version: '1', ok: true, worker_id: 'w', runner: 'fixture', checks, queued: 0, running: 0, detail: null } };
      },
      submit: (request) => lab.submit(request),
      status: (jobId) => lab.status(jobId),
      cancel: (jobId) => lab.cancel(jobId),
    };
    return { w, lab, reviews: service(w, adapter) };
  }

  it('refuses a check the worker does not offer by name, before a snapshot is prepared', async () => {
    const { w, lab, reviews } = advertising([...ALL_CHECKS, INPUT_V1]);
    const start = reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE, CHECK_INPUT_NOT_LOGGED], requestToken: token() });
    await expect(start).rejects.toBeInstanceOf(ValidationError);
    await expect(start).rejects.toThrow(`The connected lab does not offer "Generated input not in captured output" (version ${CHECK_INPUT_NOT_LOGGED.version}).`);
    expect(w.github.calls.prepareSnapshot).toBe(0);
    expect(lab.submits).toBe(0);
    expect(w.store.listRuns(w.alex.id, w.shop.id, {})).toEqual([]);
  });

  it('runs the checks the older worker does offer', async () => {
    const { w, lab, reviews } = advertising([...ALL_CHECKS, INPUT_V1]);
    lab.nextResults = [cookieResult('fail')];
    const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: C1, checks: [COOKIE], requestToken: token() });
    expect((await reviews.syncRun(w.alex.id, run.id))?.state).toBe('complete');
    expect(w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)?.status).toBe('open');
  });

  it('replays an already started review even if the worker no longer offers its checks', async () => {
    const offered = [...ALL_CHECKS];
    const { w, reviews } = advertising(offered);
    const input = { commitSha: C1, checks: [COOKIE], requestToken: token() };
    const first = await reviews.startReview(w.alex, w.shop.id, input);
    offered.length = 0;
    const again = await reviews.startReview(w.alex, w.shop.id, input);
    expect(again).toMatchObject({ created: false, run: { id: first.run.id } });
  });

  it('labStatus names the checks the worker offers', async () => {
    const { reviews } = advertising([COOKIE]);
    expect(await reviews.labStatus()).toEqual({ online: true, detail: null, checks: [COOKIE] });
  });
});

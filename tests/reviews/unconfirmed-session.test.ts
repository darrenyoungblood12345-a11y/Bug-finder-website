import { describe, expect, it } from 'vitest';
import { sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { evidenceReader, projectFinding, relationLookup } from '../../src/reviews/ledger.ts';
import { reconcileCompletedRun } from '../../src/reviews/reconcile.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, cookieResult, eventsOf, scriptedLab, service, token, world } from './helpers.ts';

// Regression: the first releases of the session-cookie check passed any sign-in response whose
// cookies were HttpOnly, also that of a refused sign-in. Such a pass, stored then or sent by a
// lab worker that was not updated yet, still turned a finding into "verified fixed".

/** A pass as those releases stored it, with `extra` in its evidence. */
function weakPass(extra: Record<string, never> | { session_check: Record<string, string | number> } = {}): CheckResultV1 {
  const result = cookieResult('pass');
  result.observations[0]!.evidence[0]!.data = { status: 302, cookie_count: 1, without_httponly: 0, cookies: [], ...extra };
  return result;
}

function setup() {
  const w = world();
  const reviews = service(w, scriptedLab());
  w.store.putCommitRelation(w.shop.id, C1, C2, 'ahead');
  w.store.putCommitRelation(w.shop.id, C2, C3, 'ahead');
  function run(sha: string, result: CheckResultV1, reconcile = true) {
    w.clock.advance(1000);
    const r = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [COOKIE], idempotencyKey: token(), snapshotId: 'e'.repeat(64), commitRelations: {} });
    w.store.saveRunResults(r.id, [result]);
    if (reconcile) reconcileCompletedRun(w.store, r);
    w.store.updateRun(r.id, { state: 'complete', reconciled: true });
    return r;
  }
  const finding = (key = COOKIE_KEY) => w.store.findFinding(w.shop.id, COOKIE.id, key)!;
  const compared = (base: { id: string }, head: { id: string }) => reviews.compareRuns(w.alex.id, base.id, head.id)!.checks[0]!.observations[0]!;
  return { w, run, finding, compared };
}

describe('a session-cookie pass that does not show a confirmed session', () => {
  it.each([
    ['no follow-up at all', weakPass()],
    ['a follow-up without the wrong-password control', weakPass({ session_check: { target: 'redirect', with_cookies: 200, without_cookies: 302 } })],
  ])('resolves nothing: %s', (_, pass) => {
    const { w, run, finding, compared } = setup();
    const base = run(C1, cookieResult('fail'));
    const head = run(C2, pass);
    expect(finding()).toMatchObject({ status: 'open', resolvedRunId: null });
    const last = eventsOf(w.store, w.alex.id, finding().id).at(-1)!;
    expect(last.type).toBe('not_evaluated');
    expect(last.detail).toContain('does not show that the sign-in was confirmed');
    expect(projectFinding(w.store, evidenceReader(w.store, w.shop.id), finding(), relationLookup(w.store, w.shop.id)).candidates).toEqual([]);
    const change = compared(base, head);
    expect(change.change).toBe('not_evaluated');
    expect(change.explanation).toContain('does not show that the sign-in was confirmed');
  });

  it('is no proof on either side of a comparison', () => {
    const { run, compared } = setup();
    const first = run(C1, weakPass());
    const second = run(C2, weakPass());
    const third = run(C3, cookieResult('fail'));
    expect(compared(first, second)).toMatchObject({ change: 'not_evaluated', explanation: expect.stringMatching(/base run .*confirmed, and the result of the head run .*confirmed; this is not a pass/) });
    expect(compared(second, third)).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining('cannot be called new') });
  });

  it('no longer keeps a finding closed that it closed before, with the next run at the latest', () => {
    const { w, run, finding } = setup();
    run(C1, cookieResult('fail'));
    const old = run(C2, weakPass(), false);
    w.store.updateFinding(finding().id, { status: 'verified_fixed', resolvedRunId: old.id });
    run(C2, cookieResult('error'));
    expect(finding()).toMatchObject({ status: 'verification_required', resolvedRunId: null });
    expect(eventsOf(w.store, w.alex.id, finding().id).at(-1)).toMatchObject({ type: 'verification_withdrawn', runId: old.id, detail: expect.stringContaining('does not show that the sign-in was confirmed') });
    const confirmed = run(C3, cookieResult('pass'));
    expect(finding()).toMatchObject({ status: 'verified_fixed', resolvedRunId: confirmed.id });
  });

  it('a failure after it opens the finding again', () => {
    const { w, run, finding } = setup();
    run(C1, cookieResult('fail'));
    const old = run(C3, weakPass(), false);
    w.store.updateFinding(finding().id, { status: 'verified_fixed', resolvedRunId: old.id });
    run(C2, cookieResult('fail'));
    expect(finding().status).toBe('open');
    // It did pass on a descendant, so the history must not say that no run did.
    expect(eventsOf(w.store, w.alex.id, finding().id).at(-1)).toMatchObject({ type: 'reopened', detail: expect.stringContaining('no run where the check "Session cookie is HttpOnly" passed with a confirmed sign-in is known to descend') });
  });

  it('what the check stores today resolves the finding it opened', () => {
    const { run, finding, compared } = setup();
    const real = (httpOnly: boolean) =>
      sessionCookieResult({
        probe: {
          reachable: true,
          signIn: { status: 302, cookieCount: 1, withoutHttpOnly: httpOnly ? 0 : 1, cookies: [{ name: 'sid', valueLength: 43, attributes: ['Path=/'], unknownAttributes: 0, httpOnly, secure: false, sameSite: null }] },
          session: { target: 'redirect', withCookies: 200, withoutCookies: 302 },
          wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 },
          error: null,
        },
        startupTimeoutMs: 1000,
        durationMs: 1,
      });
    const base = run(C1, real(false));
    const head = run(C2, real(true));
    expect(finding('session-cookie')).toMatchObject({ status: 'verified_fixed', resolvedRunId: head.id });
    expect(compared(base, head).change).toBe('fixed');
  });
});

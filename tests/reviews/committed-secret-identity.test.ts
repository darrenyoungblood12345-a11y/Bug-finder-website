import { describe, expect, it } from 'vitest';
import { CHECK_COMMITTED_SECRETS } from '../../src/checks/catalog.ts';
import type { LabAdapter } from '../../src/core/ports.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { committedSecretsResult } from '../../src/lab/checks/committed-secrets.ts';
import { reconcileCompletedRun, settleProject } from '../../src/reviews/reconcile.ts';
import { shownEvidence } from '../../src/reviews/shown-evidence.ts';
import { C1, C2, C3, eventsOf, quietLogger, scriptedLab, service, token, world } from './helpers.ts';

/*
 * The lab numbers the secrets that one file has under one name, and it knows only the commit it reads.
 * So which finding a secret is, and whether the one of a finding is gone, is for the website to say.
 */

const SECRETS = { ...CHECK_COMMITTED_SECRETS };
const [ONE, TWO, THREE] = ['Winter2026!', 'Summer2027!', 'Autumn2028!'] as const;
const yaml = (blocks: Record<string, string>): string => Object.entries(blocks).map(([name, password]) => `${name}:\n  host: db.internal\n  password: ${password}\n`).join('');

/** As a lab from before it said in which block a secret stands. */
const withoutBlocks = (result: CheckResultV1): CheckResultV1 => ({
  ...result,
  observations: result.observations.map((o) => ({ ...o, evidence: o.evidence.map(({ data: { block: _block, ...data }, ...rest }) => ({ ...rest, data })) })),
});

function site() {
  const w = world();
  const scripted = scriptedLab();
  let content = '';
  let olderLab = false;
  const read = async (): Promise<CheckResultV1> => committedSecretsResult([{ path: 'config.yml', content }, { path: 'app.js', content: 'start()' }]);
  // The real check, behind the website's real job request.
  const lab: LabAdapter = {
    ...scripted,
    async submit(request) {
      const result = await read();
      scripted.nextResults = [olderLab ? withoutBlocks(result) : result];
      return scripted.submit(request);
    },
  };
  const reviews = service(w, lab);
  const findings = () => w.store.listFindings(w.alex.id, w.shop.id);
  return {
    w,
    reviews,
    findings,
    lab: { older: (is: boolean) => void (olderLab = is) },
    async run(sha: string, source: string) {
      content = source;
      w.clock.advance(60_000);
      const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: sha, checks: [SECRETS], requestToken: token() });
      await reviews.syncRun(w.alex.id, run.id);
      return w.store.getRun(w.alex.id, run.id)!;
    },
    status: (key: string) => findings().find((f) => f.key === key)!.status,
    last: (key: string) => eventsOf(w.store, w.alex.id, findings().find((f) => f.key === key)!.id).at(-1)!,
  };
}

describe('two secrets that have one name in one file', () => {
  it('closes the finding of the one that was taken out, and not the one of the other', async () => {
    const s = site();
    await s.run(C1, yaml({ production: ONE, staging: TWO }));
    const [production, staging] = s.findings().map((f) => f.key).sort() as [string, string];
    expect(staging).toBe(`${production}-2`);

    await s.run(C2, yaml({ staging: TWO }));
    expect(s.findings()).toHaveLength(2);
    expect([s.status(production), s.status(staging)]).toEqual(['no_longer_flagged', 'open']);
    expect(s.last(staging)).toMatchObject({ type: 'observed_again' });

    await s.run(C3, yaml({}));
    expect([s.status(production), s.status(staging)]).toEqual(['no_longer_flagged', 'no_longer_flagged']);
  });

  it('keeps them apart when one is put in front of the other', async () => {
    const s = site();
    await s.run(C1, yaml({ staging: TWO }));
    const [staging] = s.findings().map((f) => f.key) as [string];
    await s.run(C2, yaml({ production: ONE, staging: TWO }));
    expect(s.findings()).toHaveLength(2);
    await s.run(C3, yaml({ production: ONE }));
    expect(s.status(staging)).toBe('no_longer_flagged');
    expect(s.findings().filter((f) => f.status === 'open')).toHaveLength(1);
  });

  it('does not say which one is gone when nothing but their order tells them apart', async () => {
    const s = site();
    await s.run(C1, `password: ${ONE}\npassword: ${TWO}\n`);
    await s.run(C2, `password: ${TWO}\n`);
    const [first, second] = s.findings().map((f) => f.key).sort() as [string, string];
    expect([s.status(first), s.status(second)]).toEqual(['open', 'open']);
    expect(s.last(second)).toMatchObject({ type: 'not_evaluated' });
    expect(s.last(second).detail).toContain('another secret of this kind and name is still in the file, and which one was taken out cannot be told');

    await s.run(C3, 'password: ${DB_PASSWORD}\n');
    expect([s.status(first), s.status(second)]).toEqual(['no_longer_flagged', 'no_longer_flagged']);
  });

  it('is still the same finding when its block got another name, or its value was replaced', async () => {
    const s = site();
    await s.run(C1, yaml({ production: ONE }));
    await s.run(C2, yaml({ prod: ONE }));
    await s.run(C3, yaml({ prod: THREE }));
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
  });

  it('is not taken for one that was marked as no problem', async () => {
    const s = site();
    await s.run(C1, `password: ${ONE}\npassword: ${TWO}\n`);
    const [first] = s.findings().filter((f) => !f.key.endsWith('-2'));
    s.w.store.dismissFinding(first!.id, { reason: 'accepted', note: '' });
    await s.run(C2, `password: ${TWO}\n`);
    expect(s.last(`${first!.key}-2`)).toMatchObject({ type: 'observed_again' });

    // A new one in another block is a new finding.
    const other = site();
    await other.run(C1, yaml({ example: ONE }));
    other.w.store.dismissFinding(other.findings()[0]!.id, { reason: 'accepted', note: '' });
    await other.run(C2, yaml({ production: TWO }));
    expect(other.findings().filter((f) => !f.dismissal).map((f) => f.status)).toEqual(['open']);
  });
});

describe('findings from before the lab said in which block a secret stands', () => {
  it('stay the same findings, and none is closed while it cannot be told which one is gone', async () => {
    const s = site();
    s.lab.older(true);
    await s.run(C1, yaml({ production: ONE, staging: TWO }));
    const [first, second] = s.findings().map((f) => f.key).sort() as [string, string];

    s.lab.older(false);
    await s.run(C1, yaml({ production: ONE, staging: TWO }));
    expect(s.findings()).toHaveLength(2);
    // From here on it is known which is which.
    await s.run(C2, yaml({ staging: TWO }));
    expect([s.status(first), s.status(second)]).toEqual(['no_longer_flagged', 'open']);
  });

  it('are not doubled or closed when one was taken out in the meantime', async () => {
    const s = site();
    s.lab.older(true);
    await s.run(C1, yaml({ production: ONE, staging: TWO }));
    s.lab.older(false);
    await s.run(C2, yaml({ staging: TWO }));
    expect(s.findings().map((f) => f.status)).toEqual(['open', 'open']);
    await s.run(C3, yaml({}));
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged', 'no_longer_flagged']);
  });

  it('are not mixed up when the lab is an older one again', async () => {
    const s = site();
    await s.run(C1, yaml({ production: ONE, staging: TWO }));
    s.lab.older(true);
    await s.run(C2, yaml({ staging: TWO }));
    expect(s.findings().map((f) => f.status)).toEqual(['open', 'open']);
  });

  it('are asked to be verified when an earlier version closed one that may still be there', async () => {
    const w = world();
    const store = (sha: string, results: CheckResultV1[]) => {
      w.clock.advance(1000);
      const run = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [SECRETS], idempotencyKey: `rv_secret_${token()}`, snapshotId: 'e'.repeat(64), commitRelations: {} });
      w.store.saveRunResults(run.id, results);
      return run;
    };
    const read = async (content: string) => withoutBlocks(await committedSecretsResult([{ path: 'config.yml', content }]));
    w.store.putCommitRelation(w.shop.id, C1, C2, 'ahead');
    const first = store(C1, [await read(yaml({ production: ONE, staging: TWO }))]);
    reconcileCompletedRun(w.store, first);
    w.store.updateRun(first.id, { state: 'complete', reconciled: true, finishedAt: w.clock.now().toISOString() });
    const second = store(C2, [await read(yaml({ staging: TWO }))]);
    w.store.updateRun(second.id, { state: 'complete', reconciled: true, finishedAt: w.clock.now().toISOString() });
    const closed = w.store.listFindings(w.alex.id, w.shop.id).find((f) => f.key.endsWith('-2'))!;
    // What the rule of before wrote.
    w.store.updateFinding(closed.id, { status: 'no_longer_flagged', resolvedRunId: second.id });

    settleProject(w.store, w.shop, quietLogger.warn);
    expect(w.store.getFinding(w.alex.id, closed.id)!.finding.status).toBe('verification_required');
    expect(eventsOf(w.store, w.alex.id, closed.id).at(-1)!.detail).toContain('which one was taken out cannot be told');
  });
});

describe('two reviews side by side', () => {
  it('say that it cannot be told which of two is gone, or came later', async () => {
    const s = site();
    const both = await s.run(C1, `password: ${ONE}\npassword: ${TWO}\n`);
    const one = await s.run(C2, `password: ${TWO}\n`);
    const again = await s.run(C3, `password: ${TWO}\npassword: ${THREE}\n`);
    const changes = (base: string, head: string) => s.reviews.compareRuns(s.w.alex.id, base, head)!.checks[0]!.observations.map(({ change, explanation }) => ({ change, explanation }));

    expect(changes(both.id, one.id)).toEqual([
      expect.objectContaining({ change: 'still_present' }),
      { change: 'not_evaluated', explanation: expect.stringContaining('which one was taken out cannot be told') },
    ]);
    expect(changes(one.id, again.id)).toEqual([
      expect.objectContaining({ change: 'still_present' }),
      { change: 'not_evaluated', explanation: expect.stringContaining('cannot be called new') },
    ]);
  });

  it('say which one is gone when their blocks tell them apart', async () => {
    const s = site();
    const both = await s.run(C1, yaml({ production: ONE, staging: TWO }));
    const one = await s.run(C2, yaml({ staging: TWO }));
    const { observations } = s.reviews.compareRuns(s.w.alex.id, both.id, one.id)!.checks[0]!;
    expect(observations.map(({ key, change }) => [key.endsWith('-2'), change])).toEqual([[false, 'no_longer_flagged'], [true, 'still_present']]);
  });
});

it('keeps the digest of the block to itself', async () => {
  const s = site();
  const run = await s.run(C1, yaml({ production: ONE }));
  expect(JSON.stringify(s.w.store.getRunReportUnscoped(run.id))).toContain('"block":"');
  const shown = s.w.store.getRunReportUnscoped(run.id)!.checks[0]!.observations[0]!.evidence.map(shownEvidence);
  expect(JSON.stringify(shown)).toContain('[redacted]');
  expect(JSON.stringify(shown)).not.toContain('"block"');
});

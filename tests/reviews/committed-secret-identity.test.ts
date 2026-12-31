import { describe, expect, it } from 'vitest';
import { CHECK_COMMITTED_SECRETS } from '../../src/checks/catalog.ts';
import type { LabAdapter } from '../../src/core/ports.ts';
import type { Finding } from '../../src/core/types.ts';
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

describe('a mark as "Not a problem"', () => {
  const list = (...passwords: string[]): string => passwords.map((password) => `password: ${password}\n`).join('');
  type Site = ReturnType<typeof site>;
  const mark = (s: Site, ...keys: string[]) => {
    for (const { id, key } of s.findings()) if (keys.includes(key)) s.w.store.dismissFinding(id, { reason: 'accepted', note: '' });
  };
  const keysOf = (s: Site) => s.findings().map((f) => f.key).sort((a, b) => a.length - b.length || a.localeCompare(b));
  /** The lines that the last review found something on, in order: 'marked' where nobody would hear of it. */
  const seen = (s: Site, runId: string) =>
    s.w.store.getRunReportUnscoped(runId)!.checks[0]!.observations
      .map((o) => ({ line: o.location.type === 'source' ? o.location.line_start : 0, finding: s.findings().find((f) => f.key === o.key)! }))
      .sort((a, b) => a.line - b.line)
      .map(({ finding }) => (finding.dismissal ? 'marked' : finding.status));

  it('regression: is not taken over by a secret that was put next to the marked one', async () => {
    for (const source of [list(TWO, ONE), list(ONE, TWO)]) {
      const s = site();
      await s.run(C1, list(ONE));
      mark(s, ...keysOf(s));
      // Which of the two is the one from before is written nowhere.
      const run = await s.run(C2, source);
      expect(seen(s, run.id)).toEqual(['open', 'open']);
      expect(seen(s, (await s.run(C3, `# more\n${source}`)).id)).toEqual(['open', 'open']);
    }
  });

  it('regression: is not taken over by the other secret when the marked one was taken out and a new one put in', async () => {
    const s = site();
    await s.run(C1, `password: ${ONE}\nhost: a\npassword: ${TWO}\n`);
    const [first, second] = keysOf(s) as [string, string];
    mark(s, first);
    const run = await s.run(C2, `password: ${TWO}\nhost: a\nport: 1\nuser: b\npassword: ${THREE}\n`);
    expect(seen(s, run.id)).toEqual(['open', 'open']);
    expect(s.last(second)).toMatchObject({ type: 'observed_again' });
    expect(s.last(first)).toMatchObject({ type: 'not_evaluated' });
  });

  it('regression: is not taken over by a secret that was gone while it was not known which of two that was', async () => {
    const s = site();
    s.lab.older(true);
    await s.run(C1, yaml({ production: ONE, staging: TWO }));
    const [first, second] = keysOf(s) as [string, string];
    mark(s, first);
    s.lab.older(false);
    // It goes to the one that nobody marked, and can be the other one all the same.
    const one = await s.run(C2, yaml({ production: ONE }));
    expect(seen(s, one.id)).toEqual(['open']);
    expect(s.last(second)).toMatchObject({ type: 'observed_again' });
    const evidence = s.w.store.getRunReportUnscoped(one.id)!.checks[0]!.observations[0]!.evidence;
    expect(evidence[0]!.data).toMatchObject({ block_unsure: true });
    expect(JSON.stringify(evidence.map(shownEvidence))).not.toContain('"block');
    expect(seen(s, (await s.run(C3, yaml({ production: ONE, staging: TWO }))).id)).toEqual(['open', 'open']);
    // Nor is one closed when production is taken out, while it can be the one that is left.
    await s.run(C3, yaml({ staging: TWO }));
    expect(s.status(second)).toBe('open');
  });

  it('stays with its secret when lines are added above it, or a secret below it', async () => {
    const s = site();
    const two = `password: ${ONE}\nhost: a\npassword: ${TWO}\n`;
    await s.run(C1, two);
    mark(s, keysOf(s)[0]!);
    expect(seen(s, (await s.run(C2, `# more\n\n${two}`)).id)).toEqual(['marked', 'open']);
    // The two are still as far apart as they were, and no others are.
    expect(seen(s, (await s.run(C3, `# more\n${two}password: ${THREE}\n`)).id)).toEqual(['marked', 'open', 'open']);
    expect(s.findings()).toHaveLength(3);
  });

  it('stays with the secret of its block, whatever changes around it', async () => {
    const s = site();
    await s.run(C1, yaml({ development: ONE, test: ONE, production: TWO }));
    const [development, test, production] = keysOf(s) as [string, string, string];
    mark(s, development, test);
    expect(seen(s, (await s.run(C2, `# more\n${yaml({ staging: THREE, development: ONE })}\n\n${yaml({ production: TWO, test: ONE })}`)).id)).toEqual(['open', 'marked', 'open', 'marked']);
    expect(s.last(production)).toMatchObject({ type: 'observed_again' });
  });

  it('does not keep another secret that is fixed from being closed', async () => {
    const [last, first] = [site(), site()];
    const fixed = '${DB_PASSWORD}';
    await last.run(C1, yaml({ development: ONE, test: ONE, production: TWO }));
    mark(last, ...keysOf(last).slice(0, 2));
    await last.run(C2, `# more\n${yaml({ development: ONE, test: ONE, production: fixed })}`);
    expect(keysOf(last).map(last.status)).toEqual(['open', 'open', 'no_longer_flagged']);

    await first.run(C1, yaml({ production: TWO, development: ONE, test: ONE }));
    mark(first, ...keysOf(first).slice(1));
    await first.run(C2, yaml({ production: fixed, development: ONE, test: ONE }));
    expect(keysOf(first).map(first.status)).toEqual(['no_longer_flagged', 'open', 'open']);
  });

  it('stays where all of them are marked, when one is taken out', async () => {
    const s = site();
    await s.run(C1, list(ONE, TWO));
    mark(s, ...keysOf(s));
    expect(seen(s, (await s.run(C2, list(TWO))).id)).toEqual(['marked']);
    expect(s.findings()).toHaveLength(2);
  });

  it('stays with secrets that share one line', async () => {
    const s = site();
    const line = `[{"password":"${ONE}"},{"password":"${TWO}"}]\n`;
    expect(seen(s, (await s.run(C1, line)).id)).toEqual(['open', 'open']);
    const [first] = keysOf(s) as [string];
    mark(s, first);
    expect(seen(s, (await s.run(C2, `\n${line}`)).id).sort()).toEqual(['marked', 'open']);
    expect(s.last(first)).toMatchObject({ type: 'observed_again' });
    expect(s.findings()).toHaveLength(2);
  });

  it('does not come back for another secret after the marked one was taken out', async () => {
    const [same, other] = [site(), site()];
    for (const s of [same, other]) {
      await s.run(C1, list(ONE));
      mark(s, ...keysOf(s));
      await s.run(C2, 'host: a\n');
      expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
    }
    expect(seen(same, (await same.run(C3, list(ONE))).id)).toEqual(['marked']);
    expect(seen(other, (await other.run(C3, `host: a\n${list(TWO)}`)).id)).toEqual(['open']);
  });

  it('keeps the finding of another secret open while the marked one may be that one', async () => {
    const s = site();
    await s.run(C1, yaml({ production: ONE, staging: TWO }));
    const [production, staging] = keysOf(s) as [string, string];
    mark(s, staging);
    // Either production was taken out, or staging was and production is called staging now.
    const run = await s.run(C2, yaml({ staging: TWO }));
    expect(seen(s, run.id)).toEqual(['marked']);
    expect(s.status(production)).toBe('open');
    expect(s.last(production).detail).toContain('a secret of this kind and name that is marked as not a problem is still in the file (line 3), and whether it is the one of this finding cannot be told');
    // Nothing is out of sight any more once the mark is taken back.
    s.w.store.restoreFinding(s.findings().find((f) => f.key === staging)!.id);
    s.w.store.markFindingsSettled(s.w.shop.id, 1);
    s.reviews.settleFindings!();
    expect([s.status(production), s.status(staging)]).toEqual(['no_longer_flagged', 'open']);
    // A mark that is given with the result in view does not open it again.
    s.w.clock.advance(1000);
    mark(s, staging);
    s.w.store.markFindingsSettled(s.w.shop.id, 1);
    s.reviews.settleFindings!();
    expect(s.status(production)).toBe('no_longer_flagged');
  });

  it('that an earlier version gave to the wrong secret does not keep the other finding closed', async () => {
    const w = world();
    const store = async (sha: string, blocks: Record<string, string>, keys: Record<string, string>, older = false) => {
      const result = await committedSecretsResult([{ path: 'config.yml', content: yaml(blocks) }]);
      const observations = result.observations.map((o, i) => ({ ...o, key: keys[Object.keys(blocks)[i]!] ?? o.key }));
      w.clock.advance(1000);
      const run = w.store.createRun({ projectId: w.shop.id, userId: w.alex.id, mode: 'fixture', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [SECRETS], idempotencyKey: `rv_marked_${token()}`, snapshotId: 'e'.repeat(64), commitRelations: {} });
      w.store.saveRunResults(run.id, [older ? withoutBlocks({ ...result, observations }) : { ...result, observations }]);
      reconcileCompletedRun(w.store, run);
      w.store.updateRun(run.id, { state: 'complete', reconciled: true, finishedAt: w.clock.now().toISOString() });
      return run;
    };
    for (const [base, head] of [[C1, C2], [C2, C3], [C1, C3]] as const) w.store.putCommitRelation(w.shop.id, base, head, 'ahead');
    const both = { production: ONE, staging: TWO };
    await store(C1, both, {}, true);
    const [marked, active] = w.store.listFindings(w.alex.id, w.shop.id).sort((a, b) => a.key.length - b.key.length) as [Finding, Finding];
    w.store.dismissFinding(marked.id, { reason: 'accepted', note: '' });
    // With only production left the active finding got that one, and then the mark went to staging when it came back.
    await store(C1, { production: ONE }, { production: active.key });
    await store(C2, both, { production: active.key, staging: marked.key });
    const last = await store(C3, { staging: TWO }, { staging: marked.key });
    w.store.updateFinding(active.id, { status: 'no_longer_flagged', resolvedRunId: last.id });
    w.store.markFindingsSettled(w.shop.id, 4);

    settleProject(w.store, w.shop, quietLogger.warn);
    expect(w.store.getFinding(w.alex.id, active.id)!.finding.status).toBe('verification_required');
    expect(eventsOf(w.store, w.alex.id, active.id).at(-1)!.detail).toContain('whether it is the one of this finding cannot be told');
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
  expect(JSON.stringify(shown)).not.toContain('"block');
});

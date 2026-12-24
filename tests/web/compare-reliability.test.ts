import { afterEach, describe, expect, it } from 'vitest';
import { C1, C2, SHOP, addProject, closeWorlds, makeWorld, signIn, startReview } from './helpers.ts';
import { cookieResult } from '../reviews/helpers.ts';

afterEach(closeWorlds);

describe('comparison reliability', () => {
  it.each(['1', '2', '3', '4'])('shows result and observation reliability for input check version %s', async (version) => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const originalId = await startReview(alex, projectId, C1);
    const original = world.services.store.getRunReportUnscoped(originalId)!.run;
    const check = { id: 'input-not-logged', version };
    const create = (sha: string, mixed: boolean) => {
      const run = world.services.store.createRun({ projectId, userId: original.userId, mode: original.mode, commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [check], idempotencyKey: `compare-reliability-${version}-${sha}`, snapshotId: 'e'.repeat(64), commitRelations: {} });
      const result = mixed ? cookieResult('fail') : cookieResult('pass');
      result.check = check;
      result.summary = mixed ? 'Mixed <summary>' : 'Pass <summary>';
      result.reason = 'Reason <unsafe>';
      result.observations = mixed ? [
        { ...cookieResult('fail').observations[0]!, key: 'violation', title: 'Violated <item>' },
        { ...cookieResult('pass').observations[0]!, key: 'satisfaction', title: 'Satisfied <item>', observed: 'Observed <unsafe>' },
      ] : [];
      world.services.store.saveRunResults(run.id, [result]);
      world.services.store.updateRun(run.id, { state: 'complete', reconciled: true });
      return run.id;
    };
    const base = create(C1, false);
    const head = create(C2, true);
    const query = `?base=${base}&head=${head}`;
    const api = await alex.get(`/api/v1/projects/${projectId}/compare${query}`);
    expect(api.status).toBe(200);
    const result = api.json().checks[0];
    expect(result.base.reliability).toBe(version === '4' ? 'normal' : 'unreliable_legacy_pass');
    expect(result.head.reliability).toBe(version === '4' ? 'normal' : 'unreliable_legacy_negative_evidence');
    expect(result.observations.map((o: { head: { reliable: boolean } }) => o.head.reliable)).toEqual([true, version === '4']);

    const page = await alex.get(`/projects/${projectId}/compare${query}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('Pass &lt;summary&gt;');
    expect(page.body).toContain('Mixed &lt;summary&gt;');
    expect(page.body).toContain('Reason &lt;unsafe&gt;');
    expect(page.body).toContain('Observed &lt;unsafe&gt;');
    expect(page.body).not.toContain('<unsafe>');
    if (version === '4') {
      expect(page.body).not.toContain('Historical warning:');
      expect(page.body).not.toContain('Unreliable negative evidence');
    } else {
      expect(page.body.match(/Historical warning:/g)).toHaveLength(2);
      expect(page.body).toContain('Observed violations remain valid.');
      expect(page.body).toContain('Unreliable negative evidence');
    }
    expect(page.body).toMatch(/Head: violated<\/h5>\s*<p><strong>Reliability:<\/strong> Reliable<\/p>/);
    expect(page.body).toContain(version === '4'
      ? '<h5>Head: satisfied</h5>\n    <p><strong>Reliability:</strong> Reliable</p>'
      : '<h5>Head: satisfied</h5>\n    <p><strong>Reliability:</strong> Unreliable negative evidence</p>');
  });
});

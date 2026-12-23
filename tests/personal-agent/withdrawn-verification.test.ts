import { expect, it } from 'vitest';
import { addRun, failResult, openFinding } from '../assistant/helpers.ts';
import { answering, liveWorld, sentRecords, service } from './helpers.ts';

it('shows withdrawn verifications as unresolved across personal project records and rejects a fix claim', async () => {
  const w = liveWorld();
  const run = addRun(w.store, w.project, { results: [failResult()] });
  const finding = openFinding(w.store, w.project, run);
  w.store.updateFinding(finding.id, { status: 'verification_required', resolvedRunId: null });
  const personal = service(w);
  const [records] = await personal.ask(w.alice, 'Which findings are open?');
  expect(records!.content).toMatch(/verification required/i);
  expect(records!.content).toContain(finding.id);
  expect(personal.projects(w.alice.id).find((p) => p.project.id === w.project.id)).toMatchObject({ openFindings: 0, verificationRequired: 1 });
  const { personal: withAgent, agent } = answering(w, () => `The finding [${finding.id}] is fixed.`);
  const reply = await withAgent.ask(w.alice, 'How is demo/shop?');
  expect(reply[0]!.source).toBe('records');
  expect(sentRecords(agent.requests[0]).find((p) => p.repository === 'demo/shop')!.findings[0]!.status).toBe('verification_required');
});

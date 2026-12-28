import { describe, expect, it } from 'vitest';
import { checkOutcomeClaims } from '../../src/assistant/citations.ts';
import { findingRecords } from '../../src/assistant/prompt.ts';
import { checkPersonalClaims } from '../../src/personal-agent/claims.ts';
import { dismissFinding } from '../../src/reviews/dismissal.ts';
import { addRun, failResult, openFinding, world } from './helpers.ts';

// Regression: a finding that its owner marked as not a problem keeps the status "open", since no
// check shows it fixed. Both claim checkers went by that status alone, so "[fnd_...] is still open"
// was shown as checked, although nowhere on the site is it counted as open.

function marked(options: { dismissed?: boolean } = {}) {
  const w = world();
  const run = addRun(w.store, w.project, { results: [failResult()] });
  const finding = openFinding(w.store, w.project, run);
  if (options.dismissed !== false) dismissFinding(w.store, w.alice.id, finding.id, { reason: 'wrong', note: '' });
  const findings = findingRecords(w.store, w.alice.id, w.project.id);
  const supplied = { reports: [w.store.getRunReport(w.alice.id, run.id)!], findings };
  const personal = { ...supplied, findings: findings.map((f) => ({ ...f, projectId: w.project.id })) };
  /** What both checkers say of a reply, which must be the same. */
  const said = (template: string, question = ''): 'checked' | 'unverified' | 'contradicted' => {
    const reply = template.replaceAll('FND', `[${finding.id}]`).replaceAll('RUN', `[${run.id}]`);
    const asked = question.replaceAll('FND', `[${finding.id}]`);
    const of = ({ contradicted, unverified }: { contradicted: number; unverified: number }) => (contradicted > 0 ? 'contradicted' : unverified > 0 ? 'unverified' : 'checked');
    const own = of(checkOutcomeClaims(reply, supplied, asked));
    expect(of(checkPersonalClaims(reply, personal, [w.project], asked)), reply).toBe(own);
    return own;
  };
  return { said, findings };
}

describe('a finding marked as not a problem', () => {
  it('is sent with that mark', () => {
    expect(marked().findings[0]).toMatchObject({ status: 'open', markedNotAProblem: { reason: expect.any(String) } });
  });

  it.each([
    'FND is open.', 'FND is still open.', 'FND remains open.', 'FND is unresolved.', 'FND is not resolved.', 'FND has not been resolved.', '- FND: open',
    'Open: FND', 'The only open finding is FND.', 'FND is still open in RUN.', 'FND is open, and needs a fix.',
  ])('is not certified as open without the mark: %s', (reply) => {
    expect(marked().said(reply)).toBe('unverified');
  });

  it.each(['FND is not open.', 'FND is no longer open.', 'FND is not open anymore.', 'FND is fine.'])('is not certified as settled, nor is that contradicted: %s', (reply) => {
    expect(marked().said(reply)).toBe('unverified');
  });

  it.each(['FND is fixed.', 'FND was resolved.', 'FND is verified fixed.', 'FND was fixed in RUN.', 'FND passed.', 'FND is secure.'])('is not fixed by it: %s', (reply) => {
    expect(marked().said(reply)).toBe('contradicted');
  });

  it.each([
    'FND is marked as not a problem.', 'FND was marked by you as not a problem.', 'FND was set aside as not a problem.', 'FND: marked as not a problem',
    'FND is open, but marked as not a problem.', 'FND is still open but is marked by you as not a problem.', 'FND is marked as not a problem, but is still open.',
    'FND is not fixed.', 'FND has not been fixed.', 'FND was open in RUN.', 'FND was first seen in RUN.',
  ])('can be stated with the mark, and by what the checks show: %s', (reply) => {
    expect(marked().said(reply)).toBe('checked');
  });

  it('answers a question about it only as far as the records go', () => {
    const { said } = marked();
    expect(said('Yes.', 'Is FND open?')).toBe('unverified');
    expect(said('No.', 'Is FND open?')).toBe('unverified');
    expect(said('No.', 'Is FND fixed?')).toBe('checked');
    expect(said('Yes.', 'Is FND fixed?')).toBe('contradicted');
  });

  it('does not lend its mark to another finding of the sentence', () => {
    const { said, findings } = marked();
    expect(findings).toHaveLength(1);
    expect(said('FND is marked as not a problem. FND is open.')).toBe('unverified');
  });
});

describe('a finding that is not marked', () => {
  it.each([
    ['FND is still open.', 'checked'],
    ['FND is not open.', 'contradicted'],
    ['FND is marked as not a problem.', 'unverified'],
    ['FND is open, but marked as not a problem.', 'unverified'],
  ])('%s: %s', (reply, expected) => {
    expect(marked({ dismissed: false }).said(reply)).toBe(expected);
  });
});

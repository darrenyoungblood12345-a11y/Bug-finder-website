import { afterEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../../src/core/clock.ts';
import type { GitHubProvider } from '../../src/core/ports.ts';
import type { CheckResultV1, ObservationV1 } from '../../src/lab/contract.ts';
import { commitUrl, linesUrl } from '../../src/web/github-links.ts';
import { cookieResult } from '../reviews/helpers.ts';
import { C1, C2, Client, SHOP, addProject, closeWorlds, escapeHtml, finishRun, liveConfig, makeWorld, signIn, startReview, userIdOf } from './helpers.ts';

afterEach(closeWorlds);

const SHA = 'a'.repeat(40);
const LATER_SHA = 'b'.repeat(40);
const LIVE = { mode: 'live' as const, repoFullName: 'example-user/shop' };

function modelResult(observation: Partial<ObservationV1> = {}): CheckResultV1 {
  return {
    check: { id: 'model-source-review', version: '1' },
    kind: 'source_review',
    outcome: 'flagged',
    summary: 'One concern.',
    reason: null,
    duration_ms: 5,
    observations: [
      {
        key: 'm:0123456789abcdef',
        title: 'SQL built from input',
        status: 'suspected',
        severity: 'high',
        expected: 'No security concern at this location.',
        observed: 'The name goes into the query <unchanged>.',
        location: { type: 'source', path: 'src/find user.js', line_start: 42, line_end: null },
        remediation: 'Use a bound parameter:\n  db.get(sql, [name])',
        evidence: [
          {
            type: 'source_excerpt',
            summary: 'src/find user.js, line 42',
            data: { path: 'src/find user.js', line: 42, text: '  db.get(`SELECT <b> ${name}`);\u202e', line_id: 'fingerprint-not-for-pages', secret: true },
            redactions: ['a password'],
          },
        ],
        ...observation,
      },
    ],
  };
}

/** A live site with one project and a finding that two reviews saw; the page is built from the newer one. */
function liveFinding(results: { first?: CheckResultV1; last: CheckResultV1; key?: string }) {
  const clock = fixedClock();
  const world = makeWorld({ clock, github: { mode: 'live', installUrl: () => null } as unknown as GitHubProvider }, liveConfig);
  const { store, auth } = world.services;
  const user = store.upsertGitHubUser({ githubUserId: 4242, login: 'example-user', displayName: 'Example' });
  const client = new Client(world.app);
  client.jar.set(auth.cookieName, auth.createSession(user.id).cookieValue);
  const project = store.createProject({ userId: user.id, mode: 'live', repoId: 77, repoFullName: LIVE.repoFullName, installationId: 1, defaultBranch: 'main' });
  const review = (sha: string, result: CheckResultV1) => {
    const run = store.createRun({ projectId: project.id, userId: user.id, mode: 'live', commitSha: sha, commitSummary: 'x', commitCommittedAt: null, checksRequested: [result.check], idempotencyKey: `finding-${sha}`, snapshotId: 'e'.repeat(64), commitRelations: {} });
    store.saveRunResults(run.id, [result]);
    store.updateRun(run.id, { state: 'complete', reconciled: true });
    clock.advance(1000);
    return run.id;
  };
  const firstRunId = review(SHA, results.first ?? results.last);
  const lastSeenRunId = review(LATER_SHA, results.last);
  const { key, title, severity } = (results.first ?? results.last).observations[0]!;
  const kind = results.last.kind === 'assertion' ? 'failed_assertion' : 'source_suspicion';
  const finding = store.insertFinding({ projectId: project.id, checkId: results.last.check.id, key: results.key ?? key, kind, title, severity, firstRunId, lastSeenRunId, lastSeenCommitSha: LATER_SHA });
  return { client, page: async () => (await client.get(`/findings/${finding.id}`)).body };
}

describe('the finding page', () => {
  it('shows the place, the code, the problem, the fix and the line on GitHub, as last seen', async () => {
    const moved = modelResult();
    const first = modelResult({ location: { type: 'source', path: 'src/old.js', line_start: 7, line_end: null }, observed: 'As it was before.' });
    const body = await liveFinding({ first, last: moved }).page();
    expect(body).toContain('src/find user.js, line 42');
    expect(body).toContain('>42</span><code>  db.get(`SELECT &lt;b&gt; ${name}`);\\u{202e}</code>');
    expect(body).toContain('The name goes into the query &lt;unchanged&gt;.');
    expect(body).toContain('Use a bound parameter:\n  db.get(sql, [name])');
    expect(body).toContain('Removed before storing: a password.');
    expect(body).toContain('A local model wrote the problem and the fix.');
    expect(body).toContain(`href="https://github.example.com/example-user/shop/blob/${LATER_SHA}/src/find%20user.js#L42"`);
    // Not what an earlier review saw, and nothing only the lab needs.
    expect(body).not.toContain('<h2>Evidence</h2>');
    expect(body).not.toContain('As it was before.');
    expect(body).not.toContain('src/old.js');
    expect(body).not.toContain('fingerprint-not-for-pages');
  });

  it('links to the commit when a test of the running app found it, and says why there is no line', async () => {
    const body = await liveFinding({ last: cookieResult('fail') }).page();
    expect(body).toContain('HttpOnly is missing');
    expect(body).toContain('Set httpOnly: true on the session cookie.');
    expect(body).toContain('points to a step of the test and not to a line of code');
    expect(body).toContain('cookie value (32 characters)');
    expect(body).toContain(`href="https://github.example.com/example-user/shop/commit/${LATER_SHA}"`);
    // The fix comes before the raw records.
    expect(body.indexOf('<h2>Suggested fix</h2>')).toBeLessThan(body.indexOf('<h2>Evidence</h2>'));
    expect(body).not.toContain('/blob/');
    expect(body).not.toContain('A local model wrote');
  });

  it('says so when no fix was suggested, or the records hold nothing about it', async () => {
    const noFix = await liveFinding({ last: modelResult({ remediation: null }) }).page();
    expect(noFix).toContain('The check did not suggest a fix.');
    expect(noFix).toContain('A local model wrote the problem.');
    await closeWorlds();
    const gone = await liveFinding({ last: modelResult(), key: 'm:not-in-the-records' }).page();
    expect(gone).toContain('The records no longer hold what was observed for this finding');
    expect(gone).not.toContain('Suggested fix');
  });

  it('shows the same in the demo without a link to GitHub, and still after the fix', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    await finishRun(world, alex, await startReview(alex, projectId, C1));
    const { id } = world.services.store.listFindings(userIdOf(world, alex), projectId).find((f) => f.checkId === 'cookie-flags-source')!;
    const open = (await alex.get(`/findings/${id}`)).body;
    expect(open).toContain('server.js, line 88');
    expect(open).toContain('>88</span><code>');
    expect(open).toContain(escapeHtml('If this cookie identifies a session, add HttpOnly'));
    expect(open).not.toContain('on GitHub</a>');
    expect(open).not.toContain('The status above comes from another review.');
    await finishRun(world, alex, await startReview(alex, projectId, C2));
    const settled = (await alex.get(`/findings/${id}`)).body;
    expect(settled).toContain('No longer flagged');
    expect(settled).toContain('server.js, line 88');
    expect(settled).toContain('The status above comes from another review.');
  });
});

describe('links to GitHub', () => {
  it('names the lines at the commit, with every part of the path encoded', () => {
    const at = (path: string, first = 3, last: number | null = null) => linesUrl('https://github.com/', LIVE, SHA, path, first, last);
    const base = `https://github.com/example-user/shop/blob/${SHA}`;
    expect(at('src/a.js')).toBe(`${base}/src/a.js#L3`);
    expect(at('src/a.js', 3, 3)).toBe(`${base}/src/a.js#L3`);
    expect(at('src/a.js', 3, 9)).toBe(`${base}/src/a.js#L3-L9`);
    expect(at('a#b/c?d%.js')).toBe(`${base}/a%23b/c%3Fd%25.js#L3`);
    expect(at('docs/README.md')).toBe(`${base}/docs/README.md?plain=1#L3`);
  });

  it('gives none for a repository that is not there or a path that is not the real one', () => {
    expect(linesUrl('https://github.com', { ...LIVE, mode: 'fixture' }, SHA, 'a.js', 1, null)).toBeNull();
    expect(commitUrl('https://github.com', { ...LIVE, mode: 'fixture' }, SHA)).toBeNull();
    expect(commitUrl('https://github.com', { ...LIVE, repoFullName: 'example-user/shop/../x' }, SHA)).toBeNull();
    for (const path of ['', 'a\ufffdb.js', 'a\ud800.js']) expect(linesUrl('https://github.com', LIVE, SHA, path, 1, null)).toBeNull();
  });
});

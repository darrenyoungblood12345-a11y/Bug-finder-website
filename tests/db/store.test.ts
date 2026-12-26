import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../../src/core/clock.ts';
import { NotFoundError, ValidationError } from '../../src/core/errors.ts';
import { isId } from '../../src/core/ids.ts';
import type { Store } from '../../src/core/ports.ts';
import { openStore, SCHEMA_VERSION } from '../../src/db/index.ts';
import { memoryStore, newRunInput, sampleResults, SHA_A, SHA_B, SNAPSHOT, world } from './helpers.ts';
import type { World } from './helpers.ts';

function runWithFinding(w: World) {
  const run = w.store.createRun(newRunInput(w.aliceProject));
  w.store.saveRunResults(run.id, sampleResults());
  const report = w.store.getRunReportUnscoped(run.id)!;
  const observation = report.checks[0]!.observations[0]!;
  const finding = w.store.insertFinding({
    projectId: w.aliceProject.id,
    checkId: 'session-cookie-flags',
    key: observation.key,
    kind: 'failed_assertion',
    title: observation.title,
    severity: 'high',
    firstRunId: run.id,
    lastSeenRunId: run.id,
    lastSeenCommitSha: SHA_A,
  });
  const event = w.store.addFindingEvent({
    findingId: finding.id,
    projectId: w.aliceProject.id,
    runId: run.id,
    observationId: observation.id,
    type: 'opened',
    detail: 'First seen',
  });
  return { run, report, observation, finding, event };
}

describe('users', () => {
  it('upserts GitHub users by GitHub id', () => {
    const { store, clock } = memoryStore();
    const first = store.upsertGitHubUser({ githubUserId: 42, login: 'octo', displayName: 'Octo' });
    expect(isId(first.id, 'usr')).toBe(true);
    expect(first).toMatchObject({ githubUserId: 42, login: 'octo', displayName: 'Octo', isFixture: false, createdAt: clock.now().toISOString() });
    clock.advance(1000);
    const second = store.upsertGitHubUser({ githubUserId: 42, login: 'octo2', displayName: 'Octo Two' });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.login).toBe('octo2');
    expect(store.getUser(first.id)).toEqual(second);
    expect(store.getUser('usr_doesnotexist00')).toBeNull();
  });

  it('creates fixture users once, keyed by login among fixture users', () => {
    const { store } = memoryStore();
    const a = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const again = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    expect(again).toEqual(a);
    expect(a).toMatchObject({ githubUserId: null, isFixture: true });
    const github = store.upsertGitHubUser({ githubUserId: 7, login: 'alice', displayName: 'Alice on GitHub' });
    expect(github.id).not.toBe(a.id);
    expect(store.getUser(a.id)).toEqual(a);
  });
});

describe('sessions', () => {
  it('round-trips, expires and deletes sessions', () => {
    const { store } = memoryStore();
    const user = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const session = {
      tokenHash: 'f'.repeat(64),
      userId: user.id,
      csrfToken: 'csrf-token-value',
      createdAt: '2026-12-19T12:00:00.000Z',
      expiresAt: '2026-12-19T13:00:00.000Z',
    };
    store.insertSession(session);
    store.insertSession({ ...session, tokenHash: 'e'.repeat(64), expiresAt: '2026-12-19T12:30:00.000Z' });
    expect(store.getSession(session.tokenHash, '2026-12-19T12:59:59.999Z')).toEqual(session);
    expect(store.getSession(session.tokenHash, '2026-12-19T13:00:00.000Z')).toBeNull();
    expect(store.getSession('0'.repeat(64), '2026-12-19T12:00:00.000Z')).toBeNull();

    expect(store.deleteExpiredSessions('2026-12-19T12:30:00.000Z')).toBe(1);
    expect(store.deleteExpiredSessions('2026-12-19T12:30:00.000Z')).toBe(0);
    expect(store.getSession(session.tokenHash, '2026-12-19T12:00:00.000Z')).toEqual(session);
    store.deleteSession(session.tokenHash);
    expect(store.getSession(session.tokenHash, '2026-12-19T12:00:00.000Z')).toBeNull();
  });
});

describe('GitHub tokens', () => {
  it('puts, replaces and deletes a token', () => {
    const { store } = memoryStore();
    const user = store.upsertGitHubUser({ githubUserId: 1, login: 'octo', displayName: 'Octo' });
    expect(store.getGitHubToken(user.id)).toBeNull();
    const token = {
      userId: user.id,
      accessTokenEnc: 'enc:access',
      refreshTokenEnc: 'enc:refresh',
      accessExpiresAt: '2026-12-19T20:00:00.000Z',
      refreshExpiresAt: null,
      updatedAt: '2026-12-19T12:00:00.000Z',
    };
    store.putGitHubToken(token);
    expect(store.getGitHubToken(user.id)).toEqual(token);
    const replaced = { ...token, accessTokenEnc: 'enc:access2', refreshTokenEnc: null, updatedAt: '2026-12-19T13:00:00.000Z' };
    store.putGitHubToken(replaced);
    expect(store.getGitHubToken(user.id)).toEqual(replaced);
    store.deleteGitHubToken(user.id);
    expect(store.getGitHubToken(user.id)).toBeNull();
  });
});

describe('projects', () => {
  it('creates a project once per (user, mode, repoId) and updates its details', () => {
    const w = world();
    expect(w.aliceProject).toMatchObject({
      userId: w.alice.id,
      mode: 'fixture',
      repoId: 1,
      repoFullName: 'demo/shop',
      installationId: null,
      defaultBranch: 'main',
      accessState: 'unknown',
      accessCheckedAt: null,
    });
    expect(isId(w.aliceProject.id, 'prj')).toBe(true);
    w.clock.advance(5000);
    const again = w.store.createProject({
      userId: w.alice.id,
      mode: 'fixture',
      repoId: 1,
      repoFullName: 'demo/shop-renamed',
      installationId: 99,
      defaultBranch: 'trunk',
    });
    expect(again.id).toBe(w.aliceProject.id);
    expect(again.createdAt).toBe(w.aliceProject.createdAt);
    expect(again).toMatchObject({ repoFullName: 'demo/shop-renamed', installationId: 99, defaultBranch: 'trunk' });
    const live = w.store.createProject({ userId: w.alice.id, mode: 'live', repoId: 1, repoFullName: 'demo/shop', installationId: 5, defaultBranch: 'main' });
    expect(live.id).not.toBe(w.aliceProject.id);
    expect(w.store.listProjects(w.alice.id, 'fixture').map((p) => p.id)).toEqual([w.aliceProject.id, w.aliceOtherProject.id]);
    expect(w.store.listProjects(w.alice.id, 'live').map((p) => p.id)).toEqual([live.id]);
  });

  it('records access checks', () => {
    const w = world();
    w.store.setProjectAccess(w.aliceProject.id, 'revoked', '2026-12-19T12:05:00.000Z');
    expect(w.store.getProject(w.alice.id, w.aliceProject.id)).toMatchObject({ accessState: 'revoked', accessCheckedAt: '2026-12-19T12:05:00.000Z' });
  });

  it('denies other users', () => {
    const w = world();
    expect(w.store.getProject(w.bob.id, w.aliceProject.id)).toBeNull();
    expect(w.store.getProject(w.alice.id, w.aliceProject.id)).toEqual(w.aliceProject);
    expect(w.store.getProject(w.alice.id, 'prj_missing000000')).toBeNull();
    expect(w.store.listProjects(w.bob.id, 'fixture').map((p) => p.id)).toEqual([w.bobProject.id]);
  });
});

describe('runs', () => {
  it('creates a run with initial state', () => {
    const w = world();
    const input = newRunInput(w.aliceProject, { commitRelations: { [SHA_B]: 'ahead' } });
    const run = w.store.createRun(input);
    expect(isId(run.id, 'run')).toBe(true);
    expect(run).toEqual({
      id: run.id,
      projectId: w.aliceProject.id,
      userId: w.alice.id,
      mode: 'fixture',
      commitSha: SHA_A,
      commitSummary: input.commitSummary,
      commitCommittedAt: input.commitCommittedAt,
      checksRequested: input.checksRequested,
      idempotencyKey: input.idempotencyKey,
      snapshotId: SNAPSHOT,
      labJobId: null,
      state: 'queued',
      attempt: 1,
      progress: null,
      failure: null,
      commitRelations: { [SHA_B]: 'ahead' },
      labRunner: null,
      labWorkerId: null,
      labUnreachableSince: null,
      labJobMissingSince: null,
      cancelRequestedAt: null,
      jobsAhead: null,
      reconciled: false,
      createdAt: w.clock.now().toISOString(),
      startedAt: null,
      finishedAt: null,
      modelUsage: null,
    });
    expect(w.store.getRun(w.alice.id, run.id)).toEqual(run);
    expect(w.store.getRunUnscoped(run.id)).toEqual(run);
    expect(w.store.getRunByIdempotencyKey(input.idempotencyKey)).toEqual(run);
    expect(w.store.getRunByIdempotencyKey('no-such-key-000000')).toBeNull();
  });

  it('rejects a duplicate idempotency key', () => {
    const w = world();
    const input = newRunInput(w.aliceProject);
    const first = w.store.createRun(input);
    let caught: unknown;
    try {
      w.store.createRun({ ...input });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as Error).message).toBe('A run with this idempotency key already exists');
    expect((caught as { cause?: { code?: string } }).cause?.code).toBe('SQLITE_CONSTRAINT_UNIQUE');
    expect(() => w.store.createRun({ ...newRunInput(w.bobProject), idempotencyKey: input.idempotencyKey })).toThrow(
      'A run with this idempotency key already exists',
    );
    expect(w.store.listActiveRuns()).toEqual([first]);
    expect(w.store.getRunByIdempotencyKey(input.idempotencyKey)).toEqual(first);
  });

  it('lets other constraint errors on run insert propagate unchanged', () => {
    const w = world();
    const bad = { ...newRunInput(w.aliceProject), commitSummary: null } as unknown as Parameters<Store['createRun']>[0];
    let caught: unknown;
    try {
      w.store.createRun(bad);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Database.SqliteError);
    expect(caught).not.toBeInstanceOf(ValidationError);
    expect((caught as { code: string }).code).toBe('SQLITE_CONSTRAINT_NOTNULL');
  });

  it('refuses a run whose mode differs from the project', () => {
    const w = world();
    expect(() => w.store.createRun(newRunInput(w.aliceProject, { mode: 'live' }))).toThrow(ValidationError);
    expect(() => w.store.createRun(newRunInput(w.aliceProject, { mode: 'live' }))).toThrow('Run mode does not match the project');
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id)).toEqual([]);
    const live = w.store.createProject({ userId: w.alice.id, mode: 'live', repoId: 9, repoFullName: 'demo/live', installationId: 1, defaultBranch: 'main' });
    expect(() => w.store.createRun(newRunInput(live, { mode: 'fixture' }))).toThrow('Run mode does not match the project');
    expect(w.store.createRun(newRunInput(live)).mode).toBe('live');
  });

  it('refuses to create a run in another user\'s project', () => {
    const w = world();
    expect(() => w.store.createRun(newRunInput(w.aliceProject, { userId: w.bob.id }))).toThrow(NotFoundError);
    expect(() => w.store.createRun(newRunInput(w.aliceProject, { projectId: 'prj_missing000000' }))).toThrow(NotFoundError);
    expect(w.store.listActiveRuns()).toEqual([]);
  });

  it('applies partial patches', () => {
    const w = world();
    const run = w.store.createRun(newRunInput(w.aliceProject));
    w.clock.advance(1000);
    const started = w.store.updateRun(run.id, {
      labJobId: 'job_abcdefgh12345678',
      state: 'running',
      progress: { phase: 'running checks', checks_done: 0, checks_total: 1 },
      labRunner: 'fixture',
      labWorkerId: 'worker-1',
      labUnreachableSince: '2026-12-19T12:00:01.000Z',
      startedAt: '2026-12-19T12:00:01.000Z',
    });
    expect(started).toMatchObject({
      labJobId: 'job_abcdefgh12345678',
      state: 'running',
      attempt: 1,
      progress: { phase: 'running checks', checks_done: 0, checks_total: 1 },
      failure: null,
      labRunner: 'fixture',
      labWorkerId: 'worker-1',
      labUnreachableSince: '2026-12-19T12:00:01.000Z',
      reconciled: false,
      startedAt: '2026-12-19T12:00:01.000Z',
      finishedAt: null,
      createdAt: run.createdAt,
    });

    const cleared = w.store.updateRun(run.id, { labUnreachableSince: null, attempt: 2 });
    expect(cleared).toEqual({ ...started, labUnreachableSince: null, attempt: 2 });

    const failed = w.store.updateRun(run.id, {
      state: 'failed',
      failure: { code: 'timeout', message: 'Took too long' },
      progress: null,
      reconciled: true,
      finishedAt: '2026-12-19T12:01:00.000Z',
    });
    expect(failed).toEqual({
      ...cleared,
      state: 'failed',
      failure: { code: 'timeout', message: 'Took too long' },
      progress: null,
      reconciled: true,
      finishedAt: '2026-12-19T12:01:00.000Z',
    });
    expect(w.store.updateRun(run.id, {})).toEqual(failed);
    expect(w.store.updateRun(run.id, { labJobId: undefined })).toEqual(failed);
    expect(() => w.store.updateRun('run_missing000000', { state: 'running' })).toThrow(NotFoundError);
  });

  it('lists runs newest first with limits, and active runs oldest first across users', () => {
    const w = world();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(w.store.createRun(newRunInput(w.aliceProject)).id);
      if (i % 2 === 0) w.clock.advance(1000);
    }
    const bobRun = w.store.createRun(newRunInput(w.bobProject));
    const otherProjectRun = w.store.createRun(newRunInput(w.aliceOtherProject));
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id).map((r) => r.id)).toEqual([...ids].reverse());
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id, { limit: 2 }).map((r) => r.id)).toEqual([ids[4], ids[3]]);
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id, { limit: 0 })).toEqual([]);
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id, { limit: -3 })).toEqual([]);
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id, { limit: 0.5 })).toEqual([]);
    expect(w.store.listRuns(w.alice.id, w.aliceOtherProject.id).map((r) => r.id)).toEqual([otherProjectRun.id]);

    for (let i = 0; i < 205; i++) w.store.createRun(newRunInput(w.aliceProject));
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id)).toHaveLength(50);
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id, { limit: 1000 })).toHaveLength(200);

    w.store.updateRun(ids[0]!, { state: 'complete' });
    w.store.updateRun(ids[1]!, { state: 'running' });
    const active = w.store.listActiveRuns();
    expect(active).toHaveLength(5 + 205 + 2 - 1);
    expect(active[0]!.id).toBe(ids[1]);
    expect(active.map((r) => r.id)).toContain(bobRun.id);
    expect(active.map((r) => r.id)).not.toContain(ids[0]);
  });

  it('denies run reports and evidence across users in both directions', () => {
    const w = world();
    const aliceRun = w.store.createRun(newRunInput(w.aliceProject));
    const bobRun = w.store.createRun(newRunInput(w.bobProject));
    w.store.saveRunResults(aliceRun.id, sampleResults());
    w.store.saveRunResults(bobRun.id, sampleResults());
    const aliceEvidence = w.store.getRunReport(w.alice.id, aliceRun.id)!.checks[0]!.observations[0]!.evidence[0]!;
    const bobEvidence = w.store.getRunReport(w.bob.id, bobRun.id)!.checks[0]!.observations[0]!.evidence[0]!;

    expect(w.store.getRunReport(w.bob.id, aliceRun.id)).toBeNull();
    expect(w.store.getRunReport(w.alice.id, bobRun.id)).toBeNull();
    expect(w.store.getRunReport(w.bob.id, bobRun.id)!.run.id).toBe(bobRun.id);
    expect(w.store.getEvidence(w.bob.id, aliceEvidence.id)).toBeNull();
    expect(w.store.getEvidence(w.alice.id, bobEvidence.id)).toBeNull();
    expect(w.store.getEvidence(w.alice.id, aliceEvidence.id)).toEqual(aliceEvidence);
    expect(w.store.getEvidence(w.bob.id, bobEvidence.id)).toEqual(bobEvidence);
  });

  it('denies other users', () => {
    const w = world();
    const run = w.store.createRun(newRunInput(w.aliceProject));
    expect(w.store.getRun(w.bob.id, run.id)).toBeNull();
    expect(w.store.listRuns(w.bob.id, w.aliceProject.id)).toEqual([]);
    expect(w.store.getRunReport(w.bob.id, run.id)).toBeNull();
    expect(w.store.getRun(w.alice.id, 'run_missing000000')).toBeNull();
    expect(w.store.getRunReport(w.alice.id, 'run_missing000000')).toBeNull();
  });
});

describe('run results', () => {
  it('stores results and returns a full report', () => {
    const w = world();
    const run = w.store.createRun(newRunInput(w.aliceProject));
    w.store.saveRunResults(run.id, sampleResults());
    const report = w.store.getRunReport(w.alice.id, run.id)!;
    expect(report.run).toEqual(run);
    expect(report.project).toEqual(w.aliceProject);
    expect(report.checks.map((c) => [c.checkId, c.checkVersion, c.position])).toEqual([
      ['session-cookie-flags', '1', 0],
      ['source-secrets', '2', 1],
      ['csp-header', '1', 2],
    ]);
    const [cookie, source, skipped] = report.checks;
    expect(cookie).toMatchObject({
      runId: run.id,
      projectId: w.aliceProject.id,
      kind: 'assertion',
      outcome: 'fail',
      summary: 'The session cookie is missing HttpOnly.',
      reason: null,
      durationMs: 1200,
    });
    expect(isId(cookie!.id, 'chk')).toBe(true);
    expect(cookie!.observations.map((o) => [o.key, o.position])).toEqual([
      ['cookie:session:httponly', 0],
      ['cookie:session:secure', 1],
    ]);
    const obs = cookie!.observations[0]!;
    expect(obs).toMatchObject({
      checkResultId: cookie!.id,
      runId: run.id,
      projectId: w.aliceProject.id,
      title: 'Session cookie lacks HttpOnly',
      status: 'violated',
      severity: 'high',
      expected: 'HttpOnly is set',
      observed: 'HttpOnly is not set',
      location: { type: 'scenario', scenario: 'synthetic-sign-in@1', step: 'login' },
      remediation: 'Set httpOnly: true on the session cookie.',
    });
    expect(isId(obs.id, 'obs')).toBe(true);
    expect(obs.evidence).toHaveLength(2);
    expect(obs.evidence[0]).toEqual({
      id: obs.evidence[0]!.id,
      observationId: obs.id,
      checkResultId: cookie!.id,
      runId: run.id,
      projectId: w.aliceProject.id,
      type: 'response_header',
      summary: 'Set-Cookie header',
      data: { header: 'set-cookie', value: 'session=[redacted]; Path=/', nested: { list: [1, true, null] } },
      redactions: ['cookie value (43 characters)'],
      position: 0,
    });
    expect(obs.evidence[1]).toMatchObject({ type: 'note', position: 1, data: {}, redactions: [] });
    expect(cookie!.observations[1]!.evidence).toEqual([]);
    expect(source!.observations[0]!.location).toEqual({ type: 'source', path: 'src/config.js', line_start: 12, line_end: null });
    expect(skipped).toMatchObject({ outcome: 'skipped', reason: 'The app did not start.', observations: [] });

    expect(w.store.getRunReportUnscoped(run.id)).toEqual(report);
    expect(w.store.getEvidence(w.alice.id, obs.evidence[0]!.id)).toEqual(obs.evidence[0]);
    expect(w.store.getEvidence(w.bob.id, obs.evidence[0]!.id)).toBeNull();
    expect(w.store.getEvidence(w.alice.id, 'evd_missing000000')).toBeNull();
  });

  it('replaces earlier results', () => {
    const w = world();
    const { run, observation, event } = runWithFinding(w);
    const oldEvidenceId = observation.evidence[0]!.id;
    const replacement = sampleResults().slice(2);
    w.store.saveRunResults(run.id, replacement);
    const report = w.store.getRunReport(w.alice.id, run.id)!;
    expect(report.checks).toHaveLength(1);
    expect(report.checks[0]).toMatchObject({ checkId: 'csp-header', position: 0 });
    expect(w.store.getEvidence(w.alice.id, oldEvidenceId)).toBeNull();
    const events = w.store.listFindingEventsForRun(w.alice.id, run.id);
    expect(events).toEqual([{ ...event, observationId: null }]);
    w.store.saveRunResults(run.id, []);
    expect(w.store.getRunReport(w.alice.id, run.id)!.checks).toEqual([]);
  });

  it('throws for an unknown run', () => {
    const { store } = memoryStore();
    expect(() => store.saveRunResults('run_missing000000', sampleResults())).toThrow(NotFoundError);
    expect(store.getRunReportUnscoped('run_missing000000')).toBeNull();
  });

  it('rolls back a failed save, keeping the earlier results', () => {
    const w = world();
    const run = w.store.createRun(newRunInput(w.aliceProject));
    w.store.saveRunResults(run.id, sampleResults());
    const before = w.store.getRunReport(w.alice.id, run.id);
    const broken = sampleResults();
    (broken[1] as { summary: unknown }).summary = undefined;
    expect(() => w.store.saveRunResults(run.id, broken)).toThrow();
    expect(w.store.getRunReport(w.alice.id, run.id)).toEqual(before);
  });
});

describe('findings', () => {
  it('inserts, updates and reads findings with events', () => {
    const w = world();
    const { run, finding, event, observation } = runWithFinding(w);
    expect(isId(finding.id, 'fnd')).toBe(true);
    expect(finding).toMatchObject({
      projectId: w.aliceProject.id,
      status: 'open',
      resolvedRunId: null,
      firstRunId: run.id,
      lastSeenRunId: run.id,
      createdAt: w.clock.now().toISOString(),
      updatedAt: w.clock.now().toISOString(),
    });
    expect(event).toMatchObject({ findingId: finding.id, runId: run.id, observationId: observation.id, type: 'opened', detail: 'First seen' });
    expect(isId(event.id, 'fev')).toBe(true);
    expect(w.store.findFinding(w.aliceProject.id, 'session-cookie-flags', observation.key)).toEqual(finding);
    expect(w.store.findFinding(w.aliceProject.id, 'session-cookie-flags', 'nope')).toBeNull();

    w.clock.advance(60_000);
    const run2 = w.store.createRun(newRunInput(w.aliceProject, { commitSha: SHA_B }));
    const updated = w.store.updateFinding(finding.id, { status: 'verified_fixed', resolvedRunId: run2.id });
    expect(updated).toEqual({ ...finding, status: 'verified_fixed', resolvedRunId: run2.id, updatedAt: w.clock.now().toISOString() });
    const reopened = w.store.updateFinding(finding.id, { status: 'open', resolvedRunId: null, lastSeenRunId: run2.id, lastSeenCommitSha: SHA_B });
    expect(reopened).toMatchObject({ status: 'open', resolvedRunId: null, lastSeenRunId: run2.id, lastSeenCommitSha: SHA_B, title: finding.title });
    w.clock.advance(1000);
    const event2 = w.store.addFindingEvent({
      findingId: finding.id,
      projectId: w.aliceProject.id,
      runId: run2.id,
      observationId: null,
      type: 'reopened',
      detail: 'Seen again',
    });
    expect(w.store.getFinding(w.alice.id, finding.id)).toEqual({ finding: reopened, events: [event, event2], dismissals: [] });
    expect(w.store.listFindingEventsForRun(w.alice.id, run2.id)).toEqual([event2]);
    expect(() => w.store.updateFinding('fnd_missing000000', { title: 'x' })).toThrow(NotFoundError);
  });

  it('enforces one finding per (project, check, key)', () => {
    const w = world();
    const { finding } = runWithFinding(w);
    expect(() =>
      w.store.insertFinding({
        projectId: finding.projectId,
        checkId: finding.checkId,
        key: finding.key,
        kind: 'failed_assertion',
        title: 'dup',
        severity: 'low',
        firstRunId: finding.firstRunId,
        lastSeenRunId: finding.lastSeenRunId,
        lastSeenCommitSha: SHA_A,
      }),
    ).toThrow(/UNIQUE/);
  });

  it('orders open first, then resolved, newest update first within each', () => {
    const w = world();
    const run = w.store.createRun(newRunInput(w.aliceProject));
    const make = (key: string) => {
      w.clock.advance(1000);
      return w.store.insertFinding({
        projectId: w.aliceProject.id,
        checkId: 'session-cookie-flags',
        key,
        kind: 'failed_assertion',
        title: key,
        severity: 'low',
        firstRunId: run.id,
        lastSeenRunId: run.id,
        lastSeenCommitSha: SHA_A,
      });
    };
    const f1 = make('k1');
    const f2 = make('k2');
    const f3 = make('k3');
    const f4 = make('k4');
    w.clock.advance(1000);
    w.store.updateFinding(f1.id, { status: 'verified_fixed', resolvedRunId: run.id });
    w.clock.advance(1000);
    w.store.updateFinding(f3.id, { status: 'no_longer_flagged', resolvedRunId: run.id });
    w.clock.advance(1000);
    w.store.updateFinding(f2.id, { title: 'k2 renamed' });
    const order = w.store.listFindings(w.alice.id, w.aliceProject.id).map((f) => f.key);
    expect(order).toEqual(['k2', 'k4', 'k3', 'k1']);
    expect(w.store.listFindingsForProject(w.aliceProject.id).map((f) => f.key)).toEqual(order);
    expect(w.store.listFindings(w.alice.id, w.aliceProject.id, { status: 'open' }).map((f) => f.id)).toEqual([f2.id, f4.id]);
    expect(w.store.listFindings(w.alice.id, w.aliceProject.id, { status: 'verified_fixed' }).map((f) => f.id)).toEqual([f1.id]);
  });

  it('denies other users', () => {
    const w = world();
    const { run, finding } = runWithFinding(w);
    expect(w.store.listFindings(w.bob.id, w.aliceProject.id)).toEqual([]);
    expect(w.store.getFinding(w.bob.id, finding.id)).toBeNull();
    expect(w.store.listFindingEventsForRun(w.bob.id, run.id)).toEqual([]);
    expect(w.store.listFindings(w.alice.id, w.aliceProject.id)).toHaveLength(1);
    expect(w.store.getFinding(w.alice.id, 'fnd_missing000000')).toBeNull();
  });

  it('lists findings across users in both directions', () => {
    const w = world();
    const { finding: aliceFinding } = runWithFinding(w);
    const bobRun = w.store.createRun(newRunInput(w.bobProject));
    const bobFinding = w.store.insertFinding({
      projectId: w.bobProject.id,
      checkId: 'session-cookie-flags',
      key: aliceFinding.key,
      kind: 'failed_assertion',
      title: 'Bob finding',
      severity: 'low',
      firstRunId: bobRun.id,
      lastSeenRunId: bobRun.id,
      lastSeenCommitSha: SHA_A,
    });
    expect(w.store.listFindings(w.bob.id, w.aliceProject.id)).toEqual([]);
    expect(w.store.listFindings(w.alice.id, w.bobProject.id)).toEqual([]);
    expect(w.store.listFindings(w.alice.id, w.bobProject.id, { status: 'open' })).toEqual([]);
    expect(w.store.listFindings(w.alice.id, w.aliceProject.id)).toEqual([aliceFinding]);
    expect(w.store.listFindings(w.bob.id, w.bobProject.id)).toEqual([bobFinding]);
    expect(w.store.getFinding(w.alice.id, bobFinding.id)).toBeNull();
  });

  it('refuses a finding whose runs belong to another project', () => {
    const w = world();
    const aliceRun = w.store.createRun(newRunInput(w.aliceProject));
    const bobRun = w.store.createRun(newRunInput(w.bobProject));
    const base = {
      projectId: w.aliceProject.id,
      checkId: 'session-cookie-flags',
      kind: 'failed_assertion' as const,
      title: 't',
      severity: 'low' as const,
      lastSeenCommitSha: SHA_A,
    };
    expect(() => w.store.insertFinding({ ...base, key: 'k1', firstRunId: bobRun.id, lastSeenRunId: aliceRun.id })).toThrow(/FOREIGN KEY/);
    expect(() => w.store.insertFinding({ ...base, key: 'k2', firstRunId: aliceRun.id, lastSeenRunId: bobRun.id })).toThrow(/FOREIGN KEY/);
    expect(w.store.listFindingsForProject(w.aliceProject.id)).toEqual([]);

    const finding = w.store.insertFinding({ ...base, key: 'k3', firstRunId: aliceRun.id, lastSeenRunId: aliceRun.id });
    expect(finding.resolvedRunId).toBeNull();
    expect(() => w.store.updateFinding(finding.id, { status: 'verified_fixed', resolvedRunId: bobRun.id })).toThrow(/FOREIGN KEY/);
    expect(() => w.store.updateFinding(finding.id, { lastSeenRunId: bobRun.id })).toThrow(/FOREIGN KEY/);
    expect(w.store.listFindingsForProject(w.aliceProject.id)).toEqual([finding]);
    const resolved = w.store.updateFinding(finding.id, { status: 'verified_fixed', resolvedRunId: aliceRun.id });
    expect(resolved.resolvedRunId).toBe(aliceRun.id);
    expect(w.store.updateFinding(finding.id, { status: 'open', resolvedRunId: null }).resolvedRunId).toBeNull();
  });

  it('refuses an event whose observation belongs to another project', () => {
    const w = world();
    const { run, finding } = runWithFinding(w);
    const bobRun = w.store.createRun(newRunInput(w.bobProject));
    w.store.saveRunResults(bobRun.id, sampleResults());
    const bobObservation = w.store.getRunReport(w.bob.id, bobRun.id)!.checks[0]!.observations[0]!;
    expect(() =>
      w.store.addFindingEvent({
        findingId: finding.id,
        projectId: w.aliceProject.id,
        runId: run.id,
        observationId: bobObservation.id,
        type: 'reopened',
        detail: '',
      }),
    ).toThrow(/another project/);
    expect(() =>
      w.store.addFindingEvent({
        findingId: finding.id,
        projectId: w.aliceProject.id,
        runId: run.id,
        observationId: 'obs_missing000000',
        type: 'reopened',
        detail: '',
      }),
    ).toThrow();
    expect(w.store.getFinding(w.alice.id, finding.id)!.events).toHaveLength(1);
  });

  it('keeps events and nulls their observation when run results are replaced', () => {
    const w = world();
    const { run, finding, event } = runWithFinding(w);
    expect(event.observationId).not.toBeNull();
    w.store.saveRunResults(run.id, sampleResults());
    const after = w.store.getFinding(w.alice.id, finding.id)!;
    expect(after.events).toEqual([{ ...event, observationId: null }]);
    const newObservation = w.store.getRunReport(w.alice.id, run.id)!.checks[0]!.observations[0]!;
    const linked = w.store.addFindingEvent({
      findingId: finding.id,
      projectId: w.aliceProject.id,
      runId: run.id,
      observationId: newObservation.id,
      type: 'reopened',
      detail: 'Seen again',
    });
    expect(linked.observationId).toBe(newObservation.id);
  });

  it('refuses an event whose run or finding belongs to another project', () => {
    const w = world();
    const { finding } = runWithFinding(w);
    const bobRun = w.store.createRun(newRunInput(w.bobProject));
    expect(() =>
      w.store.addFindingEvent({ findingId: finding.id, projectId: w.aliceProject.id, runId: bobRun.id, observationId: null, type: 'opened', detail: '' }),
    ).toThrow(/FOREIGN KEY/);
  });
});

describe('assistant messages and notes', () => {
  it('round-trips messages, scoped by user and project, with a limit', () => {
    const w = world();
    const contents = ['one', 'two', 'three', 'four'];
    const messages = contents.map((content, i) => {
      if (i !== 2) w.clock.advance(1000);
      return w.store.addAssistantMessage({
        userId: w.alice.id,
        projectId: w.aliceProject.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content,
        citations: i % 2 === 0 ? [] : [{ type: 'run', id: 'run_abcdefgh12345678' }],
        source: i % 2 === 0 ? 'user' : 'records',
      });
    });
    expect(isId(messages[0]!.id, 'msg')).toBe(true);
    expect(messages[1]).toMatchObject({ role: 'assistant', citations: [{ type: 'run', id: 'run_abcdefgh12345678' }], source: 'records' });
    w.store.addAssistantMessage({ userId: w.alice.id, projectId: w.aliceOtherProject.id, role: 'user', content: 'elsewhere', citations: [], source: 'user' });

    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id)).toEqual(messages);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id, { limit: 2 }).map((m) => m.content)).toEqual(['three', 'four']);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id, { limit: 3 }).map((m) => m.content)).toEqual(['two', 'three', 'four']);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id, { limit: 0 })).toEqual([]);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id, { limit: -1 })).toEqual([]);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceOtherProject.id).map((m) => m.content)).toEqual(['elsewhere']);
    expect(w.store.listAssistantMessages(w.bob.id, w.aliceProject.id)).toEqual([]);
    expect(w.store.listAssistantMessages(w.bob.id, w.bobProject.id)).toEqual([]);
  });

  it('refuses messages and notes in someone else\'s project', () => {
    const w = world();
    expect(() =>
      w.store.addAssistantMessage({ userId: w.bob.id, projectId: w.aliceProject.id, role: 'user', content: 'hi', citations: [], source: 'user' }),
    ).toThrow(NotFoundError);
    expect(() => w.store.addProjectNote({ userId: w.bob.id, projectId: w.aliceProject.id, body: 'x', author: 'user' })).toThrow(NotFoundError);
    expect(w.store.listAssistantMessages(w.alice.id, w.aliceProject.id)).toEqual([]);
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([]);
  });

  it('round-trips notes, scoped by user and project, and deletes only your own', () => {
    const w = world();
    const n1 = w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'first', author: 'user' });
    w.clock.advance(1000);
    const n2 = w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'second', author: 'assistant' });
    const other = w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceOtherProject.id, body: 'other', author: 'user' });
    const bobs = w.store.addProjectNote({ userId: w.bob.id, projectId: w.bobProject.id, body: 'bob', author: 'user' });
    expect(isId(n1.id, 'note')).toBe(true);
    expect(n1).toMatchObject({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'first', author: 'user', createdAt: '2026-12-19T12:00:00.000Z' });
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([n1, n2]);
    expect(w.store.listProjectNotes(w.alice.id, w.aliceOtherProject.id)).toEqual([other]);
    expect(w.store.listProjectNotes(w.bob.id, w.aliceProject.id)).toEqual([]);
    expect(w.store.listProjectNotes(w.alice.id, w.bobProject.id)).toEqual([]);

    expect(w.store.deleteProjectNote(w.bob.id, n1.id)).toBe(false);
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([n1, n2]);
    expect(w.store.deleteProjectNote(w.alice.id, n1.id)).toBe(true);
    expect(w.store.deleteProjectNote(w.alice.id, n1.id)).toBe(false);
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([n2]);
    expect(w.store.listProjectNotes(w.bob.id, w.bobProject.id)).toEqual([bobs]);
  });
});

describe('transactions', () => {
  it('commits and returns the value', () => {
    const w = world();
    const note = w.store.transaction(() => w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'kept', author: 'user' }));
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([note]);
  });

  it('rolls back and rethrows', () => {
    const w = world();
    const boom = new Error('boom');
    expect(() =>
      w.store.transaction(() => {
        w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'lost', author: 'user' });
        w.store.createRun(newRunInput(w.aliceProject));
        throw boom;
      }),
    ).toThrow(boom);
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([]);
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id)).toEqual([]);
  });

  it('nested calls join the outer transaction; an error escaping the inner one rolls back everything', () => {
    const w = world();
    expect(() =>
      w.store.transaction(() => {
        w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'outer', author: 'user' });
        w.store.transaction(() => {
          w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'inner', author: 'user' });
          throw new Error('inner failure');
        });
      }),
    ).toThrow('inner failure');
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([]);

    expect(() =>
      w.store.transaction(() => {
        w.store.transaction(() => w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'inner ok', author: 'user' }));
        throw new Error('outer failure');
      }),
    ).toThrow('outer failure');
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([]);

    const kept = w.store.transaction(() => {
      const outer = w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'outer kept', author: 'user' });
      expect(() =>
        w.store.transaction(() => {
          w.store.addProjectNote({ userId: w.alice.id, projectId: w.aliceProject.id, body: 'inner rolled back', author: 'user' });
          w.store.createRun(newRunInput(w.aliceProject));
          throw new Error('inner caught');
        }),
      ).toThrow('inner caught');
      return outer;
    });
    expect(w.store.listProjectNotes(w.alice.id, w.aliceProject.id)).toEqual([kept]);
    expect(w.store.listRuns(w.alice.id, w.aliceProject.id)).toEqual([]);

    const value = w.store.transaction(() => w.store.transaction(() => 7));
    expect(value).toBe(7);
  });
});

describe('file databases', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('persists records across close and reopen, in WAL mode with foreign keys on', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-db-'));
    dirs.push(dir);
    const path = join(dir, 'nested', 'deeper', 'store.sqlite');
    const clock = fixedClock();
    let store: Store = openStore({ path, clock });
    const user = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
    const project = store.createProject({ userId: user.id, mode: 'fixture', repoId: 1, repoFullName: 'demo/shop', installationId: null, defaultBranch: 'main' });
    const run = store.createRun(newRunInput(project));
    store.saveRunResults(run.id, sampleResults());
    const report = store.getRunReport(user.id, run.id);
    const note = store.addProjectNote({ userId: user.id, projectId: project.id, body: 'remember', author: 'user' });
    const message = store.addAssistantMessage({ userId: user.id, projectId: project.id, role: 'user', content: 'hi', citations: [], source: 'user' });
    store.close();
    store.close();

    const raw = new Database(path, { readonly: true });
    expect(raw.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    raw.close();

    store = openStore({ path, clock });
    expect(store.getUser(user.id)).toEqual(user);
    expect(store.getProject(user.id, project.id)).toEqual(project);
    expect(store.getRunReport(user.id, run.id)).toEqual(report);
    expect(store.listProjectNotes(user.id, project.id)).toEqual([note]);
    expect(store.listAssistantMessages(user.id, project.id)).toEqual([message]);
    expect(() => store.addProjectNote({ userId: 'usr_missing000000', projectId: project.id, body: 'x', author: 'user' })).toThrow(NotFoundError);
    store.close();
  });

  it('refuses a database from a newer schema version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bug-finder-db-'));
    dirs.push(dir);
    const path = join(dir, 'store.sqlite');
    const raw = new Database(path);
    raw.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    raw.close();
    expect(() => openStore({ path })).toThrow(/newer/);
  });
});

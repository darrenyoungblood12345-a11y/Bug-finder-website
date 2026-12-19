import { fixedClock } from '../../src/core/clock.ts';
import type { NewRun, Store } from '../../src/core/ports.ts';
import type { Project, User } from '../../src/core/types.ts';
import { openStore } from '../../src/db/index.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const SNAPSHOT = 'c'.repeat(64);

export function memoryStore() {
  const clock = fixedClock();
  const store = openStore({ path: ':memory:', clock });
  return { store, clock };
}

let keyCounter = 0;

export function newRunInput(project: Project, overrides: Partial<NewRun> = {}): NewRun {
  keyCounter += 1;
  return {
    projectId: project.id,
    userId: project.userId,
    mode: project.mode,
    commitSha: SHA_A,
    commitSummary: 'Fix the sign-in form',
    commitCommittedAt: '2026-12-18T10:00:00.000Z',
    checksRequested: [{ id: 'session-cookie-flags', version: '1' }],
    idempotencyKey: `idem-key-${String(keyCounter).padStart(8, '0')}`,
    snapshotId: SNAPSHOT,
    commitRelations: {},
    ...overrides,
  };
}

export interface World {
  store: Store;
  clock: ReturnType<typeof fixedClock>;
  alice: User;
  bob: User;
  aliceProject: Project;
  aliceOtherProject: Project;
  bobProject: Project;
}

export function world(): World {
  const { store, clock } = memoryStore();
  const alice = store.ensureFixtureUser({ login: 'alice', displayName: 'Alice' });
  const bob = store.ensureFixtureUser({ login: 'bob', displayName: 'Bob' });
  const base = { mode: 'fixture' as const, installationId: null, defaultBranch: 'main' };
  const aliceProject = store.createProject({ ...base, userId: alice.id, repoId: 1, repoFullName: 'demo/shop' });
  const aliceOtherProject = store.createProject({ ...base, userId: alice.id, repoId: 2, repoFullName: 'demo/blog' });
  const bobProject = store.createProject({ ...base, userId: bob.id, repoId: 1, repoFullName: 'demo/shop' });
  return { store, clock, alice, bob, aliceProject, aliceOtherProject, bobProject };
}

export function sampleResults(): CheckResultV1[] {
  return [
    {
      check: { id: 'session-cookie-flags', version: '1' },
      kind: 'assertion',
      outcome: 'fail',
      summary: 'The session cookie is missing HttpOnly.',
      reason: null,
      duration_ms: 1200,
      observations: [
        {
          key: 'cookie:session:httponly',
          title: 'Session cookie lacks HttpOnly',
          status: 'violated',
          severity: 'high',
          expected: 'HttpOnly is set',
          observed: 'HttpOnly is not set',
          location: { type: 'scenario', scenario: 'synthetic-sign-in@1', step: 'login' },
          remediation: 'Set httpOnly: true on the session cookie.',
          evidence: [
            {
              type: 'response_header',
              summary: 'Set-Cookie header',
              data: { header: 'set-cookie', value: 'session=[redacted]; Path=/', nested: { list: [1, true, null] } },
              redactions: ['cookie value (43 characters)'],
            },
            { type: 'note', summary: 'Second piece', data: {}, redactions: [] },
          ],
        },
        {
          key: 'cookie:session:secure',
          title: 'Session cookie has Secure',
          status: 'satisfied',
          severity: 'medium',
          expected: 'Secure is set',
          observed: 'Secure is set',
          location: { type: 'scenario', scenario: 'synthetic-sign-in@1', step: null },
          remediation: null,
          evidence: [],
        },
      ],
    },
    {
      check: { id: 'source-secrets', version: '2' },
      kind: 'source_review',
      outcome: 'flagged',
      summary: 'One suspicious constant.',
      reason: null,
      duration_ms: 300,
      observations: [
        {
          key: 'src/config.js:12',
          title: 'Hard-coded credential-like constant',
          status: 'suspected',
          severity: 'medium',
          expected: 'No credentials in source',
          observed: 'A constant looks like a credential',
          location: { type: 'source', path: 'src/config.js', line_start: 12, line_end: null },
          remediation: null,
          evidence: [{ type: 'source_excerpt', summary: 'Line 12', data: { text: 'const KEY = "[redacted]"' }, redactions: ['literal'] }],
        },
      ],
    },
    {
      check: { id: 'csp-header', version: '1' },
      kind: 'assertion',
      outcome: 'skipped',
      summary: 'Not run.',
      reason: 'The app did not start.',
      duration_ms: 0,
      observations: [],
    },
  ];
}

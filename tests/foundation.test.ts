import { describe, expect, it } from 'vitest';
import { checkResultSchema, jobRequestSchema } from '../src/lab/contract.ts';
import { loadAppConfig } from '../src/config.ts';
import { fixtureSnapshotId, resolveFixtureSnapshot, FIXTURE_REPOS } from '../fixtures/manifest.ts';

describe('foundation', () => {
  it('loads fixture config with no environment', () => {
    const config = loadAppConfig({});
    expect(config.mode).toBe('fixture');
    expect(config.model.contextTokens).toBe(1_048_576);
  });

  it('refuses a source review that claims a pass', () => {
    const result = checkResultSchema.safeParse({
      check: { id: 'cookie-flags-source', version: '1' },
      kind: 'source_review',
      outcome: 'pass',
      summary: 'ok',
      reason: null,
      observations: [],
      duration_ms: 1,
    });
    expect(result.success).toBe(false);
  });

  it('refuses a skipped check without a reason', () => {
    const result = checkResultSchema.safeParse({
      check: { id: 'session-cookie-httponly', version: '1' },
      kind: 'assertion',
      outcome: 'skipped',
      summary: 'skipped',
      reason: null,
      observations: [],
      duration_ms: 0,
    });
    expect(result.success).toBe(false);
  });

  it('refuses a job request with extra fields such as a command', () => {
    const repo = FIXTURE_REPOS[0]!;
    const commit = repo.commits[0]!;
    const base = {
      contract_version: '1',
      idempotency_key: 'abcdefghijklmnop',
      mode: 'fixture',
      subject: { user_ref: 'usr_0123456789abcdef', project_ref: 'prj_0123456789abcdef' },
      source: { repository: repo.fullName, commit_sha: commit.sha, snapshot_id: fixtureSnapshotId(repo.fullName, commit.sha) },
      checks: [{ id: 'session-cookie-httponly', version: '1' }],
      submitted_at: '2026-12-19T12:00:00.000Z',
    };
    expect(jobRequestSchema.safeParse(base).success).toBe(true);
    expect(jobRequestSchema.safeParse({ ...base, command: 'rm -rf /' }).success).toBe(false);
    expect(resolveFixtureSnapshot(base.source.snapshot_id)?.commit.sha).toBe(commit.sha);
  });
});

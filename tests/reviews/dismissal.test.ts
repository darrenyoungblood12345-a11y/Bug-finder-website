import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recordsLines } from '../../src/assistant/index.ts';
import { findingRecords, needsAttention } from '../../src/assistant/prompt.ts';
import { NotFoundError, ValidationError } from '../../src/core/errors.ts';
import type { DismissalReason, Finding } from '../../src/core/types.ts';
import { SCHEMA_VERSION, openStore } from '../../src/db/index.ts';
import { MIGRATIONS } from '../../src/db/schema.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { DismissalConflictError, MAX_DISMISSAL_NOTE, dismissFinding, restoreFinding, setAside } from '../../src/reviews/dismissal.ts';
import { earlierFindings } from '../../src/reviews/earlier.ts';
import { collectProjectExport, collectRunExport, projectExportMarkdown, runExportMarkdown } from '../../src/reviews/export.ts';
import { C1, C2, COOKIE, COOKIE_KEY, MODEL, SOURCE, SOURCE_KEY, cookieResult, eventsOf, scriptedLab, service, sourceResult, token, world } from './helpers.ts';

const NOW = '2026-12-20T09:00:00.000Z';
const SITE = { baseUrl: 'https://bugs.example' };

function setup() {
  const w = world();
  const lab = scriptedLab();
  return { w, lab, reviews: service(w, lab) };
}
type Ctx = ReturnType<typeof setup>;

async function review(ctx: Ctx, commitSha: string, results: CheckResultV1[]) {
  ctx.w.clock.advance(60_000);
  ctx.lab.nextResults = results;
  const { run } = await ctx.reviews.startReview(ctx.w.alex, ctx.w.shop.id, { commitSha, checks: results.map((r) => r.check), requestToken: token() });
  const synced = (await ctx.reviews.syncRun(ctx.w.alex.id, run.id))!;
  ctx.w.clock.advance(60_000);
  return synced;
}

const cookie = ({ w }: Ctx): Finding => w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)!;
const source = ({ w }: Ctx): Finding => w.store.findFinding(w.shop.id, SOURCE.id, SOURCE_KEY)!;
const mark = ({ w }: Ctx, f: Finding, reason: DismissalReason, note = '') => dismissFinding(w.store, w.alex.id, f.id, { reason, note });
const open = ({ w }: Ctx) => w.store.listFindings(w.alex.id, w.shop.id, { status: 'open' }).map((f) => f.id);

describe('marking a finding as not a problem', () => {
  it('takes it out of the open ones and changes neither its status nor its history of events', async () => {
    const ctx = setup();
    await review(ctx, C1, [cookieResult('fail'), sourceResult('flagged')]);
    const events = eventsOf(ctx.w.store, ctx.w.alex.id, source(ctx).id);
    mark(ctx, source(ctx), 'wrong', '  the option is set in lib/cookies.js\r\nsee there  ');
    expect(source(ctx)).toMatchObject({ status: 'open', dismissal: { reason: 'wrong', note: 'the option is set in lib/cookies.js\nsee there' } });
    expect(open(ctx)).toEqual([cookie(ctx).id]);
    expect(eventsOf(ctx.w.store, ctx.w.alex.id, source(ctx).id)).toEqual(events);
    // Unresolved ones first, then the marked one.
    expect(ctx.w.store.listFindings(ctx.w.alex.id, ctx.w.shop.id).map((f) => f.id)).toEqual([cookie(ctx).id, source(ctx).id]);

    restoreFinding(ctx.w.store, ctx.w.alex.id, source(ctx).id);
    expect(source(ctx).dismissal).toBeNull();
    expect(open(ctx)).toHaveLength(2);
    expect(ctx.w.store.getFinding(ctx.w.alex.id, source(ctx).id)!.dismissals).toMatchObject([{ reason: 'wrong', endedBy: 'user' }]);
  });

  it('refuses what is not a reason, a long note, a second reason, and a resolved finding', async () => {
    const ctx = setup();
    await review(ctx, C1, [cookieResult('fail')]);
    const f = cookie(ctx);
    const ask = (reason: unknown, note: unknown = '') => () => dismissFinding(ctx.w.store, ctx.w.alex.id, f.id, { reason, note });
    expect(ask(undefined)).toThrow(ValidationError);
    expect(ask('because')).toThrow(ValidationError);
    expect(ask(['wrong'])).toThrow(ValidationError);
    expect(ask('wrong', ['a', 'b'])).toThrow(ValidationError);
    expect(ask('wrong', 'x'.repeat(MAX_DISMISSAL_NOTE + 1))).toThrow(ValidationError);
    expect(cookie(ctx).dismissal).toBeNull();
    // A line break counts as one character, as in the form.
    ask('accepted', 'x\r\n'.repeat(MAX_DISMISSAL_NOTE / 2).slice(0, -2))();
    restoreFinding(ctx.w.store, ctx.w.alex.id, f.id);

    ask('accepted', 'demo')();
    ask('accepted', 'demo')(); // The same form sent twice.
    expect(ask('wrong', 'demo')).toThrow(DismissalConflictError);
    expect(ctx.w.store.getFinding(ctx.w.alex.id, f.id)!.dismissals).toHaveLength(2);
    restoreFinding(ctx.w.store, ctx.w.alex.id, f.id);

    await review(ctx, C2, [cookieResult('pass')]);
    expect(cookie(ctx).status).toBe('verified_fixed');
    expect(ask('wrong')).toThrow(DismissalConflictError);
  });

  it("is for the finding's owner only", async () => {
    const ctx = setup();
    await review(ctx, C1, [cookieResult('fail')]);
    const f = cookie(ctx);
    expect(() => dismissFinding(ctx.w.store, ctx.w.blake.id, f.id, { reason: 'wrong', note: '' })).toThrow(NotFoundError);
    mark(ctx, f, 'wrong');
    expect(() => restoreFinding(ctx.w.store, ctx.w.blake.id, f.id)).toThrow(NotFoundError);
    expect(cookie(ctx).dismissal).not.toBeNull();
  });
});

describe('a marked finding in later reviews', () => {
  it.each(['wrong', 'accepted'] as const)('stays marked as "%s" when it is reported again, and what was seen is recorded', async (reason) => {
    const ctx = setup();
    await review(ctx, C1, [sourceResult('flagged')]);
    mark(ctx, source(ctx), reason);
    const second = await review(ctx, C2, [sourceResult('flagged')]);
    expect(source(ctx)).toMatchObject({ status: 'open', lastSeenRunId: second.id, dismissal: { reason } });
    expect(eventsOf(ctx.w.store, ctx.w.alex.id, source(ctx).id).map((e) => e.type)).toEqual(['opened', 'observed_again']);
    expect(open(ctx)).toEqual([]);
  });

  it('comes back when it was marked as gone and a review of another commit reports it, but not on the same commit', async () => {
    const ctx = setup();
    await review(ctx, C1, [sourceResult('flagged')]);
    mark(ctx, source(ctx), 'outdated', 'removed');
    await review(ctx, C1, [sourceResult('flagged')]);
    expect(source(ctx).dismissal).toMatchObject({ reason: 'outdated' });
    await review(ctx, C2, [sourceResult('flagged')]);
    expect(source(ctx).dismissal).toBeNull();
    expect(open(ctx)).toEqual([source(ctx).id]);
    const record = ctx.w.store.getFinding(ctx.w.alex.id, source(ctx).id)!;
    expect(record.dismissals).toMatchObject([{ reason: 'outdated', note: 'removed', endedBy: 'seen_again', endedAt: record.events.at(-1)!.createdAt }]);
  });

  it('is still resolved by evidence, and is not marked and resolved in the counts', async () => {
    const ctx = setup();
    await review(ctx, C1, [cookieResult('fail')]);
    mark(ctx, cookie(ctx), 'wrong');
    await review(ctx, C2, [cookieResult('pass')]);
    expect(cookie(ctx).status).toBe('verified_fixed');
    expect(setAside(cookie(ctx))).toBeNull();
    expect(ctx.w.store.listFindings(ctx.w.alex.id, ctx.w.shop.id, { status: 'verified_fixed' })).toHaveLength(1);
  });

  it('is still sent to the lab, so that it is not opened again as another finding, but after the open ones', async () => {
    const ctx = setup();
    const at = (line: number): CheckResultV1['observations'][number] => ({
      key: `model:server.js:${line}`,
      title: `Concern ${line}`,
      status: 'suspected',
      severity: 'medium',
      expected: 'x',
      observed: 'y',
      location: { type: 'source', path: 'server.js', line_start: line, line_end: null },
      remediation: null,
      evidence: [{ type: 'source_excerpt', summary: `line ${line}`, data: { path: 'server.js', line, text: `call(${line});` }, redactions: [] }],
    });
    const lines = [1, 2, 3, 4, 5, 6];
    await review(ctx, C1, [{ check: MODEL, kind: 'source_review', outcome: 'flagged', summary: 's', reason: null, observations: lines.map(at), duration_ms: 1 }]);
    for (const line of [1, 2]) mark(ctx, ctx.w.store.findFinding(ctx.w.shop.id, MODEL.id, `model:server.js:${line}`)!, 'wrong');
    for (const turn of ['a', 'b', 'c', 'd']) {
      const named = earlierFindings(ctx.w.store, ctx.w.shop.id, [MODEL], turn);
      expect(named).toHaveLength(6);
      expect(named.slice(4).map((e) => e.line).sort()).toEqual([1, 2]);
      // Not as a resolved one: the model is asked about it, so it can still close.
      expect(named.every((e) => e.resolved === undefined)).toBe(true);
    }
  });
});

describe('a marked finding in exports and answers', () => {
  it('is listed after the open ones and counted apart, with the reason', async () => {
    const ctx = setup();
    const run = await review(ctx, C1, [cookieResult('fail'), sourceResult('flagged')]);
    mark(ctx, cookie(ctx), 'accepted', 'demo # not a heading\n[link](x)');
    const runText = runExportMarkdown(collectRunExport(ctx.w.store, ctx.w.alex.id, run.id, NOW)!, SITE);
    const projectText = projectExportMarkdown(collectProjectExport(ctx.w.store, ctx.w.alex.id, ctx.w.shop.id, NOW)!, SITE);
    expect(runText).toContain('2 (1 high, 1 medium), 1 of them open now');
    expect(runText).toContain("**Marked by the project's owner as not a problem:** 1; that is their judgement, and no check has shown a fix");
    expect(projectText).toContain("2: 1 open (1 medium), 0 verification required, 1 marked by the project's owner as not a problem, 0 verified fixed");
    for (const text of [runText, projectText]) {
      expect(text.indexOf('### Bug 1: Cookie set without HttpOnly')).toBeGreaterThan(0);
      expect(text).toContain(`Open. Marked by the project's owner as not a problem: It is true, but fine here ("demo \\# not a heading \\[link\\](x)"), marked `);
      expect(text).toContain("**Marked as not a problem by the project's owner**");
    }
  });

  it('is not counted as open by the assistant, which says who set it aside', async () => {
    const ctx = setup();
    await review(ctx, C1, [cookieResult('fail'), sourceResult('flagged')]);
    mark(ctx, source(ctx), 'wrong', 'set elsewhere');
    const answer = (question: string) => recordsLines(ctx.w.store, ctx.reviews, ctx.w.alex.id, ctx.w.shop.id, question).map((l) => l.text);
    const listed = answer('Which findings are open?');
    expect(listed[0]).toContain('There is 1 open finding');
    expect(listed.at(-1)).toContain(`You marked finding [${source(ctx).id}] as not a problem`);
    expect(listed.at(-1)).toContain('Your reason: The finding is wrong ("set elsewhere"). No check has shown that it is fixed.');
    expect(answer('Tell me about this project').join('\n')).toContain('Findings: 1 open, 1 marked by you as not a problem, 0 resolved.');

    const records = findingRecords(ctx.w.store, ctx.w.alex.id, ctx.w.shop.id);
    expect(records.filter(needsAttention).map((r) => r.id)).toEqual([cookie(ctx).id]);
    expect(records.find((r) => r.id === source(ctx).id)).toMatchObject({ status: 'open', markedNotAProblem: { reason: 'The finding is wrong', note: 'set elsewhere' } });
  });
});

describe('the database', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

  it('is upgraded with the findings it has, none of them marked', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-dismissal-'));
    dirs.push(dir);
    const file = path.join(dir, 'app.db');
    const before = MIGRATIONS.findIndex((sql) => sql.includes('CREATE TABLE finding_dismissals'));
    const raw = new Database(file);
    raw.pragma('foreign_keys = OFF');
    for (const sql of MIGRATIONS.slice(0, before)) raw.exec(sql);
    raw.pragma(`user_version = ${before}`);
    raw.exec(`
      INSERT INTO users (id, github_user_id, login, display_name, is_fixture, created_at) VALUES ('usr_00000001', NULL, 'alice', 'Alice', 1, '${NOW}');
      INSERT INTO projects (id, user_id, mode, repo_id, repo_full_name, default_branch, access_state, created_at) VALUES ('prj_00000001', 'usr_00000001', 'fixture', 1, 'demo/shop', 'main', 'ok', '${NOW}');
      INSERT INTO runs (id, project_id, user_id, mode, commit_sha, commit_summary, checks_requested, idempotency_key, snapshot_id, state, attempt, commit_relations, reconciled, created_at)
        VALUES ('run_00000001', 'prj_00000001', 'usr_00000001', 'fixture', '${C1}', 'x', '[]', 'key', 'snap', 'complete', 1, '{}', 1, '${NOW}');
      INSERT INTO findings VALUES ('fnd_00000001', 'prj_00000001', 'cookie-flags-source', 'k', 'source_suspicion', 'T', 'low', 'open', 'run_00000001', 'run_00000001', '${C1}', NULL, '${NOW}', '${NOW}');`);
    raw.close();
    const store = openStore({ path: file });
    expect(store.getFinding('usr_00000001', 'fnd_00000001')).toMatchObject({ finding: { status: 'open', dismissal: null }, dismissals: [] });
    dismissFinding(store, 'usr_00000001', 'fnd_00000001', { reason: 'wrong', note: '' });
    store.close();
    const again = openStore({ path: file });
    expect(again.getFinding('usr_00000001', 'fnd_00000001')!.finding.dismissal).toMatchObject({ reason: 'wrong', note: '' });
    again.close();
    const upgraded = new Database(file, { readonly: true });
    expect(upgraded.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    upgraded.close();
  });
});

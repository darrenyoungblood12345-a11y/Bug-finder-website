import { describe, expect, it } from 'vitest';
import type { ArchiveFileState, Store } from '../../src/core/ports.ts';
import type { Finding, Run } from '../../src/core/types.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { collectRunExport, runExportMarkdown } from '../../src/reviews/export.ts';
import { C1, C2, C3, COOKIE, COOKIE_KEY, SOURCE, SOURCE_KEY, cookieResult, eventsOf, scriptedLab, service, sourceResult, token, world } from './helpers.ts';

/*
 * What a finding needs to be asked of GitHub: how commits relate, and whether an archive held a
 * file. An answer that comes late, or evidence that comes meanwhile, must not leave a finding
 * with a status that only a later review would put right.
 */

const MINUTE = 60_000;

function setup() {
  const w = world();
  const lab = scriptedLab();
  const reviews = service(w, lab);
  return {
    w,
    lab,
    reviews,
    async review(sha: string, result: CheckResultV1): Promise<Run> {
      w.clock.advance(1000);
      lab.nextResults = [result];
      const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: sha, checks: [result.check], requestToken: token() });
      return (await reviews.syncRun(w.alex.id, run.id))!;
    },
    cookie: (): Finding => w.store.findFinding(w.shop.id, COOKIE.id, COOKIE_KEY)!,
    source: (): Finding => w.store.findFinding(w.shop.id, SOURCE.id, SOURCE_KEY)!,
    events: (finding: Finding) => eventsOf(w.store, w.alex.id, finding.id),
  };
}

describe('two website processes that store overlapping reviews', () => {
  it('the second one sees the first, also when that is stored after the last question was asked', async () => {
    const { w, reviews, lab, cookie } = setup();
    const start = async (sha: string, result: CheckResultV1): Promise<Run> => {
      lab.nextResults = [result];
      return (await reviews.startReview(w.alex, w.shop.id, { commitSha: sha, checks: [COOKIE], requestToken: token() })).run;
    };
    w.github.failCompare = true; // neither knows of the other when it starts
    const failing = await start(C1, cookieResult('fail'));
    const passing = await start(C2, cookieResult('pass'));
    w.github.failCompare = false;

    // Stands in for the other process: its transaction ends right before the one of this process begins.
    const { transaction } = w.store;
    let stored = false;
    w.store.transaction = (fn, options) => {
      if (!stored) {
        stored = true;
        storeFailure(w.store, failing);
      }
      return transaction(fn, options);
    };
    await reviews.syncRun(w.alex.id, passing.id);
    expect(stored).toBe(true);
    expect(cookie()).toMatchObject({ status: 'verified_fixed', resolvedRunId: passing.id });
  });
});

/** A failed run as another process stores it, with the finding it opens. */
function storeFailure(store: Store, run: Run): void {
  const result = cookieResult('fail');
  store.saveRunResults(run.id, [result]);
  store.updateRun(run.id, { state: 'complete', reconciled: true });
  const { key, title, severity } = result.observations[0]!;
  store.insertFinding({ projectId: run.projectId, checkId: result.check.id, key, kind: 'failed_assertion', title, severity, firstRunId: run.id, lastSeenRunId: run.id, lastSeenCommitSha: run.commitSha });
}

describe('a question GitHub did not answer', () => {
  it('is asked again later, and the finding follows the answer without another review', async () => {
    const { w, reviews, review, cookie, events } = setup();
    await review(C1, cookieResult('fail'));
    w.github.failCompare = true;
    const passed = await review(C2, cookieResult('pass'));
    expect(cookie().status).toBe('open');

    const asked = w.github.calls.compareCommits;
    await reviews.catchUp!();
    expect(w.github.calls.compareCommits).toBe(asked); // not before its time

    w.github.failCompare = false;
    w.clock.advance(6 * MINUTE);
    await reviews.catchUp!();
    expect(cookie()).toMatchObject({ status: 'verified_fixed', resolvedRunId: passed.id });
    expect(events(cookie()).map((e) => e.type)).toEqual(['opened', 'passed_unrelated_commit', 'verified_fixed']);

    const settled = w.github.calls.compareCommits;
    w.clock.advance(48 * 60 * MINUTE);
    await reviews.catchUp!();
    expect(w.github.calls.compareCommits).toBe(settled); // nothing is left to ask
  });

  it('is asked by the next process of the site', async () => {
    const { w, review, cookie } = setup();
    await review(C1, cookieResult('fail'));
    w.github.failCompare = true;
    const passed = await review(C2, cookieResult('pass'));
    w.github.failCompare = false;
    await service(w, scriptedLab()).catchUp!();
    expect(cookie()).toMatchObject({ status: 'verified_fixed', resolvedRunId: passed.id });
  });

  it('waits longer each time, and never makes the caller fail', async () => {
    const { w, reviews, review } = setup();
    await review(C1, cookieResult('fail'));
    w.github.failCompare = true;
    await review(C2, cookieResult('pass'));
    let asked = w.github.calls.compareCommits;
    const waits: number[] = [];
    let waited = 0;
    for (let i = 0; i < 80; i++) {
      w.clock.advance(MINUTE);
      waited += 1;
      await reviews.catchUp!();
      if (w.github.calls.compareCommits === asked) continue;
      asked = w.github.calls.compareCommits;
      waits.push(waited);
      waited = 0;
    }
    expect(waits).toEqual([5, 5, 10, 20, 40]);
    w.github.checkRepoAccess = async () => {
      throw new Error('no access');
    };
    w.clock.advance(24 * 60 * MINUTE);
    await expect(reviews.catchUp!()).resolves.toBeUndefined();
  });
});

describe('a source review that does not mention a file its archive may not have had', () => {
  const complete: CheckResultV1 = { ...sourceResult('nothing_flagged'), coverage: { complete: true, unreviewed_paths: [], indeterminate: false } };

  function withArchive(answer: ArchiveFileState | (() => Promise<never>)) {
    const ctx = setup();
    const asked: Array<{ sha: string; paths: string[] }> = [];
    const github = ctx.w.github;
    const set = (next: ArchiveFileState | (() => Promise<never>)) => {
      github.filesInArchive = async (_userId, _repo, sha, paths) => {
        asked.push({ sha, paths });
        return typeof next === 'string' ? new Map(paths.map((p) => [p, next])) : next();
      };
    };
    set(answer);
    return { ...ctx, asked, answer: set };
  }

  it('leaves the finding open when the archive leaves the file out, and says so wherever the review is read', async () => {
    const { w, reviews, review, source, events, asked } = withArchive('left_out');
    const flagged = await review(C1, sourceResult('flagged'));
    expect(asked).toEqual([]); // nothing would be closed
    const silent = await review(C2, complete);
    expect(asked).toEqual([{ sha: C2, paths: ['server.js'] }]);
    expect(source()).toMatchObject({ status: 'open', resolvedRunId: null });
    expect(events(source()).map((e) => e.type)).toEqual(['opened', 'not_evaluated']);
    expect(events(source()).at(-1)!.detail).toContain('the archive it read may have been made without server.js (export-ignore in .gitattributes, or a submodule)');
    expect(w.store.getRunReport(w.alex.id, silent.id)!.checks[0]!.coverage).toEqual({ complete: false, unreviewed_paths: ['server.js'], indeterminate: false });
    expect(reviews.compareRuns(w.alex.id, flagged.id, silent.id)!.checks[0]!.observations[0]!.change).toBe('not_evaluated');

    await review(C3, complete);
    expect(source().status).toBe('open');
  });

  it.each(['deleted', 'in_archive'] as const)('closes the finding when the file is %s', async (state) => {
    const { review, source, asked, reviews, w } = withArchive(state);
    await review(C1, sourceResult('flagged'));
    const silent = await review(C2, complete);
    expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: silent.id });
    w.clock.advance(60 * MINUTE);
    await reviews.catchUp!();
    await review(C3, complete);
    expect(asked).toHaveLength(1); // the answer is kept
  });

  it('leaves the finding open while GitHub cannot say, and closes it with the answer', async () => {
    const { w, reviews, review, source, events, answer } = withArchive(async () => {
      throw new Error('unavailable');
    });
    await review(C1, sourceResult('flagged'));
    const silent = await review(C2, complete);
    expect(source().status).toBe('open');
    expect(events(source()).at(-1)!.detail).toContain('GitHub could not say yet whether the archive it read had server.js');
    answer('in_archive');
    w.clock.advance(6 * MINUTE);
    await reviews.catchUp!();
    expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: silent.id });
  });

  it('is asked about for a finding that an earlier version closed, and has it verified again when the file was left out', async () => {
    const { w, reviews, review, source, events, asked } = withArchive('left_out');
    const ask = w.github.filesInArchive;
    delete w.github.filesInArchive;
    await review(C1, sourceResult('flagged'));
    const silent = await review(C2, complete);
    expect(source().status).toBe('no_longer_flagged');
    w.github.filesInArchive = ask;
    await reviews.catchUp!();
    expect(asked).toHaveLength(1);
    expect(source()).toMatchObject({ status: 'verification_required', resolvedRunId: null });
    expect(events(source()).at(-1)).toMatchObject({ type: 'verification_withdrawn', runId: silent.id, detail: expect.stringContaining('may have been made without server.js') });
  });

  it.each<[string, ArchiveFileState | (() => Promise<never>), string]>([
    ['left the file out', 'left_out', 'may have been made without server.js'],
    ['cannot be asked about', async () => { throw new Error('rate limit'); }, 'GitHub could not say yet'],
  ])('is not named for a fix in the place of another one whose archive %s, before the same was asked about it', async (_name, state, why) => {
    const { w, reviews, review, source, events, asked } = withArchive(state);
    const ask = w.github.filesInArchive;
    delete w.github.filesInArchive;
    await review(C1, sourceResult('flagged'));
    const first = await review(C2, complete);
    for (const sha of [C3, C3, C3]) await review(sha, complete);
    w.github.filesInArchive = ask;
    await reviews.catchUp!();
    expect(asked.map((a) => a.sha)).toEqual([C2, C3]);
    expect(source()).toMatchObject({ status: 'verification_required', resolvedRunId: null });
    expect(events(source()).map((e) => e.type)).toEqual(['opened', 'no_longer_flagged', 'verification_withdrawn']);
    expect(events(source()).at(-1)).toMatchObject({ runId: first.id, detail: expect.stringContaining(why) });
  });

  it('is asked about when a late result of an older commit makes it the one that would settle the finding', async () => {
    const { w, review, source, events, asked } = withArchive('in_archive');
    const ask = w.github.filesInArchive!;
    w.github.filesInArchive = async (userId, repo, sha, paths) => (await ask(userId, repo, sha, paths), new Map(paths.map((p) => [p, sha === C3 ? 'left_out' : 'in_archive'])));
    const side = 'd'.repeat(40); // C3 merged it, C2 does not have it
    w.github.getCommit = async (_userId, _repo, sha) => ({ sha, summary: 'x', authorName: 'x', committedAt: w.clock.now().toISOString() });
    for (const [pair, relation] of [[`${side}>${C3}`, 'ahead'], [`${C3}>${side}`, 'behind'], [`${side}>${C2}`, 'diverged'], [`${C2}>${side}`, 'diverged'], [`${side}>${C1}`, 'diverged'], [`${C1}>${side}`, 'diverged']] as const) {
      w.github.relationOverrides.set(pair, relation);
    }
    await review(C1, sourceResult('flagged'));
    const closed = await review(C2, complete);
    await review(C3, complete);
    expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: closed.id });
    expect(asked.map((a) => a.sha)).toEqual([C2]);
    await review(side, sourceResult('flagged'));
    expect(asked.map((a) => a.sha)).toEqual([C2, C3]);
    expect(source()).toMatchObject({ status: 'open', resolvedRunId: null });
    expect(events(source()).map((e) => e.type)).toEqual(['opened', 'no_longer_flagged', 'reopened']);
  });

  it('is asked about although a poll found the finding resolved while the review was being recorded', async () => {
    const { w, lab, reviews, review, source, events, asked } = withArchive('left_out');
    await review(C1, sourceResult('flagged'));
    w.github.failCompare = true;
    await review(C2, complete);
    lab.nextResults = [sourceResult('skipped')];
    const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: C3, checks: [SOURCE], requestToken: token() });
    w.github.failCompare = false;
    const put = w.store.putCommitRelation;
    w.store.putCommitRelation = (...relation) => {
      put(...relation);
      reviews.settleFindings!();
    };
    await reviews.syncRun(w.alex.id, run.id);
    expect(asked.map((a) => a.sha)).toEqual([C2]);
    expect(source()).toMatchObject({ status: 'open', resolvedRunId: null });
    expect(events(source()).map((e) => e.type)).not.toContain('no_longer_flagged');
  });

  // Regression: whoever opened the report while GitHub was being asked had the finding closed, and
  // the page, the export and the list said "no longer flagged" until the answer took it back.
  describe('regression: a page that is opened before GitHub answered', () => {
    /** A flagged file, a later review that does not mention it, and the relation that makes this one count, stored after both. */
    async function late(answer: ArchiveFileState | (() => Promise<never>)) {
      const ctx = withArchive(answer);
      const flagged = await ctx.review(C1, sourceResult('flagged'));
      ctx.w.github.failCompare = true;
      const silent = await ctx.review(C2, complete);
      ctx.w.github.failCompare = false;
      ctx.w.store.putCommitRelation(ctx.w.shop.id, C1, C2, 'ahead');
      return { ...ctx, flagged, silent };
    }

    it.each([['the user opens a page', { userId: 'alex' }], ['the site polls', {}]])('closes nothing when %s', async (_name, options) => {
      const { w, reviews, source, events, asked, flagged, silent } = await late('left_out');
      reviews.settleFindings!('userId' in options ? { userId: w.alex.id } : {});
      expect(asked).toEqual([]);
      expect(source()).toMatchObject({ status: 'open', resolvedRunId: null });
      expect(events(source()).map((e) => e.type)).toEqual(['opened', 'passed_unrelated_commit']);
      expect(reviews.compareRuns(w.alex.id, flagged.id, silent.id)!.checks[0]!.observations[0]!.change).toBe('not_flagged_finding_open');
      expect(runExportMarkdown(collectRunExport(w.store, w.alex.id, flagged.id, '2026-01-01T00:00:00Z')!, { baseUrl: 'https://bugs.example', syncFailed: false })).not.toMatch(/State now:\S* No longer flagged/i);

      // The answer: the archive never had the file, so the review closes nothing.
      await reviews.catchUp!();
      expect(asked).toEqual([{ sha: C2, paths: ['server.js'] }]);
      expect(source()).toMatchObject({ status: 'open', resolvedRunId: null });
      expect(events(source()).map((e) => e.type)).toEqual(['opened', 'passed_unrelated_commit']);
    });

    it('has the question asked at the next turn, however long the project was to wait, and closes with the answer', async () => {
      const { w, reviews, review, source, silent, asked } = await late('in_archive');
      reviews.settleFindings!();
      await reviews.catchUp!();
      expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: silent.id });
      asked.length = 0;
      const path = 'late.js';
      const other = sourceResult('flagged');
      other.observations = [{ ...other.observations[0]!, key: `${path}:1:cookie`, location: { type: 'source', path, line_start: 1, line_end: null } }];
      const D1 = 'd'.repeat(40);
      const D2 = 'e'.repeat(40);
      w.github.getCommit = async (_userId, _repo, sha) => ({ sha, summary: 'x', authorName: 'x', committedAt: w.clock.now().toISOString() });
      w.github.failCompare = true;
      await review(D1, other);
      const later = await review(D2, complete);
      // GitHub does not answer, so the project waits for hours by now.
      for (let i = 0; i < 6; i++) {
        w.clock.advance(3 * 60 * MINUTE);
        await reviews.catchUp!();
      }
      w.store.putCommitRelation(w.shop.id, D1, D2, 'ahead');
      const finding = () => w.store.findFinding(w.shop.id, SOURCE.id, `${path}:1:cookie`)!;
      reviews.settleFindings!();
      expect(finding().status).toBe('open');
      expect(asked).toEqual([]);
      await reviews.catchUp!();
      expect(asked).toEqual([{ sha: D2, paths: [path] }]);
      expect(finding()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: later.id });
    });

    it('keeps a finding closed whose review was asked about, when an earlier one turns out to qualify too', async () => {
      const { w, reviews, review, source, events } = withArchive('in_archive');
      await review(C1, sourceResult('flagged'));
      const failing = w.github.compareCommits;
      w.github.compareCommits = async (userId, repo, base, head) => {
        if (base === C2 || head === C2) throw new Error('unavailable');
        return failing.call(w.github, userId, repo, base, head);
      };
      const early = await review(C2, complete);
      const late = await review(C3, complete);
      expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: late.id });
      w.store.putCommitRelation(w.shop.id, C1, C2, 'ahead');
      reviews.settleFindings!();
      expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: late.id });
      w.clock.advance(6 * MINUTE);
      await reviews.catchUp!();
      expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: early.id });
      expect(events(source()).filter((e) => e.type === 'verification_withdrawn')).toEqual([]);
    });

    it('does not wait where no archive can be asked about', async () => {
      const { w, reviews, source, silent } = await late('in_archive');
      delete w.github.filesInArchive;
      reviews.settleFindings!();
      expect(source()).toMatchObject({ status: 'no_longer_flagged', resolvedRunId: silent.id });
    });
  });

  it('is asked about in turn when there are many, without longer waits as long as GitHub answers', async () => {
    const { w, reviews, review, asked } = withArchive('in_archive');
    const ask = w.github.filesInArchive;
    delete w.github.filesInArchive;
    const many = sourceResult('flagged');
    many.observations = Array.from({ length: 330 }, (_, i) => ({ ...many.observations[0]!, key: `f${i}.js:1:cookie`, location: { type: 'source' as const, path: `f${i}.js`, line_start: 1, line_end: null } }));
    await review(C1, many);
    await review(C2, complete);
    w.github.filesInArchive = ask;
    const waits: number[] = [];
    let waited = 0;
    for (let minute = 0; minute <= 60; minute++) {
      const before = asked.length;
      await reviews.catchUp!();
      if (asked.length > before) {
        waits.push(waited);
        waited = 0;
      }
      w.clock.advance(MINUTE);
      waited += 1;
    }
    expect(waits).toEqual([0, 5, 5, 5, 5, 5]);
    expect(new Set(asked.flatMap((a) => a.paths)).size).toBe(330);
  });

  it('closes nothing when the repository cannot be asked about any more', async () => {
    const { w, lab, reviews, review, source } = withArchive('in_archive');
    await review(C1, sourceResult('flagged'));
    lab.nextResults = [complete];
    const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: C2, checks: [SOURCE], requestToken: token() });
    w.github.revoked = true;
    await reviews.syncRun(w.alex.id, run.id);
    expect(w.store.getRunUnscoped(run.id)!.state).toBe('complete');
    expect(source().status).toBe('open');
  });

  it('cannot be tied to a file whose path was too long to store whole', async () => {
    const { review, source } = setup();
    const flagged = sourceResult('flagged');
    const long = `${'a'.repeat(395)}/${'b'.repeat(40)}.js`;
    flagged.observations[0]!.location = { type: 'source', path: `${long.slice(0, 397)}...`, line_start: 1, line_end: null };
    await review(C1, flagged);
    await review(C2, { ...sourceResult('nothing_flagged'), coverage: { complete: false, unreviewed_paths: [long], indeterminate: false } });
    expect(source().status).toBe('open');
    await review(C3, complete);
    expect(source().status).toBe('no_longer_flagged');
  });
});

import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { LabRejectedError, LabUnavailableError } from '../../src/core/errors.ts';
import type { LabAdapter } from '../../src/core/ports.ts';
import type { Finding } from '../../src/core/types.ts';
import { jobRequestSchema, MAX_EARLIER_FINDINGS } from '../../src/lab/contract.ts';
import type { CheckResultV1 } from '../../src/lab/contract.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { C1, C2, C3, COOKIE, MODEL, cookieResult, eventsOf, scriptedLab, service, token, world } from './helpers.ts';

/*
 * The model leaves out on one run what it named on another, about the same code. A finding of its
 * review is settled by what became of the flagged line, never by the model's silence.
 */

const QUERY = "db.query('SELECT * FROM users WHERE name = ' + req.query.name)";
const SOURCE = `const db = require('./db')\n${QUERY}\nmodule.exports = {}`;
const FIXED = SOURCE.replace(QUERY, "db.query('SELECT * FROM users WHERE name = ?', [req.query.name])");

type Files = Record<string, string>;
const RESOLVED = { id: 'E1', status: 'resolved', reason: 'It is escaped.', path: 'src/users.js', quote: 'module.exports = {}' };
const claim = (overrides: Record<string, unknown> = {}) => ({ path: 'src/users.js', line: 2, category: 'sql-injection', title: 'SQL injection', explanation: 'Input is joined into SQL.', quote: QUERY, severity: 'high', remediation: 'Use parameters.', ...overrides });

function site() {
  const w = world();
  const scripted = scriptedLab();
  let files: Files = {};
  const model = fakeModel();
  const review = createModelSourceReviewer({ model, secret: 'the secret of the lab' });
  // The real reviewer with a scripted model, behind the website's real job request.
  let older = false;
  let rolledBack = false;
  let next: 'answer lost' | 'not reached' | null = null;
  const lab: LabAdapter = {
    ...scripted,
    async health() {
      const answer = await scripted.health();
      if (older && answer.online) delete answer.health.request_fields;
      return answer;
    },
    async submit(request) {
      const how = next;
      next = null;
      if (how === 'not reached') throw new LabUnavailableError();
      if (rolledBack) {
        if (request.earlier_findings) throw new LabRejectedError('invalid_request', 'earlier_findings: unrecognized key');
        const at = scripted.requests.findIndex((taken) => taken.idempotency_key === request.idempotency_key);
        if (at !== -1) return { contract_version: '1', job_id: [...scripted.script.keys()][at]!, state: 'queued', duplicate: true };
      }
      const parsed = jobRequestSchema.parse(JSON.parse(JSON.stringify(request)));
      const sources = Object.entries(files).map(([path, content]) => ({ path, content }));
      scripted.nextResults = await Promise.all(parsed.checks.map(async (check): Promise<CheckResultV1> =>
        check.id === MODEL.id ? review({ check, files: sources, omitted: [], ...(parsed.earlier_findings ? { earlier: parsed.earlier_findings } : {}), signal: new AbortController().signal }) : cookieResult('pass')));
      if (rolledBack) scripted.nextScript = { kind: 'status', state: 'queued' };
      const accepted = await scripted.submit(request);
      if (how === 'answer lost') throw new LabUnavailableError();
      return accepted;
    },
  };
  const reviews = service(w, lab);
  return {
    w,
    reviews,
    requests: scripted.requests,
    prompts: () => model.requests.map((request) => `${request.system}\n${request.messages[0]!.content}`),
    /** What the model answers in the runs that follow and give no answer of their own. */
    reply(answer: (prompt: string) => unknown) {
      model.reply = (request) => JSON.stringify(answer(request.messages[0]!.content));
    },
    async run(sha: string, source: Files, reply?: unknown, checks = [MODEL]) {
      files = source;
      if (reply !== undefined) model.reply = () => JSON.stringify(reply);
      w.clock.advance(60_000);
      const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: sha, checks, requestToken: token() });
      await reviews.syncRun(w.alex.id, run.id);
      return w.store.getRun(w.alex.id, run.id)!;
    },
    /** Whether the lab is from before it could read findings in a request. */
    older: (is: boolean) => void (older = is),
    /** Whether the worker went back to that release: it refuses such a request, and finds a job it has by the rest of it. */
    rolledBack: (is: boolean) => void (rolledBack = is),
    /** A review that the lab has and has not finished; the function that is returned lets it finish. */
    async start(sha: string, source: Files, reply: unknown, how: typeof next = null) {
      files = source;
      next = how;
      model.reply = () => JSON.stringify(reply);
      w.clock.advance(60_000);
      scripted.nextScript = { kind: 'status', state: 'running' };
      const submit = scripted.submit;
      let results: CheckResultV1[] = [];
      // For this one job, whether the first attempt makes it or a later one.
      scripted.submit = (request) => {
        scripted.submit = submit;
        results = scripted.nextResults ?? [];
        return submit(request);
      };
      const { run } = await reviews.startReview(w.alex, w.shop.id, { commitSha: sha, checks: [MODEL], requestToken: token() });
      return {
        run,
        async finish() {
          scripted.script.set(w.store.getRun(w.alex.id, run.id)!.labJobId!, { kind: 'complete', results });
          await reviews.syncRun(w.alex.id, run.id);
        },
      };
    },
    findings: (): Finding[] => w.store.listFindings(w.alex.id, w.shop.id),
    last: (finding: Finding) => eventsOf(w.store, w.alex.id, finding.id).at(-1)!,
  };
}

describe('a finding of the model source review', () => {
  it('stays open when the model does not mention it on unchanged code', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await s.run(C2, { 'src/users.js': SOURCE, 'README.md': 'new' }, { findings: [] });

    const [finding, ...others] = s.findings();
    expect(others).toEqual([]);
    expect(finding!.status).toBe('open');
    expect(s.last(finding!)).toMatchObject({ type: 'not_evaluated' });
    expect(s.last(finding!).detail).toContain('the flagged line is still in the source');
  });

  it('is the same finding when the model names, words or quotes the problem differently', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await s.run(C2, { 'src/users.js': SOURCE }, { findings: [claim({ category: 'injection', title: 'Unsafe query', quote: 'WHERE name = ' })] });
    await s.run(C3, { 'src/users.js': `// a comment\n${SOURCE}` }, { findings: [claim({ category: 'sqli', line: 3 })] });

    const findings = s.findings();
    expect(findings).toHaveLength(1);
    expect(findings[0]!.status).toBe('open');
    expect(eventsOf(s.w.store, s.w.alex.id, findings[0]!.id).map((e) => e.type)).toEqual(['opened', 'observed_again', 'observed_again']);
  });

  it('is no longer flagged once the line was changed and the model does not flag it', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await s.run(C2, { 'src/users.js': FIXED }, { findings: [] });

    const [finding] = s.findings();
    expect(finding!.status).toBe('no_longer_flagged');
    expect(s.last(finding!).detail).toContain('the flagged line is not in the source that was read any more');
  });

  it('is no longer flagged once its file is gone, but not when the file only moved', async () => {
    const gone = site();
    await gone.run(C1, { 'src/users.js': SOURCE, 'a.js': 'a' }, { findings: [claim()] });
    await gone.run(C2, { 'a.js': 'a' }, { findings: [] });
    expect(gone.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);

    const moved = site();
    await moved.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await moved.run(C2, { 'src/db/users.js': SOURCE }, { findings: [] });
    expect(moved.findings().map((f) => f.status)).toEqual(['open']);
    await moved.run(C3, { 'src/db/users.js': SOURCE }, { findings: [claim({ path: 'src/db/users.js' })] });
    expect(moved.findings().map((f) => f.status)).toEqual(['open']);
  });

  it('is settled with the line still there only when the model is asked about it and points to the code that takes care of it', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    expect(s.prompts().at(-1)).not.toContain('earlier reviews flagged');

    await s.run(C2, { 'src/users.js': SOURCE, 'src/db.js': "x\nescapeEverything(db)" }, { findings: [], earlier: [{ id: 'E1', status: 'resolved', reason: 'Every value is escaped.', path: 'src/db.js', quote: 'escapeEverything(db)' }] });
    expect(s.prompts().at(-1)).toContain('E1: "src/users.js", line 2: "SQL injection"');
    const [finding] = s.findings();
    expect(finding!.status).toBe('no_longer_flagged');
    expect(s.last(finding!).detail).toContain('though the flagged line is still in the source, the model was asked about it and answered that it is resolved ("Every value is escaped. (src/db.js, line 2)")');
    expect(s.last(finding!).detail).toContain('does not prove the problem is gone');
  });

  it.each([
    ['"resolved" without saying why', [{ id: 'E1', status: 'resolved', reason: ' ', path: 'src/users.js', quote: 'module.exports = {}' }]],
    ['"resolved" without pointing to code', [{ id: 'E1', status: 'resolved', reason: 'It is escaped.' }]],
    ['"resolved" with code that is not in the source', [{ id: 'E1', status: 'resolved', reason: 'It is escaped.', path: 'src/users.js', quote: 'escapeEverything(db)' }]],
    ['"resolved" with the flagged line itself', [{ id: 'E1', status: 'resolved', reason: 'It is escaped.', path: 'src/users.js', quote: QUERY }]],
    ['both', [{ id: 'E1', status: 'resolved', reason: 'gone', path: 'src/users.js', quote: 'module.exports = {}' }, { id: 'E1', status: 'applies' }]],
    ['about another one', [{ id: 'E7', status: 'resolved', reason: 'gone', path: 'src/users.js', quote: 'module.exports = {}' }]],
    ['a word that is neither', [{ id: 'E1', status: 'does not apply', reason: 'It is escaped.' }]],
    ['something that cannot be read', 'resolved'],
  ])('stays open when the model answers %s', async (_name, earlier) => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const run = await s.run(C2, { 'src/users.js': SOURCE }, { findings: [], earlier });
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
    if (!JSON.stringify(earlier).includes('applies')) expect(s.w.store.getRunReportUnscoped(run.id)!.checks[0]).toMatchObject({ outcome: 'nothing_flagged' });
  });

  it('is reported, whatever else the model answers, when the model flags it', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await s.run(C2, { 'src/users.js': SOURCE }, { findings: [claim()], earlier: [RESOLVED] });
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
  });

  it('is seen again when the model answers that it still applies, also after it was resolved', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const again = await s.run(C2, { 'src/users.js': SOURCE }, { findings: [], earlier: [{ id: 'E1', status: 'applies', reason: 'It is still joined.' }] });
    const [finding] = s.findings();
    expect(finding).toMatchObject({ status: 'open', title: 'SQL injection', severity: 'high', lastSeenRunId: again.id });
    expect(s.last(finding!).type).toBe('observed_again');
  });

  it('stays open on unchanged code after its file was moved or its secret was changed, and flagged there', async () => {
    const moved = site();
    await moved.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await moved.run(C2, { 'src/db/users.js': SOURCE }, { findings: [claim({ path: 'src/db/users.js' })] });
    await moved.run(C3, { 'src/db/users.js': SOURCE }, { findings: [] });
    expect(moved.findings().map((f) => f.status)).toEqual(['open']);

    const secret = site();
    const line = (value: string): string => `const password = '${value}';`;
    const flagged = (value: string) => ({ findings: [claim({ path: 'a.js', line: 1, quote: line(value), title: 'Password in the code' })] });
    await secret.run(C1, { 'a.js': line('first-one-9x') }, flagged('first-one-9x'));
    await secret.run(C2, { 'a.js': line('second-one-7y') }, flagged('second-one-7y'));
    await secret.run(C3, { 'a.js': line('second-one-7y') }, { findings: [] });
    expect(secret.findings().map((f) => f.status)).toEqual(['open']);
    expect(JSON.stringify([secret.requests, secret.findings()])).not.toMatch(/first-one|second-one/);
  });

  it.each([
    ['CONNECTION_STRING=postgres://app:s3cretPw9@db.example.com/shop', '.env'],
    ['SESSION_REDIS_URL=redis://:s3cretPw9@cache.example.com:6379', '.env'],
    ['      - CONNECTION_STRING=postgres://app:s3cretPw9@db.example.com/shop', 'compose.yml'],
    ['read -p "Password: " DB_PASS', 'setup.sh'],
    ["const password = 's3cretPw9-longer';", 'a.js'],
  ])('stays open while its line is there: %s', async (line, path) => {
    const s = site();
    await s.run(C1, { [path]: line }, { findings: [claim({ path, line: 1, quote: line.trim() })] });
    await s.run(C2, { [path]: `# more\n${line}` }, { findings: [] });
    await s.run(C3, { [`deploy/${path}`]: line }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
  });

  it('is no longer flagged when the file with the secret is deleted, or the secret is read from the environment', async () => {
    const s = site();
    const flagged = (path: string, quote: string) => ({ findings: [claim({ path, line: 1, quote })] });
    await s.run(C1, { '.env': 'DB_PASSWORD=hunter2-real-9', 'compose.yml': 'password: hunter2-real-9' }, { findings: [...flagged('.env', 'DB_PASSWORD=hunter2-real-9').findings, ...flagged('compose.yml', 'password: hunter2-real-9').findings] });
    expect(s.findings()).toHaveLength(2);
    await s.run(C2, { '.env.example': 'DB_PASSWORD=', 'compose.yml': 'password: ${DB_PASSWORD}' }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged', 'no_longer_flagged']);
  });

  it.each([
    ['.env', 'DB_PASSWORD=hunter2-real-9', 'DB_PASSWORD=${DB_PASSWORD}'],
    ['config.yml', 'password: "hunter2-real-9"', 'password: "${{ secrets.DB_PASSWORD }}"'],
    ['compose.yml', '      - POSTGRES_PASSWORD=hunter2-real-9', '      - POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?set it}'],
    ['config.json', '  "password": "hunter2-real-9",', '  "password": "${DB_PASSWORD}",'],
    ['template.yml', '  MasterUserPassword: hunter2-real-9', '  MasterUserPassword: !Ref DbPassword'],
    ['app.js', "res.cookie('sid', 'abc123def');", "res.cookie('sid', 'abc123def', { httpOnly: true, secure: true });"],
    ['app.js', "app.use(session({ secret: 'hunter2-real-9' }));", "app.use(session({ secret: 'hunter2-real-9', cookie: { secure: true } }));"],
    ['app.js', "const password = 'hunter2-real-9';", 'const password = process.env.DB_PASSWORD;'],
  ])('is no longer flagged after the usual fix, without a word of the model: %s, %s', async (path, before, after) => {
    const s = site();
    await s.run(C1, { [path]: before }, { findings: [claim({ path, line: 1, quote: before.trim() })] });
    await s.run(C2, { [path]: after }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
  });

  it.each([
    ['DB_PASSWORD=$ecretPassw0rd', '.env'],
    ['api_key: {{ a8f5f167f44f4964e6c998dee827110c }}', 'config.yml'],
    ['password: <Hunter2 Real9>', 'config.yml'],
  ])('never shows a value because it looks like a reference: %s', async (line, path) => {
    const s = site();
    const run = await s.run(C1, { [path]: line }, { findings: [claim({ path, line: 1, quote: line })] });
    expect(JSON.stringify(s.w.store.getRunReportUnscoped(run.id))).not.toMatch(/ecretPassw0rd|a8f5f167|Hunter2/);
  });

  it('stays open when the secret in it was hidden only because of another line, and that line is fixed', async () => {
    const s = site();
    const note = '// default sign-in: admin / Tr0ub4dor-and-3';
    await s.run(C1, { 'a.js': `const password = 'Tr0ub4dor-and-3';\n${note}` }, { findings: [claim({ path: 'a.js', line: 2, quote: note })] });
    await s.run(C2, { 'a.js': `const password = process.env.PASSWORD;\n${note}` }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
  });

  it('stays open when its file is moved and a copy of the line elsewhere is fixed', async () => {
    const s = site();
    await s.run(C1, { 'a.js': QUERY, 'b.js': QUERY }, { findings: [claim({ path: 'a.js', line: 1 })] });
    await s.run(C2, { 'src/a.js': QUERY, 'b.js': FIXED }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
    await s.run(C3, { 'src/a.js': FIXED, 'b.js': FIXED }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
  });

  it('is not closed by an answer about a line that may be another one', async () => {
    const s = site();
    const answer = { findings: [], earlier: [{ id: 'E1', status: 'resolved', reason: 'Only admins get here.', path: 'admin/list.js', quote: 'requireAdmin();' }] };
    await s.run(C1, { 'pub/routes.js': QUERY, 'admin/list.js': `requireAdmin();\n${QUERY}` }, { findings: [claim({ path: 'pub/routes.js', line: 1 })] });
    await s.run(C2, { 'pub/open.js': QUERY, 'admin/list.js': `requireAdmin();\n${QUERY}` }, answer);
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
  });

  it('is closed by an answer that names the line itself only when the line was changed', async () => {
    const [before, after] = ['DATABASE_URL=postgres://root:hunter2-real-9@db/shop', 'DATABASE_URL=postgres://root:${DB_PASSWORD}@db/shop'];
    const answer = (quote: string) => ({ findings: [], earlier: [{ id: 'E1', status: 'resolved', reason: 'It comes from the environment.', path: '.env', quote }] });
    const s = site();
    await s.run(C1, { '.env': before }, { findings: [claim({ path: '.env', line: 1, quote: before })] });
    await s.run(C2, { '.env': before }, answer(before));
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
    await s.run(C3, { '.env': after }, answer(after));
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
  });

  it('is not lost to another problem in its line, whichever of the two the model names first', async () => {
    const other = claim({ category: 'access', title: 'No sign-in on this route' });
    const byTitle = (s: ReturnType<typeof site>) => Object.fromEntries(s.findings().map((f) => [f.title, f.status]));
    const applies = site();
    await applies.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await applies.run(C2, { 'src/users.js': SOURCE }, { findings: [other], earlier: [{ id: 'E1', status: 'applies', reason: 'Still joined.' }] });
    expect(byTitle(applies)).toEqual({ 'SQL injection': 'open', 'No sign-in on this route': 'open' });

    const named = site();
    await named.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await named.run(C2, { 'src/users.js': SOURCE }, { findings: [other, claim({ title: 'Unsafe query', id: 'E1' })] });
    expect(byTitle(named)).toEqual({ 'Unsafe query': 'open', 'No sign-in on this route': 'open' });

    const unclear = site();
    await unclear.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await unclear.run(C2, { 'src/users.js': SOURCE }, { findings: [other, claim({ title: 'Unsafe query' })] });
    expect(byTitle(unclear)).toMatchObject({ 'SQL injection': 'open', 'No sign-in on this route': 'open' });
  });

  it('keeps its suggested fix when the model only says that it still applies', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const again = await s.run(C2, { 'src/users.js': SOURCE }, { findings: [], earlier: [{ id: 'E1', status: 'applies', reason: 'Still joined.' }] });
    expect(s.w.store.getRunReportUnscoped(again.id)!.checks[0]!.observations[0]).toMatchObject({ remediation: 'Use parameters.', observed: expect.stringContaining('Still joined.') });
  });

  it('is not called new by a comparison with a run from before the model was asked', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const silent = await s.run(C2, { 'src/users.js': SOURCE }, { findings: [] });
    const again = await s.run(C3, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const report = s.w.store.getRunReportUnscoped.bind(s.w.store);
    s.w.store.getRunReport = (_user, id) => {
      const found = report(id);
      return found && id === silent.id ? { ...found, checks: found.checks.map((check) => ({ ...check, coverage: { complete: true, unreviewed_paths: [], indeterminate: false } })) } : found;
    };
    expect(s.reviews.compareRuns(s.w.alex.id, silent.id, again.id)!.checks[0]!.observations[0]).toMatchObject({ change: 'not_evaluated' });
  });

  it('is told from another problem in the same line', async () => {
    const s = site();
    const line = "app.get('/admin', (req) => exec(req.query.cmd));";
    const about = (title: string) => claim({ path: 'a.js', line: 1, quote: line, title });
    await s.run(C1, { 'a.js': line }, { findings: [about('Admin route without sign-in'), about('Command injection')] });
    const byTitle = () => Object.fromEntries(s.findings().map((f) => [f.title, f.status]));
    expect(byTitle()).toEqual({ 'Admin route without sign-in': 'open', 'Command injection': 'open' });
    const admin = /(E\d): "a\.js", line \d+: "Admin/;
    s.reply((prompt) => ({ findings: [about('Command injection')], earlier: [{ id: admin.exec(prompt)![1], status: 'resolved', reason: 'Sign-in comes first.', path: 'a.js', quote: 'app.use(requireSignIn);' }] }));
    await s.run(C2, { 'a.js': `app.use(requireSignIn);\n${line}` });
    expect(byTitle()).toEqual({ 'Admin route without sign-in': 'no_longer_flagged', 'Command injection': 'open' });
  });

  it('is not called fixed or new by a comparison of two runs that differ only in what the model mentioned', async () => {
    const s = site();
    const first = await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const silent = await s.run(C2, { 'src/users.js': SOURCE }, { findings: [] });
    const again = await s.run(C3, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const change = (base: string, head: string) => s.reviews.compareRuns(s.w.alex.id, base, head)!.checks[0]!.observations[0]!;
    expect(change(first.id, silent.id)).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining('the flagged line is still in the source') });
    expect(change(silent.id, again.id)).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining('did not show that the line was gone') });
  });

  it('asks for verification again when an earlier version closed it on the silence of the model', async () => {
    const s = site();
    const seen = await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const silent = await s.run(C2, { 'src/users.js': SOURCE }, { findings: [] });
    const [finding] = s.findings();
    s.w.store.updateFinding(finding!.id, { status: 'no_longer_flagged', resolvedRunId: silent.id });
    s.w.store.addFindingEvent({ findingId: finding!.id, projectId: s.w.shop.id, runId: silent.id, observationId: null, type: 'no_longer_flagged', detail: 'closed by an earlier version' });
    s.w.store.markFindingsSettled(s.w.shop.id, 2);
    s.reviews.settleFindings!();

    expect(s.findings()[0]!.status).toBe('verification_required');
    expect(s.last(finding!).detail).toContain('a model that does not mention a problem has not shown that it is gone');
    expect(seen.commitSha).toBe(C1);
    await s.run(C3, { 'src/users.js': FIXED }, { findings: [] });
    expect(s.findings()[0]!.status).toBe('no_longer_flagged');
  });
});

describe('a finding that was flagged on more than one line', () => {
  const line = (value: string): string => `const password = '${value}';`;
  const flagged = (path: string, value: string) => ({ findings: [claim({ path, line: 1, quote: line(value), title: 'Password in the code' })] });
  /** Flagged in old/a.js, and then in new/a.js, where the file was moved to. */
  async function moved() {
    const s = site();
    await s.run(C1, { 'old/a.js': line('first-one-9x') }, flagged('old/a.js', 'first-one-9x'));
    return { s, move: () => s.run(C2, { 'new/a.js': line('first-one-9x') }, flagged('new/a.js', 'first-one-9x')) };
  }

  it('is not closed by a review that was asked before it was seen on another one', async () => {
    const { s, move } = await moved();
    const waiting = await s.start(C3, { 'new/a.js': line('second-one-7y') }, { findings: [] });
    await move();
    await waiting.finish();
    const [finding, ...others] = s.findings();
    expect(others).toEqual([]);
    // It answered for the line in old/a.js, and that one is gone.
    expect(s.w.store.getRunReportUnscoped(waiting.run.id)!.checks[0]!.coverage?.earlier).toEqual([{ key: finding!.key, state: 'line_gone', reason: null }]);
    expect(finding!.status).toBe('open');
    expect(s.last(finding!)).toMatchObject({ type: 'not_evaluated' });
    expect(s.last(finding!).detail).toContain(`it was asked about another line than the one that was flagged on commit ${C2.slice(0, 7)} (new/a.js, line 1), so it does not say whether that one is gone`);

    // The next review is asked about both.
    await s.run(C3, { 'new/a.js': line('second-one-7y') }, { findings: [] });
    expect(s.requests.at(-1)!.earlier_findings).toMatchObject([{ path: 'new/a.js', other_lines: [{ path: 'old/a.js' }] }]);
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
    await s.run(C3, { 'new/a.js': line('').replace("''", 'process.env.PASSWORD') }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
  });

  it('stays open while the line from before is still there', async () => {
    const { s, move } = await moved();
    await move();
    // Another branch, from before the file was moved.
    await s.run(C3, { 'old/a.js': line('second-one-7y') }, { findings: [] });
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
    // An answer is about the one line that the model was asked about.
    await s.run(C3, { 'old/a.js': line('second-one-7y'), 'new/a.js': line('first-one-9x'), 'b.js': 'start();' }, { findings: [], earlier: [{ id: 'E1', status: 'resolved', reason: 'It is not used.', path: 'b.js', quote: 'start();' }] });
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
    expect(s.prompts().at(-1)).toContain('E1: "new/a.js", line 1');
    await s.run(C3, { 'new/a.js': line('first-one-9x'), 'b.js': 'start();' }, { findings: [], earlier: [{ id: 'E1', status: 'resolved', reason: 'It is not used.', path: 'b.js', quote: 'start();' }] });
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
  });

  it('is not said to be gone by a comparison with a review that was asked about another line', async () => {
    const { s, move } = await moved();
    const waiting = await s.start(C3, { 'new/a.js': line('second-one-7y') }, { findings: [] });
    const seen = await move();
    await waiting.finish();
    const change = (base: string, head: string) => s.reviews.compareRuns(s.w.alex.id, base, head)!.checks[0]!.observations[0]!;
    expect(change(seen.id, waiting.run.id)).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining('it was asked about another line than the one that was flagged') });
    expect(change(waiting.run.id, seen.id)).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining('only showed that another line of this finding was gone') });
  });
});

describe('two findings whose lines read the same', () => {
  const LINE = 'exec(req.query.command)';
  const at = (path: string, title: string) => claim({ path, line: 1, quote: LINE, title, category: 'command-injection' });
  const CLEAN = { 'other.js': 'start();' };
  type Site = ReturnType<typeof site>;
  const statusOf = (s: Site, title: string) => s.findings().find((f) => f.title === title)!.status;
  const answers = (s: Site, runId: string) =>
    Object.fromEntries((s.w.store.getRunReportUnscoped(runId)!.checks[0]!.coverage?.earlier ?? []).map(({ key, state }) => [s.findings().find((f) => f.key === key)!.title, state]));

  /** A was in archive/task.js and moved to service/work.js; B is in old/task.js. */
  async function twoMoved() {
    const s = site();
    await s.run(C1, { 'archive/task.js': LINE, 'old/task.js': LINE }, { findings: [at('archive/task.js', 'A'), at('old/task.js', 'B')] });
    await s.run(C2, { 'service/work.js': LINE, 'old/task.js': LINE }, { findings: [at('service/work.js', 'A'), at('old/task.js', 'B')] });
    expect(s.findings()).toHaveLength(2);
    return s;
  }

  it('regression: the place where one was before does not hide that the other one was moved there', async () => {
    const s = await twoMoved();
    // A was fixed, and B was moved to where A was once. Nothing but the text of the line tells them apart.
    const run = await s.run(C3, { 'archive/task.js': LINE, ...CLEAN }, { findings: [] });
    expect(answers(s, run.id)).toEqual({ A: 'line_present', B: 'line_present' });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'open']);

    // Nor does another review of the same code.
    await s.run(C3, { 'archive/task.js': LINE, ...CLEAN }, { findings: [] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'open']);
    await s.run(C3, CLEAN, { findings: [] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['no_longer_flagged', 'no_longer_flagged']);
  });

  it('regression: nor does it when the model names one of the two there', async () => {
    const s = await twoMoved();
    for (const findings of [[at('archive/task.js', 'A')], []]) {
      await s.run(C3, { 'archive/task.js': LINE, ...CLEAN }, { findings });
      expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'open']);
    }
  });

  it('are closed one by one when each one is where it was', async () => {
    const s = await twoMoved();
    await s.run(C3, { 'service/work.js': LINE, 'old/task.js': 'fixed();' }, { findings: [] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'no_longer_flagged']);

    const other = await twoMoved();
    await other.run(C3, { 'service/work.js': 'fixed();', 'old/task.js': LINE }, { findings: [] });
    expect([statusOf(other, 'A'), statusOf(other, 'B')]).toEqual(['no_longer_flagged', 'open']);
  });

  it('are both open when one line is left in a new file, until that one is gone as well', async () => {
    const s = site();
    await s.run(C1, { 'a/one.js': LINE, 'b/two.js': LINE }, { findings: [at('a/one.js', 'A'), at('b/two.js', 'B')] });
    // The model names it, and so it is one of the two findings; it can be the other one just as well.
    await s.run(C2, { 'lib/three.js': LINE }, { findings: [at('lib/three.js', 'A')] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'open']);
    await s.run(C3, { 'lib/three.js': LINE, ...CLEAN }, { findings: [] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'open']);
    await s.run(C3, CLEAN, { findings: [] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['no_longer_flagged', 'no_longer_flagged']);
  });

  it('are told apart by the name of the file that was moved', async () => {
    const s = site();
    await s.run(C1, { 'a/one.js': LINE, 'b/two.js': LINE }, { findings: [at('a/one.js', 'A'), at('b/two.js', 'B')] });
    await s.run(C2, { 'lib/one.js': LINE, 'lib/two.js': 'fixed();' }, { findings: [] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'no_longer_flagged']);
    await s.run(C3, { 'lib/one.js': LINE, 'lib/two.js': 'fixed();' }, { findings: [at('lib/one.js', 'A')] });
    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'no_longer_flagged']);
  });

  it.each([['the model named the other one there', [at('archive/task.js', 'A')]], ['the model named none', []]])('are asked to be verified again when an earlier version closed one on the place of the other, and %s', async (_name, named) => {
    const s = await twoMoved();
    const wrong = await s.run(C3, { 'archive/task.js': LINE }, { findings: named });
    const keyB = s.findings().find((f) => f.title === 'B')!.key;
    // What an earlier version of the website asked, what one of the lab said, and what became of it.
    const { earlier_findings: asked = [], ...request } = s.w.store.getRunLabRequest(wrong.id)!;
    s.w.store.setRunLabRequest(wrong.id, { ...request, earlier_findings: asked.map(({ other_lines, ...entry }) => (entry.key === keyB || !other_lines ? entry : { ...entry, other_lines })) });
    const report = s.w.store.getRunReportUnscoped(wrong.id)!.checks[0]!;
    const earlier = report.coverage!.earlier!.map((answer) => (answer.key === keyB ? { ...answer, state: 'line_gone' as const } : answer));
    s.w.store.saveRunResults(wrong.id, [{
      check: MODEL, kind: 'source_review', outcome: report.outcome, summary: report.summary, reason: report.reason, duration_ms: 1,
      coverage: { ...report.coverage!, earlier },
      observations: report.observations.map((o) => ({ key: o.key, title: o.title, status: o.status, severity: o.severity, expected: o.expected, observed: o.observed, location: o.location, remediation: o.remediation, evidence: o.evidence.map(({ type, summary, data, redactions }) => ({ type, summary, data, redactions })) })),
    }]);
    const finding = s.findings().find((f) => f.key === keyB)!;
    s.w.store.updateFinding(finding.id, { status: 'no_longer_flagged', resolvedRunId: wrong.id });
    s.w.store.addFindingEvent({ findingId: finding.id, projectId: s.w.shop.id, runId: wrong.id, observationId: null, type: 'no_longer_flagged', detail: 'closed by an earlier version' });
    s.w.store.markFindingsSettled(s.w.shop.id, 4);
    s.reviews.settleFindings!();

    expect([statusOf(s, 'A'), statusOf(s, 'B')]).toEqual(['open', 'verification_required']);
    expect(s.last(finding).detail).toContain('a line that reads the same was flagged in archive/task.js for another finding, and nothing shows whether it was moved there from old/task.js');

    const compared = s.reviews.compareRuns(s.w.alex.id, finding.lastSeenRunId, wrong.id)!.checks[0]!.observations.find(({ key }) => key === keyB);
    expect(compared).toMatchObject({ change: 'not_evaluated', explanation: expect.stringContaining('nothing shows whether it was moved there from old/task.js') });

    // The next review looks for it there too.
    await s.run(C3, { 'archive/task.js': LINE }, { findings: [] });
    expect(s.requests.at(-1)!.earlier_findings!.find(({ key }) => key === keyB)).toMatchObject({ path: 'old/task.js', other_lines: [{ path: 'archive/task.js' }] });
    expect(statusOf(s, 'B')).toBe('verification_required');
    await s.run(C3, CLEAN, { findings: [] });
    expect(statusOf(s, 'B')).toBe('no_longer_flagged');
  });
});

describe('"Check the fix" of a finding of the model source review', () => {
  const many = Array.from({ length: 225 }, (_, i) => `run(input[${1000 + i}], "unsafe")`);

  it('asks about that finding, however many there are', async () => {
    const s = site();
    const all = { 'a.js': many.join('\n') };
    for (let from = 0; from < many.length; from += 25) await s.run(C1, all, { findings: many.slice(from, from + 25).map((quote) => claim({ path: 'a.js', quote })) });
    s.reply(() => ({ findings: [] }));
    for (const finding of s.findings().slice(0, 12)) {
      const { run } = await s.reviews.checkFix(s.w.alex, finding.id, token());
      expect(s.requests.at(-1)!.earlier_findings![0]!.key).toBe(finding.key);
      await s.reviews.syncRun(s.w.alex.id, run.id);
    }
  });

  it('starts a review of its own when the one that is running was not asked about it, or not about its last line', async () => {
    const s = site();
    await s.run(C1, { 'old/a.js': 'eval(input)' }, { findings: [claim({ path: 'old/a.js', line: 1, quote: 'eval(input)' })] });
    const waiting = await s.start(C3, { 'b.js': 'x()' }, { findings: [] });
    const [finding] = s.findings();
    expect(await s.reviews.checkFix(s.w.alex, finding!.id, token())).toMatchObject({ run: { id: waiting.run.id }, created: false });

    await s.run(C2, { 'new/a.js': 'eval(input)', 'c.js': 'exec(input)' }, { findings: [claim({ path: 'new/a.js', line: 1, quote: 'eval(input)' }), claim({ path: 'c.js', line: 1, quote: 'exec(input)', title: 'Command injection' })] });
    s.reply(() => ({ findings: [] }));
    for (const { id, key } of s.findings()) {
      const { run, created } = await s.reviews.checkFix(s.w.alex, id, token());
      expect(created).toBe(true);
      expect(run.id).not.toBe(waiting.run.id);
      expect(s.requests.at(-1)!.earlier_findings![0]!.key).toBe(key);
      await s.reviews.syncRun(s.w.alex.id, run.id);
    }
  });

  it('starts nothing when the review could not say anything about it', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const [finding] = s.findings();
    const count = () => s.w.store.listRuns(s.w.alex.id, s.w.shop.id).length;
    s.older(true);
    await expect(s.reviews.checkFix(s.w.alex, finding!.id, token())).rejects.toThrow('The connected lab is from an older version and cannot say whether this problem is gone.');
    s.older(false);
    const report = s.w.store.getRunReportUnscoped(finding!.lastSeenRunId)!.checks[0]!;
    s.w.store.saveRunResults(finding!.lastSeenRunId, [{ check: MODEL, kind: 'source_review', outcome: 'flagged', summary: report.summary, reason: null, duration_ms: 1, observations: report.observations.map((o) => ({ key: o.key, title: o.title, status: o.status, severity: o.severity, expected: o.expected, observed: o.observed, location: o.location, remediation: o.remediation, evidence: [] })) }]);
    await expect(s.reviews.checkFix(s.w.alex, finding!.id, token())).rejects.toThrow('which line was flagged is not on record');
    expect(count()).toBe(1);
  });
});

describe('a lab that cannot be asked about earlier findings', () => {
  it('gets the review without them, and the findings stay as they are', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    s.older(true);
    const run = await s.run(C2, { 'src/users.js': FIXED }, { findings: [] });
    expect(run.state).toBe('complete');
    expect(s.requests.at(-1)!).not.toHaveProperty('earlier_findings');
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
    s.older(false);
    await s.run(C2, { 'src/users.js': FIXED }, { findings: [] });
    expect(s.requests.at(-1)!.earlier_findings).toHaveLength(1);
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
  });
});

describe('a worker that goes back to a release that cannot read earlier findings, while a review waits for it', () => {
  /** The website asks for a review of the fix and gets no answer. `reached`: whether the worker took the job all the same. */
  async function unanswered(reached: boolean) {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    const { run, finish } = await s.start(C2, { 'src/users.js': FIXED }, { findings: [] }, reached ? 'answer lost' : 'not reached');
    expect(run).toMatchObject({ state: 'queued', labJobId: null });
    const recorded = () => s.w.store.getRunLabRequest(run.id)!;
    const asked = recorded();
    expect(asked.earlier_findings).toMatchObject([{ path: 'src/users.js' }]);
    s.rolledBack(true);
    await s.reviews.syncRun(s.w.alex.id, run.id);
    expect(s.w.store.getRunUnscoped(run.id)).toMatchObject({ labJobId: expect.stringMatching(/^job_/), labUnreachableSince: null });
    s.rolledBack(false);
    return { s, asked, recorded, finish };
  }

  it('regression: what the job was asked stays on record when the older worker only finds the job, and its result settles the finding', async () => {
    const { s, asked, recorded, finish } = await unanswered(true);
    expect(recorded()).toEqual(asked);
    await finish();
    expect(recorded()).toEqual(asked);
    expect(s.findings().map((f) => f.status)).toEqual(['no_longer_flagged']);
  });

  it('records the request without them when that is what started the job, and the finding stays as it is', async () => {
    const { s, asked, recorded, finish } = await unanswered(false);
    const { earlier_findings: _, ...plain } = asked;
    expect(recorded()).toEqual(plain);
    await finish();
    expect(s.findings().map((f) => f.status)).toEqual(['open']);
  });
});

describe('the findings named in a job request', () => {
  it('are left out when there are none, and when the model source review is not requested', async () => {
    const s = site();
    await s.run(C1, { 'src/users.js': SOURCE }, { findings: [claim()] });
    await s.run(C2, { 'src/users.js': SOURCE }, { findings: [] }, [COOKIE]);
    await s.run(C2, { 'src/users.js': SOURCE }, { findings: [] }, [COOKIE, MODEL]);
    expect(s.requests.map((request) => request.earlier_findings?.length)).toEqual([undefined, undefined, 1]);
    expect(CHECK_MODEL_SOURCE_REVIEW.id).toBe(MODEL.id);
  });

  it('are at most as many as the lab takes, and each has its turn', async () => {
    const s = site();
    const lines = Array.from({ length: 225 }, (_, i) => `run(input[${1000 + i}], "unsafe")`);
    const all = { 'a.js': lines.join('\n') };
    for (let from = 0; from < lines.length; from += 25) await s.run(C1, all, { findings: lines.slice(from, from + 25).map((quote) => claim({ path: 'a.js', quote })) });
    expect(s.findings()).toHaveLength(225);
    await s.run(C2, { 'a.js': 'rewritten()' }, { findings: [] });
    const named = s.requests.at(-1)!.earlier_findings!;
    expect(named.length).toBeLessThanOrEqual(MAX_EARLIER_FINDINGS);
    expect(Buffer.byteLength(JSON.stringify(s.requests.at(-1)))).toBeLessThan(64 * 1024);
    const open = () => s.findings().filter((f) => f.status === 'open').length;
    expect(open()).toBe(225 - named.length);
    await s.run(C3, { 'a.js': 'rewritten()' }, { findings: [] });
    expect(open()).toBe(0);
  });

  it('are asked about in another order each time', async () => {
    const s = site();
    const lines = Array.from({ length: 25 }, (_, i) => `run(input[${100 + i}], "unsafe")`);
    await s.run(C1, { 'a.js': lines.join('\n') }, { findings: lines.map((quote) => claim({ path: 'a.js', quote })) });
    await s.run(C2, { 'a.js': lines.join('\n') }, { findings: [] });
    await s.run(C3, { 'a.js': lines.join('\n') }, { findings: [] });
    const [first, second] = s.requests.slice(1).map((request) => request.earlier_findings!.map((f) => f.key));
    expect(first).not.toEqual(second);
    expect([...first!].sort()).toEqual([...second!].sort());
  });
});

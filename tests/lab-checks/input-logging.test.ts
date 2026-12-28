import { describe, expect, it } from 'vitest';
import { shownTargets } from '../../lab-probe/probe.mjs';
import { inputLoggingResult, type InputLoggingInput, type InputProbeResult } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { submissionsFrom, writeTraffic, type Writing } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const PASSWORD = 'SyntheticPassword-0123456789abcd';
const MANIFEST: InputManifest = {
  signIn: { path: '/login', usernameField: 'username', passwordField: 'password' },
  inputs: [{ path: '/notes', label: 'New note', fields: ['title', 'body'] }],
};

async function planFor(manifest: InputManifest = MANIFEST) {
  const { writers } = fakeWriters(['example-model-a', 'example-model-b'], (r, model) => `${r.userType.title} <b>${r.field}</b> by ${model}`);
  const outcome = await writeTraffic(writers, manifest.inputs, new AbortController().signal);
  if (!outcome.ok) throw new Error(outcome.reason);
  return { manifest, writings: outcome.writings, submissions: submissionsFrom(outcome.writings, manifest.inputs) };
}

function allAccepted(count: number, signIn: InputProbeResult['signIn'] = { status: 302, cookieCount: 1 }): InputProbeResult {
  // With a sign-in, the probe also confirmed the session it set (see input-sign-in-confirmed.test.ts).
  const session = signIn ? { session: { target: 'redirect' as const, withCookies: 200, withoutCookies: 302 }, wrongPassword: { status: 401, sameCookies: false, page: 302 }, signedInAgain: { status: 302, page: 200 } } : {};
  return { reachable: true, signIn, ...session, submissions: Array.from({ length: count }, () => ({ status: 303, accepted: true })), error: null };
}

function input(plan: Awaited<ReturnType<typeof planFor>>, over: Partial<InputLoggingInput> = {}): InputLoggingInput {
  return {
    ...plan,
    probe: allAccepted(plan.submissions.length, plan.manifest.signIn ? { status: 302, cookieCount: 1 } : null),
    output: 'Team Notes listening on port 8080\n',
    outputComplete: true,
    password: PASSWORD,
    startupTimeoutMs: 5000,
    durationMs: 1234.4,
    ...over,
  };
}

const logLine = (w: Writing) => `POST /notes title=${encodeURIComponent(w.value)}`;

describe('input-logging result', () => {
  it('passes when nothing submitted, nor the password, shows up in the output', async () => {
    const plan = await planFor();
    const result = inputLoggingResult(input(plan, { output: 'listening\nsign-in ok for synthetic-1234\nsaved note { id: 1, bodyLength: 40 }\n' }));
    expectValidResult(result);
    expect(result.outcome).toBe('pass');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([
      ['input:/notes:title', 'satisfied'],
      ['input:/notes:body', 'satisfied'],
      ['sign-in-password', 'satisfied'],
    ]);
    expect(result.summary).toBe(
      'The lab submitted 8 test entries written by 2 local models for 2 declared fields. Neither their markers nor their text, nor the sign-in password, were found in the captured app output. ' +
        'This is evidence about these test entries, not proof about all user input: content the app logs shortened, changed or outside this output is not detected.',
    );
    expect(result.observations.map((o) => o.title)).toEqual([
      'Input "New note \u203a title": test entries not found in the app output',
      'Input "New note \u203a body": test entries not found in the app output',
      'Sign-in password not found in the app output',
    ]);
    expect(result.observations[0]!.observed).toMatch(/^4 generated test entries were submitted in this field, and the app answered each the way bugfinder\.json declares for an entry it takes\. Neither their markers nor their text were found in the \d+ characters of captured output\. This is evidence about these test entries, not proof about all user input/);
    expect(result.duration_ms).toBe(1234);
    const notes = result.observations[0]!.evidence;
    expect(notes).toHaveLength(4);
    expect(notes[0]).toMatchObject({ type: 'note', summary: 'Written by example-model-a as New user', data: { model: 'example-model-a', user_type: 'New user', field: 'title', in_logs: false } });
    expect(notes[1]?.summary).toBe('Written by example-model-b as Power user');
  });

  it('fails a field whose entries show up, masking markers and the password in the log lines', async () => {
    const plan = await planFor();
    const titles = plan.writings.filter((w) => w.field === 'title');
    const output = `listening\nPOST /login username=synthetic&password=${PASSWORD}\n${titles.slice(0, 2).map(logLine).join('\n')}\n`;
    const result = inputLoggingResult(input(plan, { output }));
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    expect(result.summary).toBe('The app printed test markers from 1 of 2 declared fields and the sign-in password to its logs.');
    const [title, body, password] = result.observations;
    expect(title).toMatchObject({ status: 'violated', title: 'Input "New note \u203a title": test marker found in the app output', severity: 'medium', observed: 'The markers of 2 of 4 test entries submitted in this field were found in the captured app output.' });
    expect(title?.remediation).toContain('Do not print request bodies');
    expect(title?.location).toEqual({ type: 'scenario', scenario: 'declared-input@1', step: 'POST /notes field title' });
    expect(body?.status).toBe('satisfied');
    expect(password).toMatchObject({ key: 'sign-in-password', status: 'violated', severity: 'high' });

    const lines = title!.evidence.find((e) => e.type === 'process_log')!;
    expect(lines.data.lines).toHaveLength(2);
    expect(String((lines.data.lines as string[])[0])).toContain('[marker]');
    expect(title!.evidence.filter((e) => e.type === 'note').map((e) => e.data.in_logs)).toEqual([true, true, false, false]);
    const passwordLines = password!.evidence[0]!;
    expect(passwordLines.data.lines).toEqual(['POST /login username=synthetic&password=[password]']);

    const everything = JSON.stringify(result);
    expect(everything).not.toContain(PASSWORD);
    for (const w of plan.writings) expect(everything).not.toContain(w.marker);
  });

  it('fails on the password alone', async () => {
    const plan = await planFor();
    const result = inputLoggingResult(input(plan, { output: `login ${PASSWORD}\n` }));
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    expect(result.summary).toBe('The app printed the sign-in password to its logs.');
    expect(result.observations.filter((o) => o.status === 'violated').map((o) => o.key)).toEqual(['sign-in-password']);
  });

  it('keeps only observed violations when output is incomplete', async () => {
    const plan = await planFor();
    const title = plan.writings.find((w) => w.field === 'title')!;
    const result = inputLoggingResult(input(plan, { outputComplete: false, output: logLine(title) }));
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([['input:/notes:title', 'violated']]);
    expect(result.observations[0]!.evidence.filter((e) => e.type === 'note').map((e) => e.data.in_logs)).toEqual([true, null, null, null]);
    expect(result.summary).toContain('entries not found in it were not evaluated');

    const passwordResult = inputLoggingResult(input(plan, { outputComplete: false, output: `login ${PASSWORD}` }));
    expectValidResult(passwordResult);
    expect(passwordResult.outcome).toBe('fail');
    expect(passwordResult.observations.map((o) => [o.key, o.status])).toEqual([['sign-in-password', 'violated']]);
    expect(passwordResult.summary).toContain('output');
  });

  it('preserves all observed leaks and rejected-submission context when output is incomplete', async () => {
    const plan = await planFor();
    const probe = { ...allAccepted(plan.submissions.length), submissions: plan.submissions.map(() => ({ status: 500 })) };
    const title = plan.writings.find((w) => w.field === 'title')!;
    const result = inputLoggingResult(input(plan, { probe, outputComplete: false, output: `${logLine(title)}\n${PASSWORD}` }));
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([
      ['input:/notes:title', 'violated'],
      ['sign-in-password', 'violated'],
    ]);
    expect(result.summary).toContain('1 field could not be confirmed because the app did not accept the submission.');
    expect(result.summary).toContain('output was incomplete');
  });

  it('says that an entry whose post was refused was not evaluated, next to one that leaked', async () => {
    const plan = await planFor();
    const [first] = plan.writings.filter((w) => w.field === 'title');
    const probe = { ...allAccepted(plan.submissions.length), submissions: plan.submissions.map((_, i) => (i === 1 ? { status: 500 } : { status: 303, accepted: true })) };
    const result = inputLoggingResult(input(plan, { probe, output: logLine(first!) }));
    expectValidResult(result);
    expect(result.observations[0]!.evidence.filter((e) => e.type === 'note').map((e) => e.data.in_logs)).toEqual([true, null, false, false]);
  });

  it('has no password observation when the app declares no sign-in', async () => {
    const plan = await planFor({ signIn: null, inputs: [{ path: '/feedback', label: 'Feedback', fields: ['message'] }] });
    const result = inputLoggingResult(input(plan, { output: `started with ${PASSWORD}\n` }));
    expectValidResult(result);
    expect(result.outcome).toBe('pass');
    expect(result.observations.map((o) => o.key)).toEqual(['input:/feedback:message']);
  });

  it('has no verdict when a declared route refuses the posts and nothing leaked', async () => {
    const plan = await planFor();
    const probe = { ...allAccepted(plan.submissions.length), submissions: plan.submissions.map(() => ({ status: 404 })) };
    const result = inputLoggingResult(input(plan, { probe }));
    expectValidResult(result);
    expect(result.outcome).toBe('error');
    expect(result.summary).toBe('The app did not accept every declared input, so the check has no verdict.');
    expect(result.reason).toContain('4 submissions of 4 were not accepted: POST /notes answered HTTP 404');
  });

  it('still fails when some posts were refused but an entry leaked, counting only what it can confirm', async () => {
    const plan = await planFor({ signIn: null, inputs: [{ path: '/a', label: 'A', fields: ['x'] }, { path: '/b', label: 'B', fields: ['y'] }] });
    const statuses = plan.submissions.map((s) => (s.path === '/a' ? { status: 200, accepted: true } : { status: 500 }));
    const leaked = plan.writings.find((w) => w.path === '/a')!;
    const result = inputLoggingResult(input(plan, { probe: { reachable: true, signIn: null, submissions: statuses, error: null }, output: logLine(leaked) }));
    expectValidResult(result);
    expect(result.outcome).toBe('fail');
    expect(result.observations.map((o) => o.key)).toEqual(['input:/a:x']);
    expect(result.summary).toContain('1 field could not be confirmed because the app did not accept the submission.');
  });

  describe('when an answer does not show that the app took the entry', () => {
    const FORM: InputManifest = { signIn: null, inputs: [{ path: '/contact', label: 'Contact', fields: ['message'] }] };
    const DECLARED: InputManifest = { signIn: null, inputs: [{ ...FORM.inputs[0]!, accepted: { status: 303, location: '/thanks' } }] };
    /**
     * The result when the app answers the four entries with `answers`, the last one for all that are
     * left. A `location` is given as the app sends it, and reaches the lab as the probe shows it.
     */
    async function answering(answers: InputProbeResult['submissions'], manifest = FORM) {
      const plan = await planFor(manifest);
      const submissions = plan.submissions.map((_, i) => answers[Math.min(i, answers.length - 1)]!);
      const targets = submissions.flatMap(({ location }) => location ?? []);
      const shown = shownTargets(targets, new Set(['contact']));
      const probe = { ...allAccepted(0, null), submissions: submissions.map((answer) => (answer.location === undefined ? answer : { ...answer, location: shown.shift()! })) };
      const result = inputLoggingResult(input(plan, { probe }));
      expectValidResult(result);
      return result;
    }

    it('one entry that was not answered as declared is enough for no verdict', async () => {
      const result = await answering([{ status: 303, accepted: false, location: '/contact?error=1' }, { status: 303, accepted: true, location: '/thanks' }], DECLARED);
      expect(result.outcome).toBe('error');
      expect(result.observations).toEqual([]);
      expect(result.reason).toContain('answered HTTP 303 with a redirect to /contact?error=1, but bugfinder.json declares "accepted": {"status":303,"location":"/thanks"}');
    });

    it('names both answers, and not one line for both, when the app gave two kinds', async () => {
      const { reason } = await answering([{ status: 303, location: '/contact?error=1' }, { status: 303, location: '/thanks' }]);
      expect(reason).toContain('add "accepted": {"status":303,"location":"/contact?error=1"} or "accepted": {"status":303,"location":"/thanks"}, whichever is what the app answers when it takes an entry');
    });

    it('says how to declare an address the lab does not show, and that another host cannot be declared', async () => {
      const { reason } = await answering([{ status: 303 }]);
      expect(reason).toContain('answered HTTP 303 with a redirect that names no page of the app, or one whose address the lab does not show here (too long, unusual, or with a value of the session in it)');
      expect(reason).toContain('add "accepted": {"status":303,"location":"..."} with its path and query, and "*" for an id or a part made from the entry, as in "/notes/*". A redirect to another host cannot be declared.');
    });

    it('names one line with a star for ids, also when some have no digit', async () => {
      const { reason } = await answering(['aBcDeFgH', 'x7Kd92Lm', 'QwErTyUi', 'pLm4kJhg'].map((id) => ({ status: 303, location: `/n/${id}` })));
      expect(reason).toContain('add "accepted": {"status":303,"location":"/n/*"} if that is what the app answers');
    });

    it('names a line that can work for the entries that were taken when others were refused', async () => {
      const { reason } = await answering([{ status: 303, location: '/notes/new' }, { status: 303, location: '/notes/1' }, { status: 303, location: '/notes/2' }, { status: 303, location: '/notes/new' }]);
      expect(reason).toContain('add "accepted": {"status":303,"location":"/notes/new"} or "accepted": {"status":303,"location":"/notes/*"}, whichever is');
    });

    it('does not name one line for a number that several entries share, which may tell refused from taken', async () => {
      const { reason } = await answering([0, 1, 1, 0].map((saved) => ({ status: 303, location: `/contact?saved=${saved}` })));
      expect(reason).toContain('add "accepted": {"status":303,"location":"/contact?saved=0"} or "accepted": {"status":303,"location":"/contact?saved=1"}, whichever is');
    });

    it('says what can be declared when each entry led to another word', async () => {
      const { reason } = await answering(['milk', 'garden', 'a-trip', 'bills-to-pay'].map((slug) => ({ status: 303, location: `/n/${slug}` })));
      expect(reason).toContain('If the app answers each entry in another way, only a difference in an id can be declared: "*" stands for it in "location", as in "/notes/*".');
    });

    it('says that a star stands for an id when the app answered with a word there', async () => {
      const starred: InputManifest = { signIn: null, inputs: [{ ...FORM.inputs[0]!, accepted: { status: 303, location: '/notes/*' } }] };
      const { reason } = await answering([{ status: 303, accepted: false, location: '/notes/new', wordForStar: true }], starred);
      expect(reason).toContain('with a redirect to /notes/new, but bugfinder.json declares "accepted": {"status":303,"location":"/notes/*"}. "*" stands for an id, not for a word such as "new".');
    });

    it('says so when the lab sent the declared text itself', async () => {
      const polite: InputManifest = { signIn: null, inputs: [{ ...FORM.inputs[0]!, fixed: { subject: 'Thank you' }, accepted: { status: 200, text: 'Thank you' } }] };
      const { reason } = await answering([{ status: 200, accepted: false }], polite);
      expect(reason).toContain('but the text of "accepted": {"status":200,"text":"Thank you"} is also in an entry or a "fixed" value the lab sent, and a form shown again may repeat that. Declare a text that nobody would type there');
    });

    it.each(['/authors', '/sessions', '/account/password', '/api-keys', '/tokens', '/settings/author'])('regression: names the whole line for an address that ends in a word like %s', async (location) => {
      const { reason } = await answering([{ status: 303, location }]);
      expect(reason).toContain(`with a redirect to ${location}: add "accepted": {"status":303,"location":"${location}"} if that is what the app answers when it takes an entry.`);
      expect(reason).not.toContain('[redacted]');
    });

    it.each([
      ['/notes?session=1', '/notes?session=1'],
      ['/login?auth=failed', '/login?auth=failed'],
      ['/n/8f14e45fceea167a', '/n/*'],
    ])('names a line that can be copied for %s', async (location, line) => {
      const { reason } = await answering([{ status: 303, location }]);
      expect(reason).toContain(`with a redirect to ${line}: add "accepted": {"status":303,"location":"${line}"} if that is`);
      expect(reason).not.toContain('[hidden]');
    });

    it('regression: a private value in the address is not in the result, which says that a part is missing', async () => {
      const { reason, ...rest } = await answering([{ status: 303, location: '/thanks/jane-doe?mail=jane.doe%40example.org' }]);
      expect(reason).toContain('{"status":303,"location":"/thanks/[hidden]?mail=[hidden]"}');
      expect(reason).toContain('"[hidden]" stands for a part of the address that the lab does not store, because it could be private: write it as the app sends it.');
      expect(JSON.stringify([reason, rest])).not.toMatch(/jane|example\.org/i);
    });

    it('regression: names only whole lines, and says how many inputs need one too', async () => {
      const paths = ['/contact', '/feedback', '/notes', '/tickets', '/comments'];
      const plan = await planFor({ signIn: null, inputs: paths.map((path) => ({ path, label: path, fields: ['message'] })) });
      const probe = { ...allAccepted(0, null), submissions: plan.submissions.map((s) => ({ status: 303, location: `${s.path}?saved=1` })) };
      const reason = inputLoggingResult(input(plan, { probe })).reason!;
      expect(reason.length).toBeLessThanOrEqual(1000);
      const lines = [...reason.matchAll(/POST (\S+) answered HTTP 303 with a redirect to \S+: add "accepted": (\{[^}]*\}) if that is what the app answers when it takes an entry\./g)];
      expect(lines.map(([, path, line]) => [path, JSON.parse(line!)])).toEqual(paths.slice(0, 3).map((path) => [path, { status: 303, location: `${path}?saved=1` }]));
      expect(reason.match(/POST /g)).toHaveLength(3);
      expect(reason).toContain('an entry. 2 more declared inputs need a change in bugfinder.json too. An app can answer');
    });

    it('asks for the other path when the app wants the same post there', async () => {
      const { reason } = await answering([{ status: 308, location: '/contact/' }]);
      expect(reason).toContain('answered HTTP 308 with a redirect to /contact/, which asks for the same post there: declare that path instead');
    });

    it('keeps the advice whole when the app answers with long addresses', async () => {
      const manifest = { signIn: null, inputs: ['/a', '/b', '/c', '/d', '/e'].map((path) => ({ path, label: path, fields: ['message'] })) };
      const { reason } = await answering([{ status: 303, location: `/done/${'a'.repeat(180)}` }], manifest);
      expect(reason!.length).toBeLessThanOrEqual(1000);
      expect(reason).toContain('POST /a answered HTTP 303');
      expect(reason).toMatch(/"fixed": \{"email":"lab@example\.com"\}\.$/);
    });

    it('removes a secret and a marker from the address it names', async () => {
      const secret = 'q8Zr2LmN5tVx7Yb3Kd9Wf1Hs4Gj6Pc0A';
      const { reason } = await answering([{ status: 303, location: `/done?token=${secret}&q=bfm-0123456789abcdef` }]);
      expect(reason).toContain('/done?token=');
      expect(reason).not.toContain(secret);
      expect(reason).not.toContain('0123456789abcdef');
    });
  });

  it('has no verdict when the app did not start, and masks the password in its last output', async () => {
    const plan = await planFor();
    const result = inputLoggingResult(
      input(plan, { probe: { reachable: false, signIn: null, submissions: [], error: 'no HTTP response within 5000 ms' }, output: `unknown config ${PASSWORD}\nError: Cannot find module './lib/note-store'\n`, exitCode: 1 }),
    );
    expectValidResult(result);
    expect(result.outcome).toBe('error');
    expect(result.reason).toContain('The app did not start within 5 seconds (it exited with code 1).');
    expect(result.reason).toContain("Cannot find module './lib/note-store'");
    expect(result.reason).toContain('[password]');
    expect(result.reason).not.toContain(PASSWORD);
  });

  it('has no verdict when the declared sign-in fails or gets no answer', async () => {
    const plan = await planFor();
    const refused = inputLoggingResult(input(plan, { probe: { reachable: true, signIn: { status: 401, cookieCount: 0 }, submissions: [], error: null } }));
    expectValidResult(refused);
    expect(refused.outcome).toBe('error');
    expect(refused.reason).toContain('(POST /login) answered HTTP 401');
    const silent = inputLoggingResult(input(plan, { probe: { reachable: true, signIn: null, submissions: [], error: 'sign-in request failed: request timed out' } }));
    expect(silent.outcome).toBe('error');
    expect(silent.reason).toContain('got no response (sign-in request failed: request timed out)');
  });

  it('has no verdict when the output was cut off and nothing was found in the kept part', async () => {
    const plan = await planFor();
    const result = inputLoggingResult(input(plan, { outputComplete: false }));
    expectValidResult(result);
    expect(result.outcome).toBe('error');
    const leaked = inputLoggingResult(input(plan, { outputComplete: false, output: logLine(plan.writings[0]!) }));
    expect(leaked.outcome).toBe('fail');
  });
});

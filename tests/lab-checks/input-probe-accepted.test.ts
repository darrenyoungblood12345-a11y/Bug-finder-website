import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { inputPlanProblem, isId, matchLocation, matchLocations, runInputProbe, sendsText, shownTargets, type InputAccepted, type InputSubmission } from '../../lab-probe/probe.mjs';
import { withinMs } from './time-limit.ts';

let server: Server | null = null;
async function stop(): Promise<void> {
  const running = server;
  server = null;
  if (running) await new Promise<void>((resolve) => running.close(() => resolve()).closeAllConnections());
}
afterEach(stop);

const LOGIN = { path: '/login', usernameField: 'user', passwordField: 'pass' };

/** Posts one entry to an app; `answer` answers it. Gives what the probe reports and the bodies the form got. */
async function post(answer: (res: ServerResponse) => void, submission: { accepted?: InputAccepted; fixed?: Record<string, string>; fields?: Record<string, string> }, { requestTimeoutMs = 2000, signIn = null as typeof LOGIN | null, password = 'p', later = [] as InputSubmission[] } = {}) {
  await stop();
  const bodies: string[] = [];
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method !== 'POST') return void res.end('ok');
      if (req.url === LOGIN.path) return void res.writeHead(302, { location: '/', 'set-cookie': 'sid=synthetic-session-1' }).end();
      bodies.push(body);
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const probe = await runInputProbe({ baseUrl, username: 'u', password, signIn, submissions: [{ path: '/forms/contact', fields: { body: 'hello' }, ...submission }, ...later], startupTimeoutMs: 2000, requestTimeoutMs });
  return { probe, answered: probe.submissions[0]!, bodies };
}

const leadsTo = (location: string, status = 303) => (res: ServerResponse) => void res.writeHead(status, { location }).end();
const shows = (...chunks: string[]) => (res: ServerResponse) => {
  res.writeHead(200);
  for (const chunk of chunks) res.write(chunk);
  res.end();
};

describe('the probe compares an answer with the declared one', () => {
  it.each([
    ['the declared path', '/notes', '/notes', true],
    ['a path relative to the form', 'thanks', '/forms/thanks', true],
    ['another path', '/notes', '/drafts', false],
    ['a query that was not declared', '/notes?error=1', '/notes', false],
    ['the declared query', '/notes?saved=1', '/notes?saved=1', true],
    ['a fragment, which the app never sees', '/notes#last', '/notes', true],
    ['an id where a star stands', '/notes/17', '/notes/*', true],
    ['another host', 'https://example.org/notes', '/notes', false],
  ])('a redirect to %s', async (_name, location, declared, expected) => {
    expect((await post(leadsTo(location), { accepted: { status: 303, location: declared } })).answered.accepted).toBe(expected);
  });

  it('another status is another answer, wherever it leads', async () => {
    expect((await post(leadsTo('/notes', 302), { accepted: { status: 303, location: '/notes' } })).answered.accepted).toBe(false);
  });

  it('says nothing about an answer when none is declared', async () => {
    expect((await post(leadsTo('/notes'), {})).answered).toEqual({ status: 303, toSignIn: false, location: '/notes' });
  });

  it.each([
    ['a long address', `/notes?next=${'a'.repeat(300)}`],
    ['an address with other characters than plain ones', "/it's"],
    ['another host', 'https://example.org/notes'],
    ['one with the session cookie it set in it', '/account?s=abcdef-0123456789', 'sid=abcdef-0123456789; Path=/'],
    ['one with the id of a signed session cookie in it', '/account?s=abcdef-0123456789', 'sid=s%3Aabcdef-0123456789.c2lnbmF0dXJl; Path=/'],
    ['one with the password in it', '/account?p=synthetic%2Bpassword'],
  ])('does not report where a redirect leads when it is %s', async (_name, location, cookie?: string) => {
    const answer = (res: ServerResponse) => void res.writeHead(303, { location, ...(cookie ? { 'set-cookie': cookie } : {}) }).end();
    const { probe, answered } = await post(answer, {}, { password: 'synthetic+password' });
    expect(answered).toEqual({ status: 303, toSignIn: false });
    expect(JSON.stringify(probe)).not.toContain('0123456789');
  });

  it('does not report the cookie of the sign-in in an address, and still compares the address', async () => {
    const accepted = { status: 303, location: '/account?s=*' };
    const { answered } = await post(leadsTo('/account?s=synthetic-session-1'), { accepted }, { signIn: LOGIN });
    expect(answered).toEqual({ status: 303, toSignIn: false, accepted: true });
  });

  it('nor when the answer replaces that cookie', async () => {
    const answer = (res: ServerResponse) => void res.writeHead(303, { location: '/account?was=synthetic-session-1', 'set-cookie': 'sid=synthetic-session-2' }).end();
    expect((await post(answer, {}, { signIn: LOGIN })).answered).toEqual({ status: 303, toSignIn: false });
  });

  it('still reports an address that has a short cookie value in it by chance', async () => {
    const answer = (res: ServerResponse) => void res.writeHead(303, { location: '/notes/12', 'set-cookie': 'seen=12' }).end();
    expect((await post(answer, {})).answered.location).toBe('/notes/12');
  });

  it.each([
    ['in the entry', { fields: { body: 'Thank you for the quick help' } }],
    ['in a fixed value', { fixed: { subject: 'Thank you' } }],
  ])('regression: the declared text does not count when it is %s, which a form shown again repeats', async (_name, submission) => {
    const page = shows('<form>Enter a valid email<textarea>Thank you for the quick help</textarea></form>');
    expect((await post(page, { ...submission, accepted: { status: 200, text: 'Thank you' } })).answered.accepted).toBe(false);
  });

  it('the declared text does not count when it is in another entry, which a list of entries repeats', async () => {
    const later = [{ path: '/forms/contact', fields: { body: 'Thank you' } }];
    const page = shows('<form>Enter a valid email</form><li>Thank you</li>');
    expect((await post(page, { accepted: { status: 200, text: 'Thank you' } }, { later })).answered.accepted).toBe(false);
  });

  it('regression: a star does not take the page of the form for a note', async () => {
    const accepted = { status: 303, location: '/notes/*' };
    expect((await post(leadsTo('/notes/new'), { accepted })).answered).toEqual({ status: 303, toSignIn: false, accepted: false, location: '/notes/new', wordForStar: true });
  });

  it('looks for the declared text on the page, also where two parts of it meet, and never reports the page', async () => {
    const accepted = { status: 200, text: 'Thank you, café' };
    expect((await post(shows('<p>Thank you, café</p>'), { accepted })).answered).toEqual({ status: 200, toSignIn: false, accepted: true });
    const slow = (res: ServerResponse) => {
      res.writeHead(200);
      res.write('x'.repeat(1000) + 'Thank y');
      setTimeout(() => res.end('ou, café'), 50);
    };
    expect((await post(slow, { accepted })).answered.accepted).toBe(true);
    const refused = await post(shows('<form>Enter a valid email</form>'), { accepted });
    expect(refused.answered).toEqual({ status: 200, toSignIn: false, accepted: false });
    expect(JSON.stringify(refused.probe)).not.toContain('valid email');
  });

  it('reads no more than the start of a page', async () => {
    const accepted = { status: 200, text: 'Thank you' };
    expect((await post(shows('x'.repeat(200 * 1024), 'Thank you'), { accepted })).answered.accepted).toBe(true);
    expect((await post(shows('x'.repeat(300 * 1024), 'Thank you'), { accepted })).answered.accepted).toBe(false);
  });

  it('stops there when a page goes on, long before the time of the request is over', async () => {
    const goesOn = (res: ServerResponse) => {
      res.writeHead(200);
      const more = setInterval(() => res.write('x'.repeat(64 * 1024)), 5);
      res.on('close', () => clearInterval(more));
    };
    const started = performance.now();
    const { answered } = await post(goesOn, { accepted: { status: 200, text: 'Thank you' } }, { requestTimeoutMs: 20_000 });
    expect(answered.accepted).toBe(false);
    expect(performance.now() - started).toBeLessThan(withinMs(1000));
  });

  it('a page that never ends costs the time of one request and does not count', async () => {
    const endless = (res: ServerResponse) => {
      res.writeHead(200);
      res.write('<p>almost');
    };
    const started = performance.now();
    const { answered } = await post(endless, { accepted: { status: 200, text: 'Thank you' } }, { requestTimeoutMs: 300 });
    expect(answered).toEqual({ status: 200, toSignIn: false, accepted: false });
    expect(performance.now() - started).toBeLessThan(withinMs(1500));
  });

  it('sends fixed fields as they are along with the entry', async () => {
    const { bodies } = await post(leadsTo('/notes'), { fixed: { email: 'lab@example.com', plan: 'free' } });
    expect(bodies.map((body) => Object.fromEntries(new URLSearchParams(body)))).toEqual([{ email: 'lab@example.com', plan: 'free', body: 'hello' }]);
  });

  it('sends them with the posts that confirm the session too, or a form that needs them would refuse those', async () => {
    const { bodies, probe } = await post(leadsTo('/notes'), { fixed: { email: 'lab@example.com' } }, { signIn: LOGIN });
    expect(probe.controlSignedIn).toEqual({ status: 303, toSignIn: false });
    const sent = bodies.map((body) => Object.fromEntries(new URLSearchParams(body)));
    expect(sent.length).toBeGreaterThan(3);
    expect(sent.every(({ email }) => email === 'lab@example.com')).toBe(true);
  });
});

describe('a star in a declared location', () => {
  it.each([
    ['/notes/*', '/notes/17', true],
    ['/notes/*', '/notes/', false],
    ['/notes/*', '/notes/17/edit', false],
    ['/notes/*', '/notes/17?error=1', false],
    ['/notes/*/edit', '/notes/17/edit', true],
    ['/notes?id=*', '/notes?id=17', true],
    ['/notes?id=*', '/notes?id=17&error=1', false],
    ['/notes?id=*&saved=1', '/notes?id=17&saved=1', true],
    ['/*/*', '/a/b', true],
    ['/*/*', '/a', false],
    ['/a*a', '/aba', true],
    ['/a*a', '/aa', false],
    ['/a*a', '/aaaa', true],
    ['/a*b*c', '/a1b2b3c', true],
    ['/a**', '/ab', false],
    ['/a**', '/abc', true],
    ['/notes', '/notes', true],
    ['/notes', '/notes/17', false],
  ])('%s and %s: %s', (pattern, target, expected) => {
    expect(matchLocation(pattern, target) !== null).toBe(expected);
  });

  it('agrees with a plain pattern on every short address', () => {
    const wordsOf = (alphabet: string[], length: number): string[] => (length === 0 ? [''] : wordsOf(alphabet, length - 1).flatMap((word) => [word, ...alphabet.map((ch) => word + ch)]));
    const targets = [...new Set(wordsOf(['a', 'b', '/', '&'], 5))];
    for (const pattern of new Set(wordsOf(['a', 'b', '*', '/'], 4))) {
      const plain = new RegExp(`^${pattern.replaceAll('*', '[^/?&]+')}$`);
      const wrong = targets.filter((target) => (matchLocation(pattern, target) !== null) !== plain.test(target));
      expect(wrong, pattern).toEqual([]);
    }
  });

  it('takes a hostile pattern and address in milliseconds', () => {
    const target = `/${'a'.repeat(2046)}b`;
    for (const pattern of [`/${'*a'.repeat(99)}`, `/${'*'.repeat(199)}`, `/${'a*'.repeat(99)}`, `/*${'a'.repeat(197)}c`]) {
      const started = performance.now();
      matchLocation(pattern, target);
      expect(performance.now() - started).toBeLessThan(withinMs(50));
    }
  });
});

describe('what a star stands for is an id', () => {
  const REFUSED = '/notes/new';

  it.each([
    ['numbers', ['/notes/1', '/notes/2', '/notes/10', '/notes/11'], [true, true, true, true]],
    ['the same number for all, such as that of a user', ['/notes/7', '/notes/7', '/notes/7', '/notes/7'], [true, true, true, true]],
    ['random letters, some without a digit', ['/notes/aBcDeFgH', '/notes/x7Kd92Lm', '/notes/QwErTyUi', '/notes/pLm4kJhg'], [true, true, true, true]],
    ['a word for all', [REFUSED, REFUSED, REFUSED, REFUSED], [false, false, false, false]],
    ['a word for one', ['/notes/1', REFUSED, '/notes/2', '/notes/3'], [true, false, true, true]],
    ['a word as long as the numbers', ['/notes/101', REFUSED, '/notes/102', '/notes/103'], [true, false, true, true]],
    ['a word as the only match', [REFUSED, null, '/contact', '/contact'], [false, false, false, false]],
    ['words of different lengths', ['/notes/error', '/notes/invalid', '/notes/new', '/notes/failed'], [false, false, false, false]],
    ['a word in letters that are percent-encoded', ['/notes/cr%C3%A9er', '/notes/cr%C3%A9er'], [false, false]],
  ])('%s', (_name, targets, expected) => {
    expect(matchLocations('/notes/*', targets)).toEqual(expected);
  });

  it('for every star of the address', () => {
    expect(matchLocations('/notes/*?by=*', ['/notes/1?by=7', '/notes/2?by=nobody'])).toEqual([true, false]);
  });

  it('is told in milliseconds for a hostile text', () => {
    for (const text of ['%'.repeat(100_000), '%e'.repeat(50_000), 'a'.repeat(100_000)]) {
      const started = performance.now();
      isId(text, [text.slice(1), text]);
      expect(performance.now() - started).toBeLessThan(withinMs(50));
    }
  });
});

describe('what is reported of an address', () => {
  const shown = (targets: string[], known: string[] = []) => shownTargets(targets, new Set(known));

  it.each([
    ['the words of routes', '/notes/new?error=email&saved=1', '/notes/new?error=email&saved=1'],
    ['words that are written together', '/savedNotes/thank-you', '/savedNotes/thank-you'],
    ['a short number', '/notes/12', '/notes/12'],
    ['a name in the path', '/customers/jane-doe', '/customers/[hidden]'],
    ['a name in the query', '/thanks?name=Jane+Doe', '/thanks?name=[hidden]'],
    ['an email address, encoded or not', '/thanks?email=jane%40example.org&to=jane@example.org', '/thanks?email=[hidden]&to=[hidden]'],
    ['a name that is a usual word but for its other half', '/thanks/new-jane', '/thanks/[hidden]'],
    ['a parameter of an unknown name', '/thanks?jane=1', '/thanks?[hidden]'],
    ['initials', '/thanks?by=jd', '/thanks?by=[hidden]'],
    ['a phone number', '/thanks?phone=5550123', '/thanks?phone=*'],
    ['a token', '/thanks?token=q8Zr2LmN5tVx7Yb3', '/thanks?token=*'],
    ['a token of words', '/reset/correct-horse-battery', '/reset/[hidden]'],
    ['a name in letters of another alphabet', '/thanks/%D0%B8%D0%B2%D0%B0%D0%BD', '/thanks/[hidden]'],
    ['a broken escape', '/thanks/%zz', '/thanks/[hidden]'],
  ])('%s', (_name, target, expected) => {
    expect(shown([target])).toEqual([expected]);
  });

  it('shows the words that the repository declared', () => {
    expect(shown(['/recepten/nieuw'])).toEqual(['/[hidden]/[hidden]']);
    expect(shown(['/recepten/nieuw'], ['recepten', 'nieuw'])).toEqual(['/recepten/nieuw']);
  });

  it('puts a star only where it covers the answer', () => {
    expect(shown(['/notes/1', '/notes/2', '/notes/new'])).toEqual(['/notes/*', '/notes/*', '/notes/new']);
    expect(shown(['/notes/1?by=7', '/notes/2?by=nobody'])).toEqual(['/notes/*?by=*', '/notes/*?by=[hidden]']);
    for (const targets of [['/n/aB3dE', '/n/xY7zW'], ['/t?id=101&k=5', '/t?id=102&k=6'], ['/t/0a1b2c3d']]) {
      const texts = shown(targets);
      texts.forEach((text, i) => expect(matchLocations(text, targets)[i], text).toBe(true));
    }
  });

  it('takes a hostile address in milliseconds', () => {
    for (const target of [`/${'a'.repeat(199)}`, `/${'%'.repeat(199)}`, `/${'aB'.repeat(99)}`, '/?&'.repeat(66), `/${'1-'.repeat(99)}`]) {
      const started = performance.now();
      shown(Array.from({ length: 40 }, () => target));
      expect(performance.now() - started).toBeLessThan(withinMs(100));
    }
  });

  it('regression: the report of a redirect has no private value of the app in it, and still says whether it is the declared answer', async () => {
    const target = '/thanks/jane-doe?email=jane%40example.org&ref=q8Zr2LmN5tVx7Yb3';
    const { probe, answered } = await post(leadsTo(target), { accepted: { status: 303, location: '/thanks/jane-doe?email=jane%40example.org&ref=*' } });
    expect(answered.accepted).toBe(true);
    const undeclared = await post(leadsTo(target), {});
    expect(undeclared.answered).toEqual({ status: 303, toSignIn: false, location: '/thanks/[hidden]?email=[hidden]&ref=*' });
    expect(JSON.stringify([undeclared.probe])).not.toMatch(/jane|doe|example|q8Zr2/i);
    expect(JSON.stringify(probe)).not.toContain('q8Zr2');
  });
});

describe('a text the lab sends itself', () => {
  const sent = [{ path: '/n', fields: { body: "We'll meet & talk" }, fixed: { plan: 'free' } }, { path: '/n', fields: { body: 'Thank you' } }];

  it.each([
    ['is in an entry', 'Thank', true],
    ['is in a fixed value', 'free', true],
    ['is in an entry once its HTML escapes are read', 'We&#39;ll meet &amp; talk', true],
    ['is in no entry with its tag', '<h1>Thank you</h1>', false],
    ['is in no entry', 'Message sent', false],
  ])('%s', (_name, text, expected) => {
    expect(sendsText(sent, text)).toBe(expected);
  });

  it('reads any escape without failing', () => {
    expect(sendsText(sent, '&#999999;&#xfffff;&#0;&#xd800;&nothing;')).toBe(false);
  });
});

describe('the plan the probe takes', () => {
  const planWith = (submission: Record<string, unknown>) => inputPlanProblem({ signIn: null, submissions: [{ path: '/n', fields: { body: 'x' }, ...submission }] });

  it('may have fixed fields and an accepted answer', () => {
    for (const accepted of [{ status: 303, location: '/notes' }, { status: 200, text: 'Saved' }, { status: 201 }, { status: 201, text: 'Saved' }]) {
      expect(planWith({ fixed: { email: 'lab@example.com' }, accepted })).toBeNull();
    }
  });

  it.each([
    ['a field that is tested too', { fixed: { body: 'y' } }],
    ['a reserved name', { fixed: JSON.parse('{"__proto__":"x"}') }],
    ['a value that is no text', { fixed: { a: 1 } }],
    ['too many', { fixed: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, 'x'])) }],
    ['a list', { fixed: ['a'] }],
  ])('may not have as fixed fields: %s', (_name, submission) => {
    expect(planWith(submission)).toMatch(/fixed field/);
  });

  it.each([
    ['a redirect without where it leads', { status: 303 }],
    ['HTTP 200 without a text', { status: 200 }],
    ['a client error', { status: 422, text: 'x' }],
    ['a location that is no path', { status: 303, location: 'https://example.org/' }],
    ['a location for a page', { status: 200, location: '/notes', text: 'x' }],
    ['a text for a redirect', { status: 303, location: '/notes', text: 'x' }],
    ['a text that is too long', { status: 200, text: 'x'.repeat(201) }],
    ['nothing', null],
  ])('may not have as accepted answer: %s', (_name, accepted) => {
    expect(planWith({ accepted })).toBe('a submission has an invalid accepted answer');
  });
});

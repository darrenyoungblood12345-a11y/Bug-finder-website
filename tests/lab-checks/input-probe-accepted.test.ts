import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { inputPlanProblem, matchesLocation, runInputProbe, type InputAccepted } from '../../lab-probe/probe.mjs';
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
async function post(answer: (res: ServerResponse) => void, submission: { accepted?: InputAccepted; fixed?: Record<string, string> }, { requestTimeoutMs = 2000, signIn = null as typeof LOGIN | null } = {}) {
  await stop();
  const bodies: string[] = [];
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method !== 'POST') return void res.end('ok');
      if (req.url === LOGIN.path) return void res.writeHead(302, { location: '/', 'set-cookie': 'sid=synthetic' }).end();
      bodies.push(body);
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const probe = await runInputProbe({ baseUrl, username: 'u', password: 'p', signIn, submissions: [{ path: '/forms/contact', fields: { body: 'hello' }, ...submission }], startupTimeoutMs: 2000, requestTimeoutMs });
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
  ])('does not report where a redirect leads when it is %s', async (_name, location) => {
    expect((await post(leadsTo(location), {})).answered).toEqual({ status: 303, toSignIn: false });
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
    expect(matchesLocation(pattern, target)).toBe(expected);
  });

  it('agrees with a plain pattern on every short address', () => {
    const wordsOf = (alphabet: string[], length: number): string[] => (length === 0 ? [''] : wordsOf(alphabet, length - 1).flatMap((word) => [word, ...alphabet.map((ch) => word + ch)]));
    const targets = [...new Set(wordsOf(['a', 'b', '/', '&'], 5))];
    for (const pattern of new Set(wordsOf(['a', 'b', '*', '/'], 4))) {
      const plain = new RegExp(`^${pattern.replaceAll('*', '[^/?&]+')}$`);
      const wrong = targets.filter((target) => matchesLocation(pattern, target) !== plain.test(target));
      expect(wrong, pattern).toEqual([]);
    }
  });

  it('takes a hostile pattern and address in milliseconds', () => {
    const target = `/${'a'.repeat(2046)}b`;
    for (const pattern of [`/${'*a'.repeat(99)}`, `/${'*'.repeat(199)}`, `/${'a*'.repeat(99)}`, `/*${'a'.repeat(197)}c`]) {
      const started = performance.now();
      matchesLocation(pattern, target);
      expect(performance.now() - started).toBeLessThan(withinMs(50));
    }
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

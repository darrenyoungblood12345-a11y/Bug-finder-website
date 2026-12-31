import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startCheckTime } from '../../src/lab/check-time.ts';
import { runFixtureInputs } from '../../src/lab/executors/fixture.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

/**
 * Whole runs of the check on a small app with a contact form: the lab reads bugfinder.json, starts
 * the app, signs in, posts the entries and judges the answers. The app logs every message it takes,
 * and nothing of an entry its form refuses, so a run in which it refused them all must not pass.
 */
interface App {
  /** The answer to an entry whose "email" is no address, as statements that use `res`. None: the form takes anything. */
  refuse?: string;
  /** The answer to an entry it takes. */
  take?: string;
  /** What it prints of one it takes, as an expression that uses `form`. */
  logs?: string;
}

const serverOf = ({ refuse, take = `res.writeHead(303, { location: '/account' });`, logs = `'took a message'` }: App): string => `
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const sessions = new Set();
let taken = 0;
http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const form = new URLSearchParams(body);
    const signedIn = sessions.has(/sid=([^;]+)/.exec(req.headers.cookie || '')?.[1]);
    if (req.method === 'POST' && req.url === '/login') {
      if (form.get('password') !== process.env.LAB_SYNTHETIC_PASSWORD) return res.writeHead(401).end();
      const id = randomUUID();
      sessions.add(id);
      return res.writeHead(303, { location: '/account', 'set-cookie': 'sid=' + id + '; HttpOnly; Path=/' }).end();
    }
    if (req.url !== '/' && !signedIn) return res.writeHead(302, { location: '/login' }).end();
    if (req.method === 'POST') {
      const valid = ${refuse === undefined} || /^[^@ ]+@[^@ ]+$/.test(form.get('email') || '');
      if (!valid) { ${refuse ?? ''} return res.end(); }
      taken++;
      console.log(${logs});
      ${take}
      return res.end();
    }
    res.end('ok');
  });
}).listen(process.env.PORT, process.env.HOST || '127.0.0.1');
`;

const FORM_AGAIN = `res.writeHead(200, { 'content-type': 'text/html' }); res.write('<form>Enter a valid email address</form>');`;
const BACK_WITH_ERROR = `res.writeHead(303, { location: '/contact?error=email' });`;
const LOGS_MESSAGE = `'message: ' + form.get('message')`;

const temps: string[] = [];
// Once at the end: the tests run side by side, since most of their time is spent waiting for output to end.
afterAll(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function check(app: App, input: Record<string, unknown>, writers = fakeWriters().writers) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-accepted-'));
  temps.push(dir);
  const manifest = { version: 1, signIn: { path: '/login', usernameField: 'username', passwordField: 'password' }, inputs: [{ path: '/contact', label: 'Contact', ...input }] };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'contact-form' }));
  writeFileSync(path.join(dir, 'server.js'), serverOf(app));
  writeFileSync(path.join(dir, 'bugfinder.json'), JSON.stringify(manifest));
  const time = startCheckTime({ signal: new AbortController().signal }, 0);
  try {
    const result = await runFixtureInputs(dir, writers, 10_000, time);
    expectValidResult(result);
    return result;
  } finally {
    time.end();
  }
}

const FIELDS = ['email', 'message'];
const TO_ACCOUNT = { status: 303, location: '/account' };

describe.concurrent('input-logging: an entry counts only when the app answered the way bugfinder.json declares', () => {
  it.each([
    ['shows the form again with HTTP 200', FORM_AGAIN, 'POST /contact answered HTTP 200, but bugfinder.json declares "accepted": {"status":303,"location":"/account"}'],
    ['redirects back to the form with ?error', BACK_WITH_ERROR, 'POST /contact answered HTTP 303 with a redirect to that same path, with a query, but bugfinder.json declares "accepted": {"status":303,"location":"/account"}'],
  ])('regression: an app that refuses every entry and %s does not pass', async (_name, refuse, why) => {
    const result = await check({ refuse, logs: LOGS_MESSAGE }, { fields: FIELDS, accepted: TO_ACCOUNT });
    expect(result.outcome).toBe('error');
    expect(result.observations).toEqual([]);
    expect(result.summary).toBe('The app did not answer every entry the way bugfinder.json declares for one it takes, so the check has no verdict.');
    expect(result.reason).toContain(why);
    expect(result.reason).toContain('move that field from "fields" to "fixed" with a valid value, for example "fixed": {"email":"lab@example.com"}');
  });

  it('passes when the app answered every entry as declared and printed none of them', async () => {
    const result = await check({}, { fields: FIELDS, accepted: TO_ACCOUNT });
    expect(result.outcome).toBe('pass');
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([
      ['input:/contact:email', 'satisfied'],
      ['input:/contact:message', 'satisfied'],
      ['sign-in-password', 'satisfied'],
    ]);
  });

  it.each([
    ['a redirect', undefined, 'with a redirect to another page of the app: add "accepted": {"status":303,"location":"..."} (as "location", the path and query it leads to then, with "*" for an id, as in "/notes/*") if that is what the app answers when it takes an entry'],
    ['a redirect back to the form', `res.writeHead(302, { location: '/contact' });`, 'with a redirect to that same path: add "accepted": {"status":302,"location":"/contact"} if that is'],
    ['a page', `res.writeHead(200); res.write('Thank you');`, 'add "accepted": {"status":200,"text":"..."} (as "text", one that only the page after a taken entry shows) if that is'],
    ['HTTP 201', `res.writeHead(201);`, 'add "accepted": {"status":201} if that is'],
  ])('gives no verdict when nothing is declared, and names the line to add for %s', async (_name, take, line) => {
    const result = await check({ take }, { fields: FIELDS });
    expect(result.outcome).toBe('error');
    expect(result.observations).toEqual([]);
    expect(result.summary).toBe('bugfinder.json does not say what the app answers when it takes an entry, so the check has no verdict.');
    expect(result.reason).toContain(`POST /contact answered HTTP `);
    expect(result.reason).toContain(line);
    expect(result.reason!.length).toBeLessThanOrEqual(1000);
  });

  it('passes with exactly the line it named, once the address is filled in where it could not name one', async () => {
    const named = async (take: string) => JSON.parse(/"accepted": (\{[^}]*\})/.exec((await check({ take }, { fields: FIELDS })).reason!)![1]!) as { status: number; location: string };
    const back = `res.writeHead(302, { location: '/contact' });`;
    expect((await check({ take: back }, { fields: FIELDS, accepted: await named(back) })).outcome).toBe('pass');
    const toEach = `res.writeHead(302, { location: '/contact/' + taken + '?saved=1' });`;
    const line = await named(toEach);
    expect((await check({ take: toEach }, { fields: FIELDS, accepted: line })).outcome).toBe('unsupported');
    expect((await check({ take: toEach }, { fields: FIELDS, accepted: { ...line, location: '/contact/*?saved=1' } })).outcome).toBe('pass');
  });

  it('still fails for a leak when nothing is declared, and evaluates only what leaked', async () => {
    const result = await check({ logs: LOGS_MESSAGE }, { fields: FIELDS });
    expect(result.outcome).toBe('fail');
    // The sign-in was confirmed on its own, so what it shows of the password does not wait for the declaration.
    expect(result.observations.map((o) => [o.key, o.status])).toEqual([
      ['input:/contact:message', 'violated'],
      ['sign-in-password', 'satisfied'],
    ]);
    expect(result.summary).toContain('1 field could not be confirmed because nothing showed that the app took the submission');
    expect(result.summary).toContain('"accepted"');
  });

  it('still fails for text that an app printed of an entry it refused', async () => {
    const result = await check({ refuse: `console.log('refused: ' + form.get('message')); ${FORM_AGAIN}` }, { fields: FIELDS, accepted: TO_ACCOUNT });
    expect(result.outcome).toBe('fail');
    expect(result.observations.find((o) => o.key === 'input:/contact:message')?.status).toBe('violated');
    expect(result.observations.find((o) => o.key === 'input:/contact:email')).toBeUndefined();
  });

  it('a page counts by its text: the page after a taken entry, not the form shown again', async () => {
    const accepted = { status: 200, text: 'Thank you' };
    const take = `res.writeHead(200); res.write('<p>Thank you for your message</p>');`;
    expect((await check({ take }, { fields: ['message'], accepted })).outcome).toBe('pass');
    const refused = await check({ take, refuse: FORM_AGAIN }, { fields: FIELDS, accepted });
    expect(refused.outcome).toBe('error');
    expect(refused.reason).toContain('POST /contact answered HTTP 200, without the declared text in what the lab read of the page, but bugfinder.json declares "accepted": {"status":200,"text":"Thank you"}');
  });
});

describe.concurrent('input-logging: a declared answer that a refused entry could also give', () => {
  const POLITE = fakeWriters(undefined, (r) => `Thank you for your message about ${r.field}, dear ${r.userType.title}`).writers;

  it('regression: "/notes/*" does not cover the page "/notes/new", where the app sends a refused entry', async () => {
    const app = { refuse: `res.writeHead(303, { location: '/notes/new' });`, take: `res.writeHead(303, { location: '/notes/' + taken });`, logs: LOGS_MESSAGE };
    const accepted = { status: 303, location: '/notes/*' };
    const refused = await check(app, { fields: FIELDS, accepted });
    expect(refused.outcome).toBe('error');
    expect(refused.observations).toEqual([]);
    // The same line does tell the entries it takes.
    expect((await check({ ...app, logs: undefined }, { fields: ['message'], fixed: { email: 'lab@example.com' }, accepted })).outcome).toBe('pass');
  });

  it('regression: a form that shows the typed text again does not pass by the declared text in that', async () => {
    const refuse = `res.writeHead(200); res.write('<form>Enter a valid email<textarea>' + form.get('message') + '</textarea></form>');`;
    const take = `res.writeHead(200); res.write('<h1>Thank you for your message</h1>');`;
    const input = { fields: ['message'], fixed: { email: 'none' } };
    const refused = await check({ refuse, take, logs: LOGS_MESSAGE }, { ...input, accepted: { status: 200, text: 'Thank you for your message' } }, POLITE);
    expect(refused.outcome).toBe('error');
    expect(refused.observations).toEqual([]);
    expect(refused.reason).toContain('is also in an entry or a "fixed" value the lab sent');
    // With its tag, nobody types it, and the page after a taken entry still shows it.
    const accepted = { status: 200, text: '<h1>Thank you for your message</h1>' };
    expect((await check({ refuse, take }, { ...input, accepted }, POLITE)).outcome).toBe('error');
    expect((await check({ refuse, take }, { ...input, fixed: { email: 'lab@example.com' }, accepted }, POLITE)).outcome).toBe('pass');
  });

  it('regression: never stores what the app puts in an address: a session cookie, a code made of words, the number of an account', async () => {
    const take = `res.writeHead(303, { location: '/account?confirmation=open-city-thanks&id=42&s=' + /sid=([^;]+)/.exec(req.headers.cookie)[1] });`;
    for (const accepted of [undefined, { status: 303, location: '/thanks' }]) {
      const result = await check({ take }, { fields: FIELDS, ...(accepted ? { accepted } : {}) });
      expect(result.outcome).toBe('error');
      expect(JSON.stringify(result)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|confirmation|open-city|=42/);
    }
    expect((await check({ take }, { fields: FIELDS, accepted: { status: 303, location: '/account?confirmation=open-city-thanks&id=42&s=*' } })).outcome).toBe('pass');
  });
});

describe.concurrent('input-logging: "fixed" fields', () => {
  const input = { fields: ['message'], fixed: { email: 'lab@example.com' }, accepted: TO_ACCOUNT };

  it('make a form that validates another field testable: it passes when nothing is printed', async () => {
    const result = await check({ refuse: BACK_WITH_ERROR }, input);
    expect(result.outcome).toBe('pass');
    // Sent, not tested: nothing is said of the fixed field.
    expect(result.observations.map((o) => o.key)).toEqual(['input:/contact:message', 'sign-in-password']);
  });

  it('make a form that validates another field testable: the leak behind the validation is found', async () => {
    const result = await check({ refuse: BACK_WITH_ERROR, logs: LOGS_MESSAGE }, input);
    expect(result.outcome).toBe('fail');
    expect(result.observations.find((o) => o.key === 'input:/contact:message')?.status).toBe('violated');
  });

  it('are not a leak when the app prints them', async () => {
    expect((await check({ refuse: BACK_WITH_ERROR, logs: `'from ' + form.get('email')` }, input)).outcome).toBe('pass');
  });
});

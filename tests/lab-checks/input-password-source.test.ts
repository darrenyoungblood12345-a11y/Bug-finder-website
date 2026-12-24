import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { runInputProbe } from '../../lab-probe/probe.mjs';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import type { InputManifest } from '../../src/lab/checks/input-manifest.ts';
import { submissionsFrom, writeTraffic } from '../../src/lab/traffic.ts';
import { expectValidResult } from './helpers.ts';
import { fakeWriters } from './traffic-helpers.ts';

const USER = 'synthetic-user';
const PASSWORD = 'SyntheticPassword-0123456789abcd';
const SESSION = 'SessionValue-never-reported-0123456789';
const MANIFEST: InputManifest = {
  signIn: { path: '/login', usernameField: 'username', passwordField: 'password' },
  inputs: [{ path: '/notes', label: 'New note', fields: ['body'], accepted: { status: 201 } }],
};

let server: Server | null = null;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

/**
 * A real app with a working sign-in that logs no note text. `atStart` is printed before it
 * listens (as an app dumping its environment would), `onSignIn` while handling the sign-in.
 */
async function check(atStart: string[], onSignIn: (form: URLSearchParams) => string | null) {
  const lines = [...atStart];
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      if (req.method === 'POST' && req.url === '/login') {
        const line = onSignIn(form);
        if (line !== null) lines.push(line);
        if (form.get('password') !== PASSWORD) return void res.writeHead(401).end();
        res.writeHead(302, { Location: '/', 'Set-Cookie': `sid=${SESSION}; Path=/; HttpOnly` });
      } else if (req.method === 'POST') {
        res.statusCode = req.headers.cookie?.includes(SESSION) ? 201 : 401;
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { writers } = fakeWriters();
  const written = await writeTraffic(writers, MANIFEST.inputs, new AbortController().signal);
  if (!written.ok) throw new Error(written.reason);
  const submissions = submissionsFrom(written.writings, MANIFEST.inputs);
  // What the fixture executor does: keep what the app had printed when the sign-in was sent.
  let startupOutput: string | null = null;
  const probe = await runInputProbe({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    username: USER,
    password: PASSWORD,
    signIn: MANIFEST.signIn,
    submissions,
    startupTimeoutMs: 2000,
    onSignIn: () => {
      startupOutput = lines.join('\n');
    },
  });
  expect(probe.signInSentAt).toEqual(expect.any(Number));
  const result = inputLoggingResult({
    manifest: MANIFEST,
    writings: written.writings,
    submissions,
    probe,
    output: lines.join('\n'),
    outputComplete: true,
    startupOutput,
    password: PASSWORD,
    startupTimeoutMs: 2000,
    durationMs: 1,
  });
  expectValidResult(result);
  expect(JSON.stringify(result)).not.toContain(PASSWORD);
  return result;
}

describe('input-logging: where a printed password came from', () => {
  it('says the app printed a secret from its environment at start-up when the password was there before the sign-in', async () => {
    const result = await check([`config loaded ${JSON.stringify({ LAB_SYNTHETIC_PASSWORD: PASSWORD, PORT: '8080' })}`, 'listening'], () => 'sign-in ok');
    expect(result.outcome).toBe('fail');
    const password = result.observations.find((o) => o.key === 'sign-in-password')!;
    expect(password.status).toBe('violated');
    expect(password.title).toBe('Secret from the environment printed at start-up');
    expect(password.observed).toContain('at start-up, before the lab sent it to POST /login');
    expect(password.observed).not.toContain('The synthetic password sent to');
    expect(password.location).toEqual({ type: 'scenario', scenario: 'declared-input@1', step: 'app start-up' });
    expect(password.remediation).toContain('Do not print the environment');
    expect(result.summary).toBe('The app printed a secret from its environment (the sign-in password) at start-up to its logs.');
  });

  it('keeps the sign-in wording when the password first shows up while the sign-in is handled', async () => {
    const result = await check(['listening'], (form) => `POST /login ${form.toString()}`);
    expect(result.outcome).toBe('fail');
    const password = result.observations.find((o) => o.key === 'sign-in-password')!;
    expect(password.title).toBe('Sign-in password written to the logs');
    expect(password.observed).toBe('The synthetic password sent to POST /login appeared in the app output.');
    expect(result.summary).toBe('The app printed the sign-in password to its logs.');
  });

  it('passes when the password is printed nowhere', async () => {
    const result = await check(['listening'], () => 'sign-in ok');
    expect(result.outcome).toBe('pass');
  });
});

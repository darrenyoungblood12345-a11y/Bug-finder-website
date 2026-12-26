import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fixedClock } from '../../src/core/clock.ts';
import type { AppConfig } from '../../src/config.ts';
import { openStore } from '../../src/db/index.ts';

export const TEST_KEY = Buffer.alloc(32, 7).toString('base64');
export const FAKE_SECRET = 'test-session-secret-not-real-0123456789abcdef';
export const API = 'https://api.example.com';
export const WEB = 'https://github.example.com';

export function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

export function testConfig(overrides: { mode?: 'fixture' | 'live'; publicBaseUrl?: string; snapshotDir?: string; maxSnapshotBytes?: number; approvedRepos?: string[]; approveAnyRepo?: boolean; allowedLogins?: string[] } = {}): AppConfig {
  const mode = overrides.mode ?? 'live';
  const live = mode === 'live';
  return {
    mode,
    host: '127.0.0.1',
    port: 3000,
    publicBaseUrl: overrides.publicBaseUrl ?? 'https://bugs.example.com',
    dataDir: '/nonexistent',
    databasePath: ':memory:',
    snapshotDir: overrides.snapshotDir ?? '/nonexistent/snapshots',
    sessionSecret: FAKE_SECRET,
    sessionTtlSeconds: 3600,
    tokenEncryptionKey: live ? TEST_KEY : null,
    github: {
      appSlug: live ? 'example-app' : null,
      clientId: live ? 'Iv1.fakeclientid' : null,
      clientSecret: live ? 'fake-client-secret-value' : null,
      apiBaseUrl: API,
      webBaseUrl: WEB,
      allowedLogins: overrides.allowedLogins ?? [],
      // No list given: any account may sign in, as with ALLOWED_GITHUB_LOGINS=*.
      anyAccount: overrides.allowedLogins === undefined,
      approvedRepos: overrides.approvedRepos ?? ['example-org/approved-repo'],
      approveAnyRepo: overrides.approveAnyRepo ?? false,
      maxSnapshotBytes: overrides.maxSnapshotBytes ?? 1024 * 1024,
    },
    lab: { url: null, sharedSecret: null, requestTimeoutMs: 1000, pollIntervalMs: 1000 },
    reviews: { maxActivePerUser: 3 },
    model: { baseUrl: null, apiKey: null, name: null, contextTokens: 4096, maxOutputTokens: 256, timeoutMs: 1000 },
    traffic: { models: [] },
    hermes: { isolation: 'profiles', baseUrl: null, apiKey: null, agentKeySecret: null, managerUrl: null, managerSecret: null, managerTimeoutMs: 1000 },
  };
}

export function memoryStore() {
  const clock = fixedClock();
  const store = openStore({ path: ':memory:', clock });
  return { store, clock };
}

export interface RecordedRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: string | null;
  redirect: RequestInit['redirect'];
}

export type Handler = (req: RecordedRequest) => Response | Promise<Response>;

/** A fake fetch that records every request and answers through `handler`. */
export function fakeFetch(handler: Handler) {
  const calls: RecordedRequest[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const req: RecordedRequest = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
    };
    calls.push(req);
    return handler(req);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

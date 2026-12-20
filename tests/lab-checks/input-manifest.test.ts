import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readInputManifest } from '../../src/lab/checks/input-manifest.ts';

const temps: string[] = [];
function repoWith(manifest: unknown | string | null): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-manifest-'));
  temps.push(dir);
  if (manifest !== null) writeFileSync(path.join(dir, 'bugfinder.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SIGN_IN = { path: '/login', usernameField: 'username', passwordField: 'password' };
const VALID = { version: 1, signIn: SIGN_IN, inputs: [{ path: '/notes', label: 'New note', fields: ['title', 'body'] }] };

describe('bugfinder.json', () => {
  it('reads a valid file', async () => {
    const reading = await readInputManifest(repoWith(VALID));
    expect(reading).toEqual({ ok: true, manifest: { signIn: SIGN_IN, inputs: [{ path: '/notes', label: 'New note', fields: ['title', 'body'] }] } });
  });

  it('accepts an app without sign-in, and uses the path when there is no label', async () => {
    const reading = await readInputManifest(repoWith({ version: 1, signIn: null, inputs: [{ path: '/api/feedback', fields: ['message'] }] }));
    expect(reading).toEqual({ ok: true, manifest: { signIn: null, inputs: [{ path: '/api/feedback', label: '/api/feedback', fields: ['message'] }] } });
  });

  it('says what to add when the file is missing', async () => {
    const reading = await readInputManifest(repoWith(null));
    expect(reading.ok).toBe(false);
    if (reading.ok) return;
    expect(reading.reason).toContain('There is no bugfinder.json at the repository root.');
    expect(reading.reason).toContain('"signIn": null');
    expect(reading.reason.length).toBeLessThanOrEqual(1000);
  });

  it('refuses a file that is not JSON', async () => {
    const reading = await readInputManifest(repoWith('{ not json'));
    expect(reading).toMatchObject({ ok: false, reason: expect.stringContaining('could not be read as JSON') });
  });

  it.each([
    ['a host in the path', { ...VALID, inputs: [{ path: 'http://example.com/notes', fields: ['body'] }] }],
    ['a protocol-relative path', { ...VALID, inputs: [{ path: '//example.com/notes', fields: ['body'] }] }],
    ['a dot-dot segment', { ...VALID, inputs: [{ path: '/notes/../admin', fields: ['body'] }] }],
    ['a query string', { ...VALID, inputs: [{ path: '/notes?x=1', fields: ['body'] }] }],
    ['a bad field name', { ...VALID, inputs: [{ path: '/notes', fields: ['body text'] }] }],
    ['a repeated field', { ...VALID, inputs: [{ path: '/notes', fields: ['body', 'body'] }] }],
    ['the same field twice across inputs', { ...VALID, inputs: [{ path: '/notes', fields: ['body'] }, { path: '/notes', fields: ['body'] }] }],
    ['too many fields', { ...VALID, inputs: [{ path: '/a', fields: ['a', 'b', 'c', 'd', 'e'] }, { path: '/b', fields: ['a', 'b', 'c', 'd'] }] }],
    ['no inputs', { ...VALID, inputs: [] }],
    ['the same sign-in field twice', { ...VALID, signIn: { ...SIGN_IN, passwordField: 'username' } }],
    ['a missing signIn', { version: 1, inputs: VALID.inputs }],
    ['an unknown key', { ...VALID, extra: true }],
    ['another version', { ...VALID, version: 2 }],
  ])('refuses %s', async (_, manifest) => {
    const reading = await readInputManifest(repoWith(manifest));
    expect(reading.ok).toBe(false);
    if (!reading.ok) expect(reading.reason).toMatch(/bugfinder\.json is not valid/);
  });

  it('does not follow a link', async () => {
    const dir = repoWith(null);
    const elsewhere = repoWith(VALID);
    symlinkSync(path.join(elsewhere, 'bugfinder.json'), path.join(dir, 'bugfinder.json'));
    expect(await readInputManifest(dir)).toMatchObject({ ok: false, reason: expect.stringContaining('not a regular file') });
  });

  it('refuses a directory and a file that is too large', async () => {
    const dir = repoWith(null);
    mkdirSync(path.join(dir, 'bugfinder.json'));
    expect(await readInputManifest(dir)).toMatchObject({ ok: false, reason: expect.stringContaining('not a regular file') });
    const big = repoWith(' '.repeat(70 * 1024));
    expect(await readInputManifest(big)).toMatchObject({ ok: false, reason: expect.stringContaining('larger than 64 KB') });
  });
});

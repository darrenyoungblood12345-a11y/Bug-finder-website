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

describe('"fixed" and "accepted" in bugfinder.json', () => {
  const read = (over: Record<string, unknown>) => readInputManifest(repoWith({ version: 1, signIn: null, inputs: [{ path: '/contact', fields: ['message'], ...over }] }));
  const reasonOf = async (over: Record<string, unknown>) => {
    const reading = await read(over);
    if (reading.ok) throw new Error('was accepted');
    return reading.reason;
  };

  it.each([
    ['a redirect', { status: 303, location: '/contact/*?saved=1' }],
    ['a page', { status: 200, text: 'Thank you, we got your message' }],
    ['HTTP 201 alone', { status: 201 }],
    ['HTTP 201 with a text', { status: 201, text: '"id":' }],
  ])('reads an accepted answer: %s', async (_name, accepted) => {
    expect(await read({ accepted })).toEqual({ ok: true, manifest: { signIn: null, inputs: [{ path: '/contact', label: '/contact', fields: ['message'], accepted }] } });
  });

  it('reads fixed fields', async () => {
    const fixed = { email: 'lab@example.com', plan: '' };
    expect(await read({ fixed })).toMatchObject({ ok: true, manifest: { inputs: [{ fields: ['message'], fixed }] } });
  });

  it.each([
    ['a redirect without where it leads', { status: 303 }, 'inputs.0.accepted.location: is missing: a redirect needs the path it leads to when an entry was taken'],
    ['HTTP 200 without a text', { status: 200 }, 'inputs.0.accepted.text: is missing: an app can answer 200 with the form shown again'],
    ['a location with a page', { status: 200, text: 'Thank you', location: '/a' }, 'inputs.0.accepted.location: is only for a redirect'],
    ['a text with a redirect', { status: 303, text: 'Thank you', location: '/a' }, 'inputs.0.accepted.text: is not for a redirect'],
    ['an error status', { status: 422, text: 'x' }, 'must be from 200 to 399'],
    ['a text of spaces, which every page has', { status: 200, text: '  ' }, 'inputs.0.accepted.text: must be a text that only the page after a taken entry shows, with a letter or a digit in it'],
    ['the dots of the line the lab suggests, not filled in', { status: 200, text: '...' }, 'inputs.0.accepted.text: must be a text that only the page after a taken entry shows, with a letter or a digit in it'],
    ['the dots of the line the lab suggests as a location', { status: 303, location: '...' }, 'must be a path with its query'],
    ['a text that is too long', { status: 200, text: 'x'.repeat(201) }, 'inputs.0.accepted.text'],
    ['another host', { status: 303, location: 'https://example.org/notes' }, 'must be a path with its query, such as "/notes?saved=1"'],
    ['another host without a scheme', { status: 303, location: '//example.org/notes' }, 'must be a path with its query'],
    ['the mark of a line the lab suggests', { status: 303, location: '/thanks/[hidden]' }, 'write that part as the app sends it'],
    ['a fragment', { status: 303, location: '/notes#last' }, 'must be a path with its query'],
    ['dot segments, which no redirect target keeps', { status: 303, location: '/a/../notes' }, 'must be a path with its query'],
    ['a character that no redirect target has unencoded', { status: 303, location: '/notes?q=a b' }, 'percent-encoded'],
    ['a location that is too long', { status: 303, location: `/${'a'.repeat(200)}` }, 'inputs.0.accepted.location'],
    ['an unknown key', { status: 303, location: '/notes', header: 'x' }, 'header'],
  ])('refuses an accepted answer with %s and says why', async (_name, accepted, why) => {
    const reason = await reasonOf({ accepted });
    expect(reason).toContain('bugfinder.json is not valid');
    expect(reason).toContain(why);
  });

  it.each([
    ['a field that is tested too', { message: 'hello' }, 'has a field that "fields" lists too: a field is either tested or sent with a fixed value'],
    ['the reserved name __proto__', JSON.parse('{"__proto__":"x"}'), 'inputs.0.fixed.__proto__: is a reserved name'],
    ['the reserved name constructor', JSON.parse('{"constructor":"x"}'), 'is a reserved name'],
    ['a name no form field has', { 'a b': 'x' }, 'must be a form field name'],
    ['a number, by the name of its field', { email: 'lab@example.com', age: 42 }, 'inputs.0.fixed.age: must be a text in quotes'],
    ['an object with odd keys', { a: { toString: 1, valueOf: 1 } }, 'inputs.0.fixed.a: must be a text in quotes'],
    ['a value that is too long', { a: 'x'.repeat(201) }, 'inputs.0.fixed.a: must not be longer than 200 characters'],
    ['more than ten', Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, 'x'])), 'inputs.0.fixed: must not have more than 10 fields'],
    ['a list', ['email'], 'must be an object such as {"email":"lab@example.com"}'],
  ])('refuses fixed fields with %s and says why', async (_name, fixed, why) => {
    expect(await reasonOf({ fixed })).toContain(why);
  });
});

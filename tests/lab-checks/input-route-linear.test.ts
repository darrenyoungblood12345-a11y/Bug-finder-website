import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inputPlanProblem } from '../../lab-probe/probe.mjs';
import { isRoutePath, readInputManifest } from '../../src/lab/checks/input-manifest.ts';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repoWithPath(routePath: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-route-'));
  temps.push(dir);
  writeFileSync(path.join(dir, 'bugfinder.json'), JSON.stringify({ version: 1, signIn: null, inputs: [{ path: routePath, fields: ['body'] }] }));
  return dir;
}

/** The longest path the schema allows, and one far longer, both ending in a character no segment may hold. */
const HOSTILE = ['/' + 'a'.repeat(62) + '!', '/' + 'a'.repeat(50_000) + '!', '/' + 'a/'.repeat(31) + '!', '/' + 'a.'.repeat(20_000) + '?'];

function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('route paths in bugfinder.json are checked in linear time', () => {
  it('rejects hostile paths within a few milliseconds, in the lab and in the probe', () => {
    for (const hostile of HOSTILE) {
      expect(timed(() => expect(isRoutePath(hostile)).toBe(false))).toBeLessThan(20);
      const plan = { signIn: null, submissions: [{ path: hostile, fields: { body: 'x' } }] };
      expect(timed(() => expect(inputPlanProblem(plan)).toBe('a submission has an invalid path'))).toBeLessThan(20);
      const signInPlan = { signIn: { path: hostile, usernameField: 'u', passwordField: 'p' }, submissions: [{ path: '/n', fields: { body: 'x' } }] };
      expect(timed(() => expect(inputPlanProblem(signInPlan)).not.toBeNull())).toBeLessThan(20);
    }
  });

  it('reads a manifest with a hostile path quickly and refuses it', async () => {
    for (const hostile of HOSTILE) {
      const dir = repoWithPath(hostile);
      const started = performance.now();
      const reading = await readInputManifest(dir);
      expect(performance.now() - started).toBeLessThan(200);
      expect(reading.ok).toBe(false);
    }
  });

  it('still accepts same-origin paths and refuses hosts, schemes, queries and dot segments', () => {
    for (const ok of ['/', '/notes', '/notes/', '/api/v1/notes', '/a_b-c.d/e', '/' + 'a'.repeat(63)]) {
      expect(isRoutePath(ok), ok).toBe(true);
      expect(inputPlanProblem({ signIn: null, submissions: [{ path: ok, fields: { body: 'x' } }] }), ok).toBeNull();
    }
    for (const bad of ['', 'notes', '//example.com/x', 'http://example.com/x', '/x?y=1', '/x#y', '/./x', '/x/../y', '/..', '/x//y', '/x//', '/.hidden', '/a b', '/' + 'a'.repeat(64)]) {
      expect(isRoutePath(bad), bad).toBe(false);
      expect(inputPlanProblem({ signIn: null, submissions: [{ path: bad, fields: { body: 'x' } }] }), bad).not.toBeNull();
    }
  });

  it('agrees with the pattern it replaced on every short path', () => {
    // Safe on these lengths: the old pattern only blows up on long inputs.
    const old = /^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/?)*$/;
    const alphabet = ['a', '.', '/', '-', '!'];
    const walk = (prefix: string, depth: number): void => {
      const candidate = `/${prefix}`;
      expect(isRoutePath(candidate), candidate).toBe(old.test(candidate));
      if (depth === 0) return;
      for (const ch of alphabet) walk(prefix + ch, depth - 1);
    };
    walk('', 6);
  });
});

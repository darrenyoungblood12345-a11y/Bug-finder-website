import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boundedWriters, finishDisposableRoot, withRecoveryRoot } from './real-model-helper.ts';
import { USER_TYPES, createTrafficWriters } from '../../src/lab/traffic.ts';
import { loadModelConfig, loadTrafficConfig } from '../../src/config.ts';

describe('acceptance safety helpers', () => {
  it('sanitizes initialization errors and removes the root only on confirmed cleanup', async () => {
    for (const confirmed of [true, false]) {
      const root = mkdtempSync(path.join(os.tmpdir(), 'recovery-init-'));
      let cleanupCalls = 0;
      try {
        let message = '';
        try {
          await withRecoveryRoot(root, 'acceptance-test', async () => { throw new Error('generated text secret marker'); }, async () => { cleanupCalls++; return confirmed; });
        } catch (error) { message = String(error); }
        expect(message.includes('generated text secret marker')).toBe(false);
        expect(message.includes(confirmed ? 'Acceptance checks failed' : 'cleanup unconfirmed')).toBe(true);
        expect(cleanupCalls).toBe(1);
        expect(existsSync(root)).toBe(!confirmed);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
  it('retains recovery root unless cleanup is confirmed', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'recovery-test-'));
    try {
      expect(() => finishDisposableRoot(root, 'acceptance-test', false)).toThrow('cleanup unconfirmed');
      expect(existsSync(root)).toBe(true);
      finishDisposableRoot(root, 'acceptance-test', true);
      expect(existsSync(root)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('retains the root and hides unexpected cleanup errors', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'recovery-throw-'));
    try {
      let message = '';
      try { await withRecoveryRoot(root, 'acceptance-test', async () => {}, async () => { throw new Error('secret cleanup details'); }); }
      catch (error) { message = String(error); }
      expect(message.includes('cleanup unconfirmed')).toBe(true);
      expect(message.includes('secret cleanup details')).toBe(false);
      expect(existsSync(root)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('limits attempts and refuses anything outside synthetic fixture metadata', async () => {
    let calls = 0;
    const bounded = boundedWriters([{ model: 'test', async write() { calls++; return 'made up'; } }], 1);
    const write = bounded.writers[0]!.write;
    const request = { userType: USER_TYPES[0]!, inputLabel: 'New note', field: 'title', signal: new AbortController().signal };
    await expect(write({ ...request, field: 'password' })).rejects.toThrow();
    expect(calls).toBe(0);
    expect(await write(request)).toBe('made up');
    await expect(write(request)).rejects.toThrow();
    expect(calls).toBe(1);
    expect(bounded.stats.calls).toBe(1);
    expect(bounded.stats.durationsMs).toHaveLength(1);
  });
  it('uses the production client with fixture metadata and sanitizes provider errors', async () => {
    const env = { MODEL_BASE_URL: 'http://127.0.0.1:9999/v1', MODEL_API_KEY: 'private-token', TRAFFIC_MODELS: 'sample' };
    const model = loadModelConfig(env);
    const traffic = loadTrafficConfig(env, model);
    let body = '';
    const fetchStub: typeof fetch = async (_url, options) => {
      body = String(options?.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'made up note text' } }] }), { status: 200 });
    };
    const wrapped = boundedWriters(createTrafficWriters(model, traffic.models, { fetch: fetchStub }));
    const request = { userType: USER_TYPES[0]!, inputLabel: 'New note', field: 'title', signal: new AbortController().signal };
    expect(await wrapped.writers[0]!.write(request)).toBe('made up note text');
    expect(body.includes('New note')).toBe(true);
    expect(body.includes('private-token')).toBe(false);
    expect(wrapped.stats.calls).toBe(1);
    const throwing = boundedWriters([{ model: 'test', async write() { throw new Error('private-token'); } }]);
    await expect(throwing.writers[0]!.write(request)).rejects.toThrow('model call failed');
  });
});

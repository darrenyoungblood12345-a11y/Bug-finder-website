import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { INPUT_EVIDENCE_RULE } from '../../src/checks/input-evidence.ts';
import { openStore } from '../../src/db/index.ts';

it('serializes concurrent startup audits before either store is returned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-race-'));
  const path = join(dir, 'db.sqlite');
  const store = openStore({ path });
  store.close();
  const db = new Database(path);
  db.prepare('DELETE FROM audit_versions').run();
  db.close();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const module = pathToFileURL(join(process.cwd(), 'src/db/index.ts')).href;
  const code = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { openStore } = await import(workerData.module);
      parentPort.postMessage('ready');
      Atomics.wait(new Int32Array(workerData.signal), 0, 0, 10000);
      const store = openStore({ path: workerData.path });
      store.close();
      parentPort.postMessage('ok');
    })().catch(e => parentPort.postMessage('error: ' + e.message));
  `;
  const workers = [0, 1].map(() => new Worker(code, { eval: true, workerData: { module, path, signal: signal.buffer } }));
  try {
    let ready = 0;
    const results = workers.map(worker => new Promise<string>((resolve, reject) => {
      worker.on('error', reject);
      worker.on('message', message => {
        if (message === 'ready') {
          if (++ready === workers.length) { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); }
        } else resolve(message);
      });
    }));
    expect(await Promise.all(results)).toEqual(['ok', 'ok']);
    const after = new Database(path);
    try { expect(after.prepare('SELECT * FROM audit_versions').all()).toEqual([{ name: 'input-resolution', version: INPUT_EVIDENCE_RULE }]); }
    finally { after.close(); }
  } finally {
    Atomics.store(signal, 0, 1); Atomics.notify(signal, 0);
    await Promise.all(workers.map(worker => worker.terminate()));
    rmSync(dir, { recursive: true, force: true });
  }
});

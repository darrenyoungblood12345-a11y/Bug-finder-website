import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileJobStore } from '../../src/lab/job-store.ts';
import type { StoredJob } from '../../src/lab/job-store.ts';
import { makeRequest, quietLogger, tempDir } from './helpers.ts';

afterEach(() => vi.restoreAllMocks());

function storedJob(): StoredJob {
  const request = makeRequest();
  return {
    job_id: 'job_tempfile0001',
    seq: 0,
    request,
    state: 'queued',
    attempt: 1,
    progress: { phase: 'queued', checks_done: 0, checks_total: request.checks.length },
    results: null,
    failure: null,
    accepted_at: '2026-12-19T12:00:00.000Z',
    started_at: null,
    finished_at: null,
  };
}

const failure = (step: string) => Object.assign(new Error(`ENOSPC: simulated ${step}`), { code: 'ENOSPC' });

/** Makes one step of a save fail every time. `close` still frees the descriptor, as a real one does. */
const breakStep: Record<string, () => void> = {
  write: () => {
    const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data) => {
      write(file, String(data).slice(0, 10)); // A full disk keeps the part that still fitted.
      throw failure('write');
    });
  },
  fsync: () => void vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw failure('fsync'); }),
  close: () => {
    const close = fs.closeSync.bind(fs);
    vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      close(fd);
      throw failure('close');
    });
  },
  rename: () => void vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw failure('rename'); }),
};

describe('file job store: a save that keeps failing', () => {
  for (const step of Object.keys(breakStep)) {
    it(`leaves no temp file behind when the ${step} fails, and reports that error`, () => {
      const dir = tempDir();
      const store = createFileJobStore(dir, { logger: quietLogger });
      const job = storedJob();
      store.save(job);
      const before = fs.readdirSync(dir);
      breakStep[step]!();
      for (let i = 0; i < 5; i++) expect(() => store.save({ ...job, attempt: 2 })).toThrow(`simulated ${step}`);
      vi.restoreAllMocks();
      expect(fs.readdirSync(dir)).toEqual(before);
      expect(store.get(job.job_id)?.attempt).toBe(1);
      store.save({ ...job, attempt: 2 });
      expect(createFileJobStore(dir, { logger: quietLogger }).get(job.job_id)?.attempt).toBe(2);
    });
  }

  it('reports the write error, not a close error that follows it', () => {
    const store = createFileJobStore(tempDir(), { logger: quietLogger });
    breakStep.write!();
    breakStep.close!();
    expect(() => store.save(storedJob())).toThrow('simulated write');
  });

  it('keeps at most one temp file, and the original error, when removing it fails too', () => {
    const dir = tempDir();
    const store = createFileJobStore(dir, { logger: quietLogger });
    breakStep.fsync!();
    vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('simulated removal failure'); });
    for (let i = 0; i < 5; i++) expect(() => store.save(storedJob())).toThrow('simulated fsync');
    vi.restoreAllMocks();
    expect(fs.readdirSync(dir)).toHaveLength(1);
    createFileJobStore(dir, { logger: quietLogger });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

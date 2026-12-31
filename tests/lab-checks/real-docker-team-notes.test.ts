import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDockerExecutor, type DockerExecutor } from '../../src/lab/executors/docker.ts';
import { confirmGuardedCleanup, createGuardedDocker } from './guarded-docker.ts';
import type { DockerRun } from '../../src/lab/executors/docker.ts';

import { fakeWriters } from './traffic-helpers.ts';
import { loadModelConfig, loadTrafficConfig } from '../../src/config.ts';
import { createTrafficWriters } from '../../src/lab/traffic.ts';
import { boundedWriters, withRecoveryRoot } from './real-model-helper.ts';
import { runRealLifecycle } from './real-lifecycle.ts';

const realModel = process.env.RUN_REAL_MODEL === '1';
it('requires the Docker opt-in when real-model mode is selected', () => {
  if (realModel && process.env.RUN_REAL_DOCKER !== '1') throw new Error('RUN_REAL_MODEL=1 also requires RUN_REAL_DOCKER=1');
});

// Linux, independently verified local Docker, preinstalled image. Model inference is separately opted in.
describe.skipIf(process.env.RUN_REAL_DOCKER !== '1')('real Docker: team-notes', () => {
  it('finds leaks, passes the fixed revision and gives no verdict for a broken app', async () => {
    // A Unix socket can still be a proxy. This attestation must follow a separate host check;
    // it is not proof supplied by Docker or the socket itself.
    if (process.env.COLLIDE_LOCAL_DOCKER_ATTESTATION !== 'independently-verified-local-daemon') throw new Error('Independently verify the Docker daemon host, then attest it is local');
    // No Docker environment, context, TLS, proxy, or user config selects a different socket.
    if (process.platform !== 'linux' || !lstatSync('/var/run/docker.sock').isSocket()) throw new Error('A local Linux Docker Unix socket is required');
    const fake = fakeWriters();
    let sourceWriters = fake.writers;
    if (realModel) {
      try {
        const model = loadModelConfig(process.env);
        const traffic = loadTrafficConfig(process.env, model);
        if (!model.baseUrl || !traffic.models.length) throw new Error('missing configuration');
        const url = new URL(model.baseUrl);
        if (url.username || url.password || url.search || url.hash) throw new Error('unsafe URL');
        if (url.protocol === 'http:' && model.apiKey) console.warn('Warning: model credentials travel without TLS.');
        sourceWriters = createTrafficWriters(model, traffic.models);
      } catch { throw new Error('Invalid model configuration; check MODEL_* and TRAFFIC_MODELS.'); }
    }
    const bounded = boundedWriters(sourceWriters);
    const owner = `acceptance-${randomBytes(16).toString('hex')}`;
    let guard: ReturnType<typeof createGuardedDocker> | null = null;
    let executor: DockerExecutor | null = null;
    let executorClosed = false;
    let executing = 0;
    let dockerAttempted = false;
    const passwords: string[] = [];
    const root = mkdtempSync(path.join(os.tmpdir(), 'collide-real-docker-'));
    await withRecoveryRoot(root, owner, async () => {
      const snapshotDir = path.join(root, 'snapshots');
      const workDir = path.join(root, 'work');
      const configDir = path.join(root, 'docker-config');
      mkdirSync(configDir);
      const raw: DockerRun = (args, opts) => new Promise((resolve, reject) => {
        dockerAttempted = true;
        execFile('docker', ['--config', configDir, '--host', 'unix:///var/run/docker.sock', ...args], {
          env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: root }, timeout: opts.timeoutMs,
          signal: opts.signal, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8', shell: false,
        }, (error, stdout, stderr) => {
          if (opts.signal?.aborted) return reject(error ?? new Error('aborted'));
          const err = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
          const cutOff = !!err && (err.killed === true || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
          resolve({ code: !err ? 0 : typeof err.code === 'number' ? err.code : 1, stdout, stderr, ...(cutOff ? { cutOff: true } : {}) });
        });
      });
      guard = createGuardedDocker(raw, owner, true, { workDir, runtimeImage: 'node:22-slim' });
      const activeGuard = guard;
      // Capture only synthetic passwords in memory; never print Docker arguments or logs.
      const run: DockerRun = async (args, options) => {
        if (executorClosed) {
          activeGuard.invalidate();
          return { code: 1, stdout: '', stderr: 'executor already closed' };
        }
        for (const arg of args) {
          if (arg.startsWith('LAB_SYNTHETIC_PASSWORD=')) passwords.push(arg.slice('LAB_SYNTHETIC_PASSWORD='.length));
        }
        return activeGuard.run(args, options);
      };
      executor = createDockerExecutor({
        docker: { bin: 'docker', runtimeImage: 'node:22-slim', memory: '256m', cpus: '0.5', pidsLimit: 64, startupTimeoutMs: 5000 },
        snapshotDir, workDir, probeDir: path.resolve('lab-probe'), sourceReviewer: null,
        trafficWriters: bounded.writers, owner, run,
      });
      const activeExecutor = executor;
      await activeExecutor.recoverLeftovers();
      expect(activeExecutor.readiness().ok).toBe(true);
      const trackedExecutor = {
        ...activeExecutor,
        async execute(...args: Parameters<typeof activeExecutor.execute>) {
          executing++;
          try { return await activeExecutor.execute(...args); } finally { executing--; }
        },
      };
      mkdirSync(snapshotDir);
      await runRealLifecycle({ executor: trackedExecutor, snapshotDir, secrets: () => passwords });
      expect(passwords.length).toBeGreaterThan(0);
      expect(bounded.stats.calls).toBeGreaterThan(0);
      expect(bounded.stats.calls).toBeLessThanOrEqual(24);
    }, async () => {
      console.log(`Writer mode: ${realModel ? 'real model' : 'fake'}; calls: ${bounded.stats.calls}; durations (ms): ${bounded.stats.durationsMs.join(', ')}`);
      executorClosed = true;
      if (executing !== 0 || (executor && !executor.readiness().ok)) guard?.invalidate();
      executor?.close();
      if (!dockerAttempted) return executing === 0;
      return guard ? confirmGuardedCleanup(guard, owner) : false;
    });
  }, 900_000);
});

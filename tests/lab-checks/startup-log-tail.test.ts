import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_SESSION_COOKIE_HTTPONLY } from '../../src/checks/catalog.ts';
import { inputLoggingResult } from '../../src/lab/checks/input-logging.ts';
import { createDockerExecutor } from '../../src/lab/executors/docker.ts';
import type { DockerRunResult } from '../../src/lab/executors/docker.ts';
import { redactText } from '../../src/lab/redact.ts';
import { makeTempDirs, stateDocker, TEST_DOCKER, writeProbeDir, writeSnapshot } from './docker-fakes.ts';
import { expectValidResult, makeContext, makeJob } from './helpers.ts';

// Regression: the output of an app that did not start was cut to its last lines before it was
// redacted, so a private key printed just before the failure had lost the line that marks it
// and its last lines were stored.

const temps = makeTempDirs();
afterEach(() => temps.cleanup());

/** A key block of `bytes` made-up bytes, and its lines. */
function keyBlock(bytes: number) {
  const parts = Array.from({ length: Math.ceil(bytes / 32) }, (_, i) => createHash('sha256').update(`made up ${i}`).digest());
  const lines = Buffer.concat(parts).toString('base64').match(/.{1,64}/g) as string[];
  return { lines, text: ['-----BEGIN PRIVATE KEY-----', ...lines, '-----END PRIVATE KEY-----'].join('\n') };
}

const CRASH = 'TypeError: x is not a function\n    at Object.<anonymous> (/app/server.js:12:9)';

function expectNoPiece(text: string, lines: string[]): void {
  for (const line of lines) {
    for (let i = 0; i + 8 <= line.length; i++) expect(text).not.toContain(line.slice(i, i + 8));
  }
}

/** The reason stored for an app that printed `output` and stopped, checked in a container. */
async function dockerReason(output: string, logs: Partial<DockerRunResult> = {}): Promise<string> {
  const dir = temps.make();
  const snapshotDir = path.join(dir, 'snapshots');
  mkdirSync(snapshotDir);
  const snapshotId = await writeSnapshot(snapshotDir, 'demo-shop/rev-2-httponly-set');
  let appId = '';
  const docker = stateDocker((args) => {
    if (args[0] === 'logs' && docker.isProbe(args.at(-1)!)) return { code: 0, stdout: `${JSON.stringify({ reachable: false, signIn: null, error: 'no HTTP response' })}\n`, stderr: '' };
    if (args[0] === 'inspect' && args.includes('{{.State.Status}} {{.State.ExitCode}}')) {
      appId = args.at(-1)!;
      expect(docker.containers.has(appId)).toBe(true);
      expect(docker.isProbe(appId)).toBe(false);
      return { code: 0, stdout: 'exited 1\n', stderr: '' };
    }
    if (args[0] !== 'logs') return undefined;
    expect(args.at(-1)).toBe(appId);
    const tail = args.includes('--tail') ? Number(args[args.indexOf('--tail') + 1]) : Infinity;
    return { code: 0, stdout: `${output.split('\n').slice(-tail).join('\n')}\n`, stderr: '', ...logs };
  });
  const executor = createDockerExecutor({ docker: TEST_DOCKER, snapshotDir, workDir: path.join(dir, 'work'), probeDir: writeProbeDir(dir), sourceReviewer: null, run: docker.run });
  const job = makeJob({ repository: 'example-org/shop-app', commitSha: 'a'.repeat(40), snapshotId, checks: [CHECK_SESSION_COOKIE_HTTPONLY] });
  const [result] = await executor.execute({ ...job, mode: 'live' }, makeContext().ctx);
  expectValidResult(result!);
  expect(appId).toMatch(/^[0-9a-f]{64}$/);
  const identity = docker.calls.findIndex((args) => args[0] === 'inspect' && args.at(-1) === appId && args.includes('{{.Id}} {{index .Config.Labels "bug-finder-lab"}} {{index .Config.Labels "bug-finder-worker"}} {{index .Config.Labels "bug-finder-job"}} {{.Name}}'));
  const state = docker.calls.findIndex((args) => args[0] === 'inspect' && args.includes('{{.State.Status}} {{.State.ExitCode}}') && args.at(-1) === appId);
  const appLogs = docker.calls.findIndex((args) => args[0] === 'logs' && args.includes('--tail') && args.at(-1) === appId);
  expect(identity).toBeGreaterThanOrEqual(0);
  expect(state).toBeGreaterThan(identity);
  expect(appLogs).toBeGreaterThan(state);
  return result!.reason!;
}

function inputReason(output: string): string {
  const result = inputLoggingResult({
    manifest: { signIn: null, inputs: [] }, writings: [], submissions: [],
    probe: { reachable: false, signIn: null, submissions: [], error: null },
    output, outputComplete: false, password: 'SyntheticPassword-0123456789abcd', startupTimeoutMs: 1000, durationMs: 1,
  });
  expectValidResult(result);
  return result.reason!;
}

describe('output of an app that did not start', () => {
  it.each([1200, 2400, 9000])('keeps no piece of a private key of %i bytes printed before the failure', async (bytes) => {
    const key = keyBlock(bytes);
    const output = `loading settings\n${key.text}\n${CRASH}`;
    for (const reason of [await dockerReason(output), inputReason(output)]) {
      expectNoPiece(reason, key.lines);
      expect(reason).toContain('TypeError: x is not a function | at Object.<anonymous> (/app/server.js:12:9) (2 other lines not shown)');
    }
  });

  it('shows what went wrong at the end of a long output', async () => {
    const reason = await dockerReason(`${Array.from({ length: 2000 }, (_, i) => `step ${i} done`).join('\n')}\n${CRASH}`);
    expect(reason).not.toContain('step 1999 done');
    expect(reason).toContain('/app/server.js:12:9');
    expect(reason.length).toBeLessThan(700);
  });

  it('shows nothing as the last output when the read was cut off before it', async () => {
    expect(await dockerReason('step 1 done', { code: 1, cutOff: true })).toBe('The app did not start within 4 seconds (it exited with code 1).');
  });
});

describe('a private key whose first line is missing', () => {
  const { lines } = keyBlock(300);
  it.each([
    ['its lines', `Error: boom\n${lines.join('\n')}\n-----END PRIVATE KEY-----\nstopped here`, 'Error: boom\n[redacted private key]\nstopped here'],
    ['lines of an indented, quoted block', `const pem =\n${lines.map((l) => `  '${l}\\n' +`).join('\n')}\n  '-----END RSA PRIVATE KEY-----';`, "const pem =\n[redacted private key]';"],
    ['one line of JSON', `, "${lines.join('\\n')}\\n-----END PRIVATE KEY-----\\n" }`, ', "[redacted private key]\\n" }'],
  ])('%s', (_, text, expected) => {
    expect(redactText(text, 'output').text).toBe(expected);
  });
});

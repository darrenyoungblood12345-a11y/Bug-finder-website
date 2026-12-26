import { execFileSync } from 'node:child_process';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appFiles, MAX_COPIED_BYTES, MAX_COPIED_FILES } from '../../src/lab/executors/app-files.ts';
import { makeTempDirs, mountedAt } from './docker-fakes.ts';

const temps = makeTempDirs();
afterEach(() => temps.cleanup());
const never = new AbortController().signal;
const USER = '10001:10001';

function source(files: Record<string, string | Buffer>): string {
  const dir = temps.make();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const ELF = Buffer.from('\x7fELF rest');

describe('the files of an app under test', () => {
  it('are a copy in memory that the app may change, with nothing of the job writable', async () => {
    const dir = source({ 'server.js': '', 'src/a.js': '' });
    const files = await appFiles(dir, USER, never);
    expect(files.writable).toBe(true);
    expect(files.flags).toEqual([
      '--tmpfs', '/app:rw,noexec,nosuid,nodev,size=96m,mode=0755,uid=10001,gid=10001',
      '--mount', `type=bind,"source=${dir}",target=/src,readonly`,
      '-w', '/app',
    ]);
  });

  it('keep the packages out of the copy, where they stay read-only and can hold native parts', async () => {
    const dir = source({ 'server.js': '', 'node_modules/native/build/a.node': ELF });
    truncateSync(path.join(dir, 'node_modules/native/build/a.node'), MAX_COPIED_BYTES + 1);
    const files = await appFiles(dir, USER, never);
    expect(files.writable).toBe(true);
    expect(mountedAt(files.flags, '/app/node_modules')).toBe(path.join(dir, 'node_modules'));
  });

  it.each<[string, () => string]>([
    ['is too large', () => {
      const dir = source({ 'server.js': '', 'a.bin': '' });
      truncateSync(path.join(dir, 'a.bin'), MAX_COPIED_BYTES + 1);
      return dir;
    }],
    ['has too many files', () => source(Object.fromEntries(Array.from({ length: MAX_COPIED_FILES + 1 }, (_, i) => [`f${i}`, ''])))],
    ['holds a native module of its own, which a noexec copy could not load', () => source({ 'server.js': '', 'native/a.node': ELF })],
    ['has packages below another folder that are native', () => source({ 'server.js': '', 'lib/node_modules/x/a.node': ELF })],
  ])('are the read-only source, as it is, when that %s', async (_what, make) => {
    const dir = make();
    const files = await appFiles(dir, USER, never);
    expect(files.writable).toBe(false);
    expect(files.flags).toEqual(['--mount', `type=bind,"source=${dir}",target=/app,readonly`, '-w', '/app']);
    expect(files.command(['server.js'])).toEqual(['node', 'server.js']);
  });

  it('stop being looked at when the job stops', async () => {
    const job = new AbortController();
    job.abort(new Error('job stopped'));
    await expect(appFiles(source({ 'server.js': '' }), USER, job.signal)).rejects.toThrow('job stopped');
  });

  it('are copied by a script that takes the arguments as they are and becomes the app', async () => {
    const dir = source({ 'server.js': 'console.log(JSON.stringify([process.argv.slice(2), require("node:fs").readdirSync("."), process.ppid]))', '.env.example': 'A=1', 'src/a.js': 'a', 'node_modules/x/index.js': '' });
    const to = temps.make();
    const { command } = await appFiles(dir, USER, never);
    const tricky = ['$(touch injected)', '"; exit 9; "', "it's"];
    const [sh, ...args] = command(['server.js', ...tricky]).map((arg) => arg.replaceAll("'/src", `'${dir}`).replaceAll("'/app'", `'${to}'`));
    const [argv, found, parent] = JSON.parse(execFileSync(sh!, args, { cwd: to, encoding: 'utf8' }));
    expect(argv).toEqual(tricky);
    expect(found).toEqual(['.env.example', 'server.js', 'src']);
    // No shell is left between Docker and the app.
    expect(parent).toBe(process.pid);
  });

  it('do not start the app when the copy fails', async () => {
    const dir = source({ 'server.js': 'console.log("started")' });
    const { command } = await appFiles(dir, USER, never);
    const [sh, ...args] = command(['server.js']).map((arg) => arg.replaceAll("'/src", `'${dir}/missing`).replaceAll("'/app'", `'${dir}'`));
    expect(() => execFileSync(sh!, args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })).toThrow(/ENOENT/);
  });
});

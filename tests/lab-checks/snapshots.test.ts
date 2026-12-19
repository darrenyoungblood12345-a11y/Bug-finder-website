import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { create, WriteEntry } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { JobFailure } from '../../src/lab/ports.ts';
import { extractSnapshot, readSourceFiles } from '../../src/lab/snapshots.ts';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bf-lab-snap-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes a gzip tarball of the entries into snapshotDir and returns its sha256 id. */
async function makeSnapshot(snapshotDir: string, entries: WriteEntry[]): Promise<string> {
  const tmp = path.join(snapshotDir, 'building.tgz');
  await create({ file: tmp, gzip: true, preservePaths: true }, entries);
  const bytes = readFileSync(tmp);
  const id = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path.join(snapshotDir, `${id}.tar.gz`), bytes);
  rmSync(tmp);
  return id;
}

async function expectFailure(promise: Promise<unknown>, code: string): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(JobFailure);
  expect((err as JobFailure).code).toBe(code);
}

function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? [`${rel}/`, ...listFiles(path.join(dir, entry.name), rel)] : [rel];
  });
}

describe('extractSnapshot', () => {
  it('extracts files with the top-level directory stripped and no execute or setuid bits', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [
      new WriteEntry({ path: 'owner-repo-abc123/', type: 'Directory', mode: 0o755 }),
      new WriteEntry({ path: 'owner-repo-abc123/server.js', mode: 0o4755 }, 'console.log(1)\n'),
      new WriteEntry({ path: 'owner-repo-abc123/lib/', type: 'Directory', mode: 0o777 }),
      new WriteEntry({ path: 'owner-repo-abc123/lib/util.js', mode: 0o777 }, 'module.exports = 1;\n'),
    ]);
    const dest = path.join(tempDir(), 'out');
    const summary = await extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: dest });
    expect(listFiles(dest).sort()).toEqual(['lib/', 'lib/util.js', 'server.js']);
    expect(readFileSync(path.join(dest, 'server.js'), 'utf8')).toBe('console.log(1)\n');
    for (const file of ['server.js', 'lib/util.js']) {
      expect(statSync(path.join(dest, file)).mode & 0o7111).toBe(0);
    }
    expect(statSync(path.join(dest, 'lib')).mode & 0o7777).toBe(0o755);
    expect(summary.files).toBe(2);
  });

  it('missing snapshot -> snapshot_missing', async () => {
    await expectFailure(extractSnapshot({ snapshotDir: tempDir(), snapshotId: 'a'.repeat(64), destDir: path.join(tempDir(), 'o') }), 'snapshot_missing');
  });

  it('sha256 mismatch -> snapshot_invalid', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [new WriteEntry({ path: 'top/a.js' }, 'x')]);
    const other = 'b'.repeat(64);
    writeFileSync(path.join(snapshots, `${other}.tar.gz`), readFileSync(path.join(snapshots, `${id}.tar.gz`)));
    await expectFailure(extractSnapshot({ snapshotDir: snapshots, snapshotId: other, destDir: path.join(tempDir(), 'o') }), 'snapshot_invalid');
  });

  it('refuses a snapshot id that is not a sha256 digest', async () => {
    await expectFailure(extractSnapshot({ snapshotDir: tempDir(), snapshotId: '../etc/passwd', destDir: path.join(tempDir(), 'o') }), 'snapshot_invalid');
  });

  it('a gzip file that is not a tar archive -> snapshot_invalid', async () => {
    const snapshots = tempDir();
    const bytes = gzipSync(Buffer.from('x'.repeat(700)));
    const id = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(path.join(snapshots, `${id}.tar.gz`), bytes);
    await expectFailure(extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: path.join(tempDir(), 'o') }), 'snapshot_invalid');
  });

  it('skips symlinks, hard links and FIFOs; ../ and absolute paths cannot escape', async () => {
    const snapshots = tempDir();
    const outer = tempDir();
    const id = await makeSnapshot(snapshots, [
      new WriteEntry({ path: 'top/', type: 'Directory' }),
      new WriteEntry({ path: 'top/ok.js' }, 'ok'),
      new WriteEntry({ path: 'top/link', type: 'SymbolicLink', linkpath: '/etc/passwd' }),
      new WriteEntry({ path: 'top/hard', type: 'Link', linkpath: 'top/ok.js' }),
      new WriteEntry({ path: 'top/fifo', type: 'FIFO' }),
      new WriteEntry({ path: 'top/../../escape.txt' }, 'escaped'),
      new WriteEntry({ path: 'top/sub/../../../escape2.txt' }, 'escaped'),
      new WriteEntry({ path: '/top/abs.txt' }, 'abs'),
    ]);
    const dest = path.join(outer, 'out');
    const summary = await extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: dest });
    expect(listFiles(dest).sort()).toEqual(['abs.txt', 'ok.js']);
    expect(lstatSync(path.join(dest, 'ok.js')).isFile()).toBe(true);
    expect(existsSync(path.join(outer, 'escape.txt'))).toBe(false);
    expect(existsSync(path.join(path.dirname(outer), 'escape.txt'))).toBe(false);
    expect(existsSync(path.join(outer, 'escape2.txt'))).toBe(false);
    expect(summary.skipped).toBeGreaterThanOrEqual(5);
  });

  it('entry cap -> snapshot_invalid', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(
      snapshots,
      Array.from({ length: 12 }, (_, i) => new WriteEntry({ path: `top/f${i}.js` }, 'x')),
    );
    await expectFailure(extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: path.join(tempDir(), 'o'), limits: { maxEntries: 10 } }), 'snapshot_invalid');
  });

  it('byte cap -> snapshot_invalid', async () => {
    const snapshots = tempDir();
    const id = await makeSnapshot(snapshots, [new WriteEntry({ path: 'top/a.js' }, 'a'.repeat(5000)), new WriteEntry({ path: 'top/b.js' }, 'b'.repeat(5000))]);
    await expectFailure(extractSnapshot({ snapshotDir: snapshots, snapshotId: id, destDir: path.join(tempDir(), 'o'), limits: { maxTotalBytes: 8000 } }), 'snapshot_invalid');
  });
});

describe('readSourceFiles', () => {
  it('reads text files sorted and records every skip', async () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, 'src/nested'), { recursive: true });
    mkdirSync(path.join(dir, 'node_modules/x'), { recursive: true });
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, 'server.js'), 'a');
    writeFileSync(path.join(dir, 'src/nested/b.ts'), 'b');
    writeFileSync(path.join(dir, 'src/a.js'), 'c');
    writeFileSync(path.join(dir, 'node_modules/x/index.js'), 'd');
    writeFileSync(path.join(dir, '.git/HEAD'), 'e');
    writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    writeFileSync(path.join(dir, 'yarn.lock'), '');
    writeFileSync(path.join(dir, 'big.js'), 'x'.repeat(256 * 1024 + 1));
    writeFileSync(path.join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    symlinkSync('/etc/hostname', path.join(dir, 'link.js'));

    const { files, omitted } = await readSourceFiles(dir);
    expect(files.map((f) => f.path)).toEqual(['server.js', 'src/a.js', 'src/nested/b.ts']);
    expect(files[0]?.content).toBe('a');
    const reasons = Object.fromEntries(omitted.map((o) => [o.path, o.reason]));
    expect(Object.keys(reasons).sort()).toEqual(['.git', 'big.js', 'image.png', 'link.js', 'node_modules', 'package-lock.json', 'yarn.lock']);
    expect(reasons['image.png']).toContain('binary');
    expect(reasons['link.js']).toContain('symbolic link');
    expect(reasons['package-lock.json']).toContain('lock');
  });

  it('stops at the total budget', async () => {
    const dir = tempDir();
    for (let i = 0; i < 10; i++) writeFileSync(path.join(dir, `f${i}.js`), 'x'.repeat(100));
    const byFiles = await readSourceFiles(dir, { maxFiles: 3 });
    expect(byFiles.files).toHaveLength(3);
    expect(byFiles.omitted.at(-1)?.reason).toContain('budget');
    const byBytes = await readSourceFiles(dir, { maxTotalBytes: 450 });
    expect(byBytes.files).toHaveLength(4);
  });
});

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentNameFor } from '../../src/hermes/names.ts';

/**
 * The script the agent image carries for moving an agent's memory in, run here as it is run in
 * a container (python -I), on a folder that stands in for a user's storage. Needs Python 3 with
 * PyYAML, as the image has; without them these tests are skipped.
 */
const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/hermes/container/import_memory.py');
const python = (() => {
  try {
    execFileSync('python3', ['-I', '-c', 'import yaml'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const SHOP = agentNameFor('usr_alice', 'prj_shop');
const OLD = { 'MEMORY.md': 'The shop signs its cookies.\n', 'USER.md': 'Likes short answers.\n' };

/** Runs the script with a disk that takes no more writes once `failing` is the file to be put in place. */
const FULL_DISK = `
import os, runpy, sys
script, failing = sys.argv[1], sys.argv[2]
sys.argv = [script, *sys.argv[3:]]
real = os.replace
def replace(source, target, **more):
    if os.path.basename(str(target)) == failing:
        raise OSError(28, "No space left on device")
    return real(source, target, **more)
os.replace = replace
runpy.run_path(script, run_name="__main__")
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** An agent that is set up in a user's storage and has no memory yet. */
function storage() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-import-'));
  dirs.push(data);
  const home = path.join(data, 'hermes', 'profiles', SHOP);
  const memories = path.join(home, 'memories');
  fs.mkdirSync(memories, { recursive: true });
  fs.writeFileSync(path.join(home, '.bug-finder-agent'), '{"version":2}\n');
  const env = { PATH: process.env.PATH ?? '', HERMES_HOME: path.join(data, 'hermes') };
  const start = (args: string[], files: unknown) => {
    const done = spawnSync('python3', ['-I', '-B', ...args], { env, input: JSON.stringify(files), encoding: 'utf8', timeout: 30_000 });
    return { code: done.status, answer: JSON.parse(done.stdout.trim().split('\n').at(-1) || '{}') as Record<string, unknown>, stderr: done.stderr };
  };
  return {
    memories,
    write: (file: string, text: string) => fs.writeFileSync(path.join(memories, file), text),
    held: () => Object.fromEntries(fs.readdirSync(memories).sort().map((file) => [file, fs.readFileSync(path.join(memories, file), 'utf8')])),
    run: (files: unknown, ...flags: string[]) => start([SCRIPT, ...flags, SHOP], files),
    /** The note of the version before this one, which said the same of what it had written and of what it had only concluded. */
    noteOfBefore: (files: Record<string, string>) =>
      fs.writeFileSync(path.join(home, '.bug-finder-memory-import'), JSON.stringify({ version: 1, files: Object.fromEntries(Object.entries(files).map(([file, text]) => [file, { sha256: createHash('sha256').update(text).digest('hex'), written: true }])) })),
    runWithFullDiskAt: (failing: string, files: unknown) => start(['-c', FULL_DISK, SCRIPT, failing, SHOP], files),
  };
}

describe.skipIf(!python)("the container's script that brings an agent's memory along", () => {
  it('brings both files, and says so', () => {
    const s = storage();
    expect(s.run(OLD)).toMatchObject({ code: 0, answer: { written: ['MEMORY.md', 'USER.md'] } });
    expect(s.held()).toEqual(OLD);
    expect(fs.statSync(path.join(s.memories, 'MEMORY.md')).mode & 0o077).toBe(0);
  });

  it('regression: finishes an import that was cut off after the first file', () => {
    const s = storage();
    const cut = s.runWithFullDiskAt('USER.md', OLD);
    expect(cut).toMatchObject({ code: 3, answer: { error: 'partial', written: ['MEMORY.md'], missing: ['USER.md'] } });
    expect(s.held()).toEqual({ 'MEMORY.md': OLD['MEMORY.md'] });

    expect(s.run(OLD)).toMatchObject({ code: 0, answer: { written: ['USER.md'] } });
    expect(s.held()).toEqual(OLD);
  });

  it('regression: finishes the missing file and keeps what the agent learned in the other one since', () => {
    const s = storage();
    s.runWithFullDiskAt('USER.md', OLD);
    s.write('MEMORY.md', 'The shop signs its cookies.\n§\nIt moved to Postgres.\n');

    expect(s.run(OLD)).toMatchObject({ code: 0, answer: { written: ['USER.md'] } });
    expect(s.held()).toEqual({ 'MEMORY.md': 'The shop signs its cookies.\n§\nIt moved to Postgres.\n', 'USER.md': OLD['USER.md'] });
  });

  it('never writes over what the agent learned in the file that is missing from a cut-off import', () => {
    const s = storage();
    s.runWithFullDiskAt('USER.md', OLD);
    s.write('USER.md', 'Now prefers long answers.\n');

    expect(s.run(OLD)).toMatchObject({ code: 3, answer: { error: 'has_memory', state: 'conflict' } });
    expect(s.held()).toEqual({ 'MEMORY.md': OLD['MEMORY.md'], 'USER.md': 'Now prefers long answers.\n' });
  });

  it('regression: finishes what the script of an older image left half done, which made no note of it', () => {
    const s = storage();
    s.write('MEMORY.md', OLD['MEMORY.md']);
    expect(s.run(OLD)).toMatchObject({ code: 0, answer: { written: ['USER.md'] } });
    expect(s.held()).toEqual(OLD);
  });

  it('knows a finished import again, whatever the agent has learned, changed or dropped since', () => {
    const s = storage();
    s.run(OLD);
    const again = { code: 3, answer: { error: 'has_memory', state: 'already' } };
    expect(s.run(OLD)).toMatchObject(again);
    for (const now of [{ 'MEMORY.md': 'All new.\n' }, { 'USER.md': 'All new too.\n' }, { 'MEMORY.md': '' }] as Array<Record<string, string>>) {
      for (const [file, text] of Object.entries(now)) s.write(file, text);
      const before = s.held();
      expect(s.run(OLD)).toMatchObject(again);
      expect(s.held()).toEqual(before);
    }
  });

  it('knows an import that the script of an older image finished, as far as that can be told', () => {
    // That script wrote MEMORY.md first and USER.md last, and only into an agent with no memory.
    const whole = storage();
    whole.write('MEMORY.md', OLD['MEMORY.md']);
    whole.write('USER.md', OLD['USER.md']);
    expect(whole.run(OLD)).toMatchObject({ code: 3, answer: { state: 'already' } });

    const learned = storage();
    learned.write('MEMORY.md', 'Something it learned since.\n');
    learned.write('USER.md', OLD['USER.md']);
    expect(learned.run(OLD)).toMatchObject({ code: 3, answer: { state: 'already' } });

    // Here nobody can tell whether the old USER.md ever arrived, so it does not count as moved.
    const unclear = storage();
    unclear.write('MEMORY.md', OLD['MEMORY.md']);
    unclear.write('USER.md', 'Something it learned since.\n');
    expect(unclear.run(OLD)).toMatchObject({ code: 3, answer: { state: 'conflict' } });
    expect(unclear.held()['USER.md']).toBe('Something it learned since.\n');
  });

  it.each(['USER.md', 'MEMORY.md'] as const)('regression: does not take an empty %s that no note explains for one the agent emptied', (empty) => {
    const s = storage();
    const other = empty === 'USER.md' ? 'MEMORY.md' : 'USER.md';
    s.write(other, OLD[other]);
    s.write(empty, '\n');
    for (let i = 0; i < 2; i++) {
      expect(s.run(OLD)).toMatchObject({ code: 3, answer: { error: 'has_memory', state: 'unclear', unclear: [empty] } });
      expect(s.held()).toEqual({ [other]: OLD[other], [empty]: '\n' }); // it writes nothing, and notes nothing that it does not know
    }

    // Somebody decides that it never arrived.
    expect(s.run(OLD, '--fill-empty')).toMatchObject({ code: 0, answer: { written: [empty] } });
    expect(s.held()).toEqual(OLD);
    s.write(empty, '');
    expect(s.run(OLD)).toMatchObject({ code: 3, answer: { state: 'already' } }); // now it is known that it had
  });

  it('is done when somebody decides that the agent dropped it, by emptying it in the old home', () => {
    const s = storage();
    s.noteOfBefore(OLD);
    s.write('MEMORY.md', 'Something it learned since.\n§\nThe shop signs its cookies.\n');
    s.write('USER.md', '');
    expect(s.run(OLD)).toMatchObject({ code: 3, answer: { state: 'unclear', unclear: ['USER.md'] } });
    expect(s.run({ ...OLD, 'USER.md': '' })).toMatchObject({ code: 3, answer: { state: 'already' } });
  });

  it('regression: does not believe the note of an earlier version about a file that holds nothing of the memory', () => {
    const s = storage();
    s.noteOfBefore(OLD);
    s.write('MEMORY.md', `${OLD['MEMORY.md']}§\nIt moved to Postgres.\n`);
    s.write('USER.md', 'Something it learned since.\n');
    expect(s.run(OLD)).toMatchObject({ code: 3, answer: { state: 'unclear', unclear: ['USER.md'] } });
    // Never written over, whatever is asked for.
    expect(s.run(OLD, '--fill-empty')).toMatchObject({ code: 3, answer: { state: 'unclear' } });
    expect(s.held()['USER.md']).toBe('Something it learned since.\n');
    // With one of its entries there, it had arrived.
    s.write('USER.md', 'Something it learned since.\n§\nLikes short answers.\n');
    expect(s.run(OLD)).toMatchObject({ code: 3, answer: { state: 'already' } });
  });

  it('brings a file that is missing beside the other one, whichever it is', () => {
    const s = storage();
    s.write('USER.md', OLD['USER.md']);
    expect(s.run(OLD)).toMatchObject({ code: 0, answer: { written: ['MEMORY.md'] } });
    expect(s.held()).toEqual(OLD);
  });

  it('writes nothing for an agent that has memory of its own', () => {
    for (const own of [{ 'MEMORY.md': 'Its own.\n' }, { 'USER.md': 'Its own.\n' }] as Array<Record<string, string>>) {
      const s = storage();
      for (const [file, text] of Object.entries(own)) s.write(file, text);
      expect(s.run(OLD)).toMatchObject({ code: 3, answer: { error: 'has_memory', state: 'conflict' } });
      expect(s.held()).toEqual(own);
    }
  });

  it('does not take the import of an earlier state of the old home for this one', () => {
    const s = storage();
    s.run(OLD);
    const newer = { ...OLD, 'MEMORY.md': 'The old home was used again after the move.\n' };
    expect(s.run(newer)).toMatchObject({ code: 3, answer: { error: 'has_memory', state: 'conflict' } });
    expect(s.held()).toEqual(OLD);
  });

  it('is done at once when there is nothing to bring', () => {
    const s = storage();
    expect(s.run({})).toMatchObject({ code: 0, answer: { written: [] } });
    expect(s.run({ 'MEMORY.md': ' \n' })).toMatchObject({ code: 0, answer: { written: [] } });
    expect(s.held()).toEqual({});
  });

  it('says that nothing arrived when the disk took nothing', () => {
    const s = storage();
    expect(s.runWithFullDiskAt('MEMORY.md', OLD)).toMatchObject({ code: 3, answer: { error: 'write_failed' } });
    expect(s.held()).toEqual({});
    expect(s.run(OLD)).toMatchObject({ code: 0, answer: { written: ['MEMORY.md', 'USER.md'] } });
  });
});

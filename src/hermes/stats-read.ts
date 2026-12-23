/**
 * What the stats page reads from the agent host, and nothing else: how much storage a user's
 * agents hold, and what is in their memory files. Only ever read.
 *
 * With one container per user the files belong to the container's own user, so a script in the
 * agent image reads them (deploy/hermes/container/read_stats.py) and this module checks what
 * it printed. Without containers the agent manager's own account holds the homes, and reads
 * them here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { agentKindOf } from './names.ts';

/** Hermes' two memory files: the agent's own notes, and what it knows about the user. */
export const STATS_MEMORY_FILES = ['MEMORY.md', 'USER.md'] as const;
export type MemoryFileName = (typeof STATS_MEMORY_FILES)[number];
/** Most agents one read covers, and most of one memory file that is read. Hermes keeps a file to a few thousand characters. */
export const STATS_MAX_AGENTS = 32;
export const MEMORY_READ_BYTES = 8192;
/** Longest a read may take on the agent host (ms), waiting included. Less than the website waits for the answer (src/stats/agent-host.ts). */
export const STATS_READ_MS = 10_000;
/** Written into an agent's home once it is fully set up (as in manager.ts and the container's scripts). */
const MARKER = '.bug-finder-agent';
/** Most entries of the agent homes that are looked at to add up their size. With more, only a part is known. */
const MAX_ENTRIES = 500_000;
/** After so many entries the manager gets to do its other work: setting an agent up never waits for a page. */
const ENTRIES_AT_ONCE = 100;
/** Adding up ends this long (ms) before a read must be over, so that the memory is answered in any case. */
const ANSWER_MS = 1000;

export interface MemoryFileRead {
  text: string;
  /** The file is longer than what was read. */
  truncated: boolean;
}

export interface AgentStatsRead {
  name: string;
  setUp: boolean;
  /** Null for a file that is not there. */
  memory: Record<MemoryFileName, MemoryFileRead | null>;
}

/** The size and the memory are read apart: either can be missing while the other was read. */
export interface HostStatsRead {
  /** Kilobytes on disk: of the user's whole storage with containers, of the homes of the agents named without. Null when nothing was measured. */
  usedKb: number | null;
  /** False: not all of it is known to have been counted, so there are at least `usedKb`. */
  complete: boolean;
  /** One entry per agent asked for, in the order asked. Null when their memory could not be read. */
  agents: AgentStatsRead[] | null;
}

/** The names of a read: between one and STATS_MAX_AGENTS agent names, none twice. Null for anything else. */
export function statsAgentNames(given: unknown): string[] | null {
  const names = typeof given === 'string' ? [given] : given;
  if (!Array.isArray(names) || names.length < 1 || names.length > STATS_MAX_AGENTS) return null;
  if (!names.every((name): name is string => agentKindOf(name) !== null) || new Set(names).size !== names.length) return null;
  return names;
}

/** Line breaks and tabs stay; no other control character reaches a page. */
function clean(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '\ufffd');
}

const fileSchema = z.object({ text: z.string().max(MEMORY_READ_BYTES * 4), truncated: z.boolean() }).nullable();
const kilobytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
/**
 * A size, as the script gives it to the manager and the manager to the website. `used_kb` is
 * all there is, or null. What was counted when that is not known to be all is `at_least_kb`:
 * a name of its own, so that an older manager or website never takes it for the whole.
 */
const sizeFields = { used_kb: kilobytes, at_least_kb: kilobytes.optional() };
const scriptSchema = z.object({
  ...sizeFields,
  agents: z.record(z.string(), z.object({ set_up: z.boolean(), memory: z.object({ 'MEMORY.md': fileSchema, 'USER.md': fileSchema }) })).nullable(),
});

/** A size off the wire. An older script or manager keeps it to itself when a part was not counted, so its number is only the least there is. */
export function sizeRead(size: { used_kb: number | null; at_least_kb?: number | null }): Pick<HostStatsRead, 'usedKb' | 'complete'> {
  if (size.used_kb !== null && size.at_least_kb !== undefined) return { usedKb: size.used_kb, complete: true };
  return { usedKb: size.used_kb ?? size.at_least_kb ?? null, complete: false };
}

/**
 * What read_stats.py printed, checked. A container is not trusted with the shape of its
 * answer: anything else than the one expected line reads as no answer (null), and only the
 * agents that were asked about are taken from it.
 */
export function parseScriptStats(stdout: string, names: readonly string[]): HostStatsRead | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return null;
  }
  const checked = scriptSchema.safeParse(parsed);
  if (!checked.success) return null;
  const { agents: printed } = checked.data;
  const size = sizeRead(checked.data);
  if (printed === null) return size.usedKb === null ? null : { ...size, agents: null };
  const agents = names.map((name): AgentStatsRead => {
    const seen = Object.hasOwn(printed, name) ? printed[name] : undefined;
    const file = (which: MemoryFileName) => {
      const read = seen?.set_up ? seen.memory[which] : null;
      return read ? { text: clean(read.text), truncated: read.truncated } : null;
    };
    return { name, setUp: seen?.set_up === true, memory: { 'MEMORY.md': file('MEMORY.md'), 'USER.md': file('USER.md') } };
  });
  return { ...size, agents };
}

/** A read for a user who has nothing on the agent host yet: only for one of whom that was found out. */
export function emptyStats(names: readonly string[]): HostStatsRead {
  return { usedKb: 0, complete: true, agents: names.map((name) => ({ name, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } })) };
}

/** True for a folder that is really there: not a link to one. */
function isRealDir(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** How a file fails to open when no plain file is there: nothing, or something else in its place. Any other failure means that it cannot be told. */
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENXIO']);
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';

/** The start of a plain file, or null when there is none. A link in the file's place is not followed. Throws when it is there and cannot be read. */
function readPlainFile(file: string): MemoryFileRead | null {
  let handle: number;
  try {
    handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (NOT_THERE.has(codeOf(error))) return null;
    throw error;
  }
  try {
    if (!fs.fstatSync(handle).isFile()) return null;
    const buffer = Buffer.alloc(MEMORY_READ_BYTES + 1);
    const read = fs.readSync(handle, buffer, 0, buffer.length, 0);
    return { text: clean(buffer.subarray(0, Math.min(read, MEMORY_READ_BYTES)).toString('utf8')), truncated: read > MEMORY_READ_BYTES };
  } finally {
    fs.closeSync(handle);
  }
}

/** Kilobytes on disk under some folders, links counted as links and never followed. Not complete when a part could not be looked at, or when `stop` said to end before that. */
async function diskKb(roots: readonly string[], stop: () => boolean): Promise<{ usedKb: number; complete: boolean }> {
  let blocks = 0;
  let left = MAX_ENTRIES;
  let complete = true;
  const pending = [...roots];
  while (pending.length > 0) {
    if (left % ENTRIES_AT_ONCE === 0) await new Promise((resolve) => setImmediate(resolve));
    if (left === 0 || stop()) {
      complete = false;
      break;
    }
    left -= 1;
    const target = pending.pop() as string;
    try {
      const entry = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!entry) continue;
      blocks += entry.blocks;
      if (entry.isDirectory()) for (const name of fs.readdirSync(target)) pending.push(path.join(target, name));
    } catch (error) {
      // A folder that went away since it was found holds nothing any more.
      if (codeOf(error) !== 'ENOENT') complete = false;
    }
  }
  return { usedKb: Math.ceil((blocks * 512) / 1024), complete };
}

/** What one agent remembers. Throws when that cannot be told. */
function readProfileAgent(profilesDir: string, name: string): AgentStatsRead {
  const home = path.join(profilesDir, name);
  if (agentKindOf(name) === null || !isRealDir(home) || fs.lstatSync(path.join(home, MARKER), { throwIfNoEntry: false })?.isFile() !== true) {
    return { name, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } };
  }
  const memories = path.join(home, 'memories');
  const file = (which: MemoryFileName) => (isRealDir(memories) ? readPlainFile(path.join(memories, which)) : null);
  return { name, setUp: true, memory: { 'MEMORY.md': file('MEMORY.md'), 'USER.md': file('USER.md') } };
}

/**
 * Without containers: the homes of the agents named, read by the agent manager's own account.
 * `profilesDir` is the manager's; the names must have been checked (`statsAgentNames`).
 * `caller` aborts when nobody waits for the answer any more.
 */
export async function readProfileStats(profilesDir: string, names: readonly string[], caller?: AbortSignal, now: () => number = Date.now): Promise<HostStatsRead> {
  const until = now() + STATS_READ_MS - ANSWER_MS;
  // The template every agent is made from is in it as well, so a folder that is not there means
  // a home that is not mounted or not set up, not a user without agents.
  if (fs.statSync(profilesDir, { throwIfNoEntry: false })?.isDirectory() !== true) throw new Error('the folder of the agent homes is not there');
  let agents: AgentStatsRead[] | null;
  try {
    agents = names.map((name) => readProfileAgent(profilesDir, name));
  } catch {
    // Something is there that cannot be read. That is not an agent without a memory.
    agents = null;
  }
  const homes = names.filter((name) => agentKindOf(name) !== null).map((name) => path.join(profilesDir, name)).filter(isRealDir);
  return { ...(await diskKb(homes, () => caller?.aborted === true || now() >= until)), agents };
}

/** How a read goes over the wire from the agent manager to the website. */
export const statsReplySchema = z.object({
  isolation: z.enum(['profiles', 'containers']),
  storage: z.object({ ...sizeFields, cap_mb: z.number().int().min(1).nullable(), measured_at: z.string().min(1).max(40) }),
  agents: z
    .array(z.object({ name: z.string(), set_up: z.boolean(), memory: z.object({ 'MEMORY.md': fileSchema, 'USER.md': fileSchema }) }))
    .max(STATS_MAX_AGENTS)
    .nullable(),
});
export type StatsReply = z.infer<typeof statsReplySchema>;

export function statsReply(isolation: StatsReply['isolation'], read: HostStatsRead, capMb: number | null, measuredAt: string): StatsReply {
  return {
    isolation,
    storage: { used_kb: read.complete ? read.usedKb : null, at_least_kb: read.complete ? null : read.usedKb, cap_mb: capMb, measured_at: measuredAt },
    agents: read.agents?.map((a) => ({ name: a.name, set_up: a.setUp, memory: a.memory })) ?? null,
  };
}

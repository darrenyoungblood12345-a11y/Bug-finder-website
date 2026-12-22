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
/** Written into an agent's home once it is fully set up (as in manager.ts and the container's scripts). */
const MARKER = '.bug-finder-agent';
/** Most entries of the agent homes that are looked at to add up their size. */
const MAX_ENTRIES = 500_000;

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

export interface HostStatsRead {
  /** Kilobytes on disk: of the user's whole storage with containers, of the homes of the agents named without. */
  usedKb: number;
  /** One entry per agent asked for, in the order asked. */
  agents: AgentStatsRead[];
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
const scriptSchema = z.object({
  used_kb: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  agents: z.record(z.string(), z.object({ set_up: z.boolean(), memory: z.object({ 'MEMORY.md': fileSchema, 'USER.md': fileSchema }) })),
});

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
  const agents = names.map((name): AgentStatsRead => {
    const seen = Object.hasOwn(checked.data.agents, name) ? checked.data.agents[name] : undefined;
    const file = (which: MemoryFileName) => {
      const read = seen?.set_up ? seen.memory[which] : null;
      return read ? { text: clean(read.text), truncated: read.truncated } : null;
    };
    return { name, setUp: seen?.set_up === true, memory: { 'MEMORY.md': file('MEMORY.md'), 'USER.md': file('USER.md') } };
  });
  return { usedKb: checked.data.used_kb, agents };
}

/** A read for a user who has nothing on the agent host yet. */
export function emptyStats(names: readonly string[]): HostStatsRead {
  return { usedKb: 0, agents: names.map((name) => ({ name, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } })) };
}

/** True for a folder that is really there: not a link to one. */
function isRealDir(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** The start of a plain file, or null when there is none. A link in the file's place is not followed. */
function readPlainFile(file: string): MemoryFileRead | null {
  let handle: number;
  try {
    handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    if (!fs.fstatSync(handle).isFile()) return null;
    const buffer = Buffer.alloc(MEMORY_READ_BYTES + 1);
    const read = fs.readSync(handle, buffer, 0, buffer.length, 0);
    return { text: clean(buffer.subarray(0, Math.min(read, MEMORY_READ_BYTES)).toString('utf8')), truncated: read > MEMORY_READ_BYTES };
  } catch {
    return null;
  } finally {
    fs.closeSync(handle);
  }
}

/** Kilobytes on disk under a folder, links counted as links and never followed. */
function diskKb(root: string, budget: { left: number }): number {
  let blocks = 0;
  const pending = [root];
  while (pending.length > 0) {
    const target = pending.pop() as string;
    const entry = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!entry) continue;
    budget.left -= 1;
    if (budget.left < 0) throw new Error('too many files to measure');
    blocks += entry.blocks;
    if (!entry.isDirectory()) continue;
    try {
      for (const name of fs.readdirSync(target)) pending.push(path.join(target, name));
    } catch {
      // A folder that cannot be listed counts as itself.
    }
  }
  return Math.ceil((blocks * 512) / 1024);
}

/**
 * Without containers: the homes of the agents named, read by the agent manager's own account.
 * `profilesDir` is the manager's; the names must have been checked (`statsAgentNames`).
 */
export function readProfileStats(profilesDir: string, names: readonly string[]): HostStatsRead {
  const budget = { left: MAX_ENTRIES };
  let usedKb = 0;
  const agents = names.map((name): AgentStatsRead => {
    const nothing: AgentStatsRead = { name, setUp: false, memory: { 'MEMORY.md': null, 'USER.md': null } };
    if (agentKindOf(name) === null) return nothing;
    const home = path.join(profilesDir, name);
    if (!isRealDir(home)) return nothing;
    usedKb += diskKb(home, budget);
    if (fs.lstatSync(path.join(home, MARKER), { throwIfNoEntry: false })?.isFile() !== true) return nothing;
    const memories = path.join(home, 'memories');
    const file = (which: MemoryFileName) => (isRealDir(memories) ? readPlainFile(path.join(memories, which)) : null);
    return { name, setUp: true, memory: { 'MEMORY.md': file('MEMORY.md'), 'USER.md': file('USER.md') } };
  });
  return { usedKb, agents };
}

/** How a read goes over the wire from the agent manager to the website. */
export const statsReplySchema = z.object({
  isolation: z.enum(['profiles', 'containers']),
  storage: z.object({ used_kb: z.number().int().min(0), cap_mb: z.number().int().min(1).nullable(), measured_at: z.string().min(1).max(40) }),
  agents: z
    .array(z.object({ name: z.string(), set_up: z.boolean(), memory: z.object({ 'MEMORY.md': fileSchema, 'USER.md': fileSchema }) }))
    .max(STATS_MAX_AGENTS),
});
export type StatsReply = z.infer<typeof statsReplySchema>;

export function statsReply(isolation: StatsReply['isolation'], read: HostStatsRead, capMb: number | null, measuredAt: string): StatsReply {
  return {
    isolation,
    storage: { used_kb: read.usedKb, cap_mb: capMb, measured_at: measuredAt },
    agents: read.agents.map((a) => ({ name: a.name, set_up: a.setUp, memory: a.memory })),
  };
}

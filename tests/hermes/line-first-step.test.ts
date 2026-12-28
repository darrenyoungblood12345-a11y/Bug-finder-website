import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStore } from '../../src/db/index.ts';
import { createHermesAgents } from '../../src/hermes/agents.ts';
import { createAgentLine } from '../../src/hermes/line.ts';
import type { Place } from '../../src/hermes/line.ts';
import { agentNameFor } from '../../src/hermes/names.ts';
import { CHAT, MODEL_LIMITS, fakeHost, fakeTime, hermesConfig } from './helpers.ts';
import type { RunEnd } from './helpers.ts';

// Regression: what a turn has to do first is asked when the turn before it is over, in a handler of
// that turn's promise. The site's records of runs are read there, and an error of the database that
// was thrown right away went to nobody: Node ends the process for that, and with it the website.

const moment = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const LIMITS = { agent: 5, user: 10, site: 10 };
const unreadable = () => Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });

let unhandled: unknown[] = [];
const note = (reason: unknown) => void unhandled.push(reason);
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', note);
});
afterEach(async () => {
  await moment();
  process.off('unhandledRejection', note);
  expect(unhandled).toEqual([]);
});

const giveBack = (place: Place) => place.free(Promise.resolve(), Promise.resolve());

describe('a first step that throws right away', () => {
  it('ends only its own turn, when the one before it is over', async () => {
    const line = createAgentLine(LIMITS);
    const first = await line.enter('agent', 'alice', 1000);
    const failing = line.enter('agent', 'alice', 1000, () => {
      throw unreadable();
    });
    const after = line.enter('agent', 'alice', 1000);
    giveBack(first);
    await expect(failing).rejects.toMatchObject({ code: 'SQLITE_IOERR' });
    giveBack(await after);
    await line.idle();
  });

  it('ends only its own turn, when nobody is before it', async () => {
    const line = createAgentLine(LIMITS);
    await expect(line.enter('agent', 'alice', 1000, () => { throw unreadable(); })).rejects.toMatchObject({ code: 'SQLITE_IOERR' });
    // It does not keep the place of the site either, which nobody would give back.
    giveBack(await line.enter('agent', 'alice', 1000));
    giveBack(await line.enter('other', 'bob', 1000));
    await line.idle();
  });

  it('ends only its own turn, when the one before it waited too long', async () => {
    const line = createAgentLine(LIMITS);
    const held = await line.enter('other', 'bob', 1000);
    const waiting = line.enter('agent', 'alice', 20);
    const failing = line.enter('agent', 'alice', 1000, () => { throw unreadable(); });
    await expect(waiting).rejects.toThrow('waited too long');
    await expect(failing).rejects.toMatchObject({ code: 'SQLITE_IOERR' });
    giveBack(held);
    await line.idle();
  });
});

describe('the records of runs cannot be read for a moment', () => {
  const ALICE = agentNameFor('usr_alice', 'prj_shop');

  it('when a waiting question comes up: only that one fails, and the next is answered', async () => {
    const host = fakeHost();
    const releases: Array<(end: RunEnd) => void> = [];
    host.answer = () => new Promise<RunEnd>((resolve) => releases.push(resolve));
    const store = openStore({ path: ':memory:' });
    let failing = 0;
    const runs = { ...store, listAgentRuns: () => { if (failing > 0) { failing -= 1; throw unreadable(); } return store.listAgentRuns(); } };
    const agents = createHermesAgents({ hermes: hermesConfig(), model: MODEL_LIMITS, fetch: host.fetch, runs });
    const alice = await agents.clientFor('usr_alice', 'prj_shop');
    const asked = [alice.chat(CHAT), alice.chat(CHAT), alice.chat(CHAT)];
    while (releases.length === 0) await moment(2);
    // The clean-up after the first answer reads them once, and then the second question does.
    failing = 2;
    releases[0]!('one');
    expect((await asked[0]!).content).toBe('one');
    await expect(asked[1]).rejects.toMatchObject({ code: 'SQLITE_IOERR' });
    while (releases.length < 2) await moment(2);
    releases[1]!('three');
    expect((await asked[2]!).content).toBe('three');
    await agents.stop!();
    expect(store.listAgentRuns()).toEqual([]);
    store.close();
  });

  it('while a lost run is looked for in the background: it is looked for again', async () => {
    const host = fakeHost();
    host.homes.add(ALICE);
    host.served.add(ALICE);
    host.cancelOnStop = false;
    host.runs.set('run_lost0001', { id: 'run_lost0001', agent: ALICE, body: {}, status: 'running', stopRequested: false });
    const store = openStore({ path: ':memory:' });
    store.setAgentRunId(store.beginAgentRun(ALICE), 'run_lost0001');
    const time = fakeTime();
    let failing = false;
    const runs = { ...store, listAgentRuns: () => { if (failing) throw unreadable(); return store.listAgentRuns(); } };
    const agents = createHermesAgents({ hermes: hermesConfig(), model: { ...MODEL_LIMITS, timeoutMs: 3_600_000 }, fetch: host.fetch, runs, client: { sleep: time.sleep, now: time.now, settleMs: 20_000 } });
    agents.recover!();
    while (host.stops.length === 0) await moment(2);
    failing = true;
    await moment(60);
    failing = false;
    host.runs.get('run_lost0001')!.status = 'cancelled';
    for (let i = 0; i < 300 && store.listAgentRuns().length > 0; i++) await moment(5);
    expect(store.listAgentRuns()).toEqual([]);
    expect(host.deletedSessions).toEqual(['run_lost0001']);
    await agents.stop!();
    store.close();
  });
});

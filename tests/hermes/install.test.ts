import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdsData, installNames, judgeOwner } from '../../src/hermes/install.ts';
import type { Evidence } from '../../src/hermes/install.ts';
import { userContainerNameFor } from '../../src/hermes/names.ts';

const ALICE = userContainerNameFor('usr_alice');
const MINE = 'a'.repeat(32);
const THEIRS = 'b'.repeat(32);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('names of an install on its Docker', () => {
  it('leaves the names of the default install as they always were', () => {
    const names = installNames('bugfinder');
    expect(names.door).toBe('bugfinder-door');
    for (const name of [ALICE, `${ALICE}-net`, `${ALICE}:/data`]) expect([names.inDocker(name), names.fromDocker(name)]).toEqual([name, name]);
    expect(names.bridge(ALICE)).toBe(`bfu${ALICE.slice(4, 16)}`);
    expect(names.alias(ALICE)).toBeNull();
  });

  it('puts another install\'s name on what is a user\'s and on nothing else', () => {
    const names = installNames('staging');
    expect(names.door).toBe('staging-door');
    expect([ALICE, `${ALICE}-net`, `${ALICE}:/data`, `${ALICE}:/data:ro`].map(names.inDocker)).toEqual([`staging-${ALICE}`, `staging-${ALICE}-net`, `staging-${ALICE}:/data`, `staging-${ALICE}:/data:ro`]);
    for (const other of [`device=/srv/homes/${ALICE}`, `--network-alias=${ALICE}`, `${ALICE}0`, 'staging-door', '--name']) expect(names.inDocker(other)).toBe(other);
    expect(names.fromDocker(`staging-${ALICE}-net`)).toBe(`${ALICE}-net`);
    expect(names.bridge(ALICE)).toMatch(/^bfu[0-9a-f]{12}$/);
    expect(names.bridge(ALICE)).not.toBe(installNames('other').bridge(ALICE));
    expect(names.alias(ALICE)).toBe(ALICE);
  });
});

describe('whose the things under an install\'s name are', () => {
  const nothing: Evidence = { ownId: null, ids: new Set(), containers: false, sameDoor: false, volumes: [], madeFor: null, bare: false, usedBefore: false };
  const old = { ...nothing, containers: true };

  it.each<[string, Partial<Evidence>, string | null | 'refused']>([
    ['nothing there yet', nothing, null],
    ['its own id', { ownId: MINE, ids: new Set([MINE]), containers: true, usedBefore: true }, MINE],
    ['another id', { ownId: MINE, ids: new Set([THEIRS]), containers: true, usedBefore: true }, 'refused'],
    ['its own id and another', { ownId: MINE, ids: new Set([MINE, THEIRS]), volumes: ['here'], usedBefore: true }, 'refused'],
    ['an id, in a folder that lost its own', { ids: new Set([THEIRS]), volumes: ['here', 'copied'], usedBefore: true }, THEIRS],
    ['an id, in a folder nothing was kept in', { ids: new Set([THEIRS]), volumes: ['here'] }, 'refused'],
    ['an id made for this folder, whose volumes are gone', { ids: new Set([THEIRS]), madeFor: 'here', containers: true, usedBefore: true }, THEIRS],
    ['an id made for this folder, which is empty', { ids: new Set([THEIRS]), madeFor: 'here', containers: true }, 'refused'],
    ['an id made for this folder, and nothing else yet', { ids: new Set([THEIRS]), madeFor: 'here', bare: true }, THEIRS],
    ['an id made for this folder, with storage elsewhere', { ids: new Set([THEIRS]), madeFor: 'here', volumes: ['here', 'elsewhere'], usedBefore: true }, 'refused'],
    ['an id on a door with its settings, and nothing that ties the folder to it', { ids: new Set([THEIRS]), sameDoor: true, containers: true, usedBefore: true }, 'refused'],
    ['the same with the id confirmed by the operator', { ownId: THEIRS, ids: new Set([THEIRS]), sameDoor: true, containers: true, usedBefore: true }, THEIRS],
    ['the same with a user\'s volume that leads here', { ids: new Set([THEIRS]), sameDoor: true, volumes: ['here'], containers: true, usedBefore: true }, THEIRS],
    ['the same with a door that has other settings', { ids: new Set([THEIRS]), containers: true, usedBefore: true }, 'refused'],
    ['the same with a door made for another folder', { ids: new Set([THEIRS]), sameDoor: true, madeFor: 'elsewhere', containers: true, usedBefore: true }, 'refused'],
    ['the same with a user\'s volume that leads elsewhere', { ids: new Set([THEIRS]), sameDoor: true, volumes: ['elsewhere'], containers: true, usedBefore: true }, 'refused'],
    ['the same with two ids', { ids: new Set([MINE, THEIRS]), sameDoor: true, containers: true, usedBefore: true }, 'refused'],
    ['another id on a door with its settings', { ownId: MINE, ids: new Set([THEIRS]), sameDoor: true, containers: true, usedBefore: true }, 'refused'],
    ['an id, with storage in both folders', { ids: new Set([THEIRS]), volumes: ['here', 'elsewhere'], usedBefore: true }, 'refused'],
    ['its own id, with all storage elsewhere', { ownId: MINE, ids: new Set([MINE]), volumes: ['elsewhere'], usedBefore: true }, 'refused'],
    ['its own id, with some storage elsewhere', { ownId: MINE, ids: new Set([MINE]), volumes: ['here', 'elsewhere'], usedBefore: true }, MINE],
    ['no id, and a door with its settings', { ...old, sameDoor: true, volumes: ['here', 'elsewhere'] }, null],
    ['no id, other settings, and its own storage', { ...old, volumes: ['here', 'copied'] }, null],
    ['no id, other settings, and storage in both folders', { ...old, volumes: ['here', 'elsewhere'], usedBefore: true }, 'refused'],
    ['no id, other settings, no storage, in a folder used before', { ...old, usedBefore: true }, null],
    ['no id, other settings, no storage, in a new folder', old, 'refused'],
    ['no id and no containers, with storage in both folders', { volumes: ['here', 'elsewhere'] }, null],
  ])('%s', (_what, seen, expected) => {
    expect(judgeOwner({ ...nothing, ...seen })).toEqual(expected === 'refused' ? { ours: false } : { ours: true, id: expected });
  });

  it('takes a folder it may not look into for one that is in use, and a missing one for empty', () => {
    const refused = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    expect(holdsData('/srv/agents/homes/x')).toBe(true);
    refused.mockRestore();
    expect(holdsData('/no/such/folder')).toBe(false);
  });
});

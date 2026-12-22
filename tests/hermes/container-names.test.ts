import { describe, expect, it } from 'vitest';
import { agentKeyFor, agentNameFor, containerKeyFor, doorControlKeyFor, isAgentName, isUserContainerName, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { KEY_SECRET } from './helpers.ts';

describe('user container names', () => {
  it('is the same every time for one user, and different for every other', () => {
    expect(userContainerNameFor('usr_alice')).toBe(userContainerNameFor('usr_alice'));
    const names = ['usr_alice', 'usr_bob', 'usr_alice ', 'USR_ALICE', 'usr_alic', ''].map(userContainerNameFor);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^bfu-[0-9a-f]{24}$/);
  });

  it('is never an agent\'s name, and an agent\'s name is never a container\'s', () => {
    const container = userContainerNameFor('usr_alice');
    expect(isUserContainerName(container)).toBe(true);
    expect(isAgentName(container)).toBe(false);
    expect(isUserContainerName(agentNameFor('usr_alice', 'prj_shop'))).toBe(false);
    expect(isUserContainerName(personalAgentNameFor('usr_alice'))).toBe(false);
    // The user's id is not readable from the name, and neither is the personal agent's name.
    expect(container).not.toContain('alice');
    expect(container.slice(4)).not.toBe(personalAgentNameFor('usr_alice').slice(4));
  });

  it('accepts nothing else as a container name', () => {
    const good = `bfu-${'0123456789abcdef01234567'}`;
    for (const bad of [undefined, null, 7, '', 'bfu-', `${good}0`, good.slice(0, -1), good.toUpperCase(), `${good}\n`, ` ${good}`, `${good}-net`, 'bugfinder-door', `bfu-${'g'.repeat(24)}`, `${good}/..`, [good]]) {
      expect(isUserContainerName(bad)).toBe(false);
    }
    expect(isUserContainerName(good)).toBe(true);
  });
});

describe('container keys', () => {
  it('gives every container a key of its own that the secret alone decides', () => {
    const alice = userContainerNameFor('usr_alice');
    const bob = userContainerNameFor('usr_bob');
    expect(containerKeyFor(KEY_SECRET, alice)).toBe(containerKeyFor(KEY_SECRET, alice));
    expect(containerKeyFor(KEY_SECRET, alice)).not.toBe(containerKeyFor(KEY_SECRET, bob));
    expect(containerKeyFor(`${KEY_SECRET}x`, alice)).not.toBe(containerKeyFor(KEY_SECRET, alice));
    // What the agent image's start script asks of a key: plain letters and digits, long enough.
    expect(containerKeyFor(KEY_SECRET, alice)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never equals a key of another kind made from the same secret', () => {
    const alice = userContainerNameFor('usr_alice');
    const keys = [containerKeyFor(KEY_SECRET, alice), agentKeyFor(KEY_SECRET, alice), doorControlKeyFor(KEY_SECRET), agentKeyFor(KEY_SECRET, personalAgentNameFor('usr_alice'))];
    expect(new Set(keys).size).toBe(keys.length);
    expect(doorControlKeyFor(KEY_SECRET)).toMatch(/^[0-9a-f]{64}$/);
  });
});

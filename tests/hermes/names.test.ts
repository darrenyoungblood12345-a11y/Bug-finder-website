import { describe, expect, it } from 'vitest';
import { AGENT_NAME_PATTERN, agentKeyFor, agentNameFor, isAgentName } from '../../src/hermes/names.ts';
import { KEY_SECRET } from './helpers.ts';

/** What `hermes profile create` accepts as a name. */
const HERMES_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

describe('agent names', () => {
  it('gives the same user and project the same name every time', () => {
    expect(agentNameFor('usr_alice', 'prj_shop')).toBe(agentNameFor('usr_alice', 'prj_shop'));
  });

  it('gives every user, and every project of one user, a different name', () => {
    const names = [
      agentNameFor('usr_alice', 'prj_shop'),
      agentNameFor('usr_alice', 'prj_blog'),
      agentNameFor('usr_bob', 'prj_shop'),
      agentNameFor('usr_bob', 'prj_blog'),
    ];
    expect(new Set(names).size).toBe(4);
  });

  it('does not confuse ids that only differ in where one ends and the next begins', () => {
    expect(agentNameFor('ab', 'c')).not.toBe(agentNameFor('a', 'bc'));
    expect(agentNameFor('a:b', 'c')).not.toBe(agentNameFor('a', 'b:c'));
  });

  it('is a fixed shape that Hermes accepts as a profile name and that says nothing about the user', () => {
    const name = agentNameFor('usr_alice', 'prj_shop');
    expect(name).toMatch(AGENT_NAME_PATTERN);
    expect(name).toMatch(HERMES_PROFILE_NAME);
    expect(name).not.toContain('alice');
    expect(name).not.toContain('shop');
    // Whatever the ids hold, the name keeps its shape.
    expect(agentNameFor('../../etc', 'x y\n--clone-from other')).toMatch(AGENT_NAME_PATTERN);
  });

  it('recognises only names of that exact shape', () => {
    expect(isAgentName(agentNameFor('u', 'p'))).toBe(true);
    for (const bad of ['', 'default', 'bugfinder-template', 'bf-', 'bf-ABCDEF0123456789abcdef01', `bf-${'a'.repeat(23)}`, `bf-${'a'.repeat(25)}`, `bf-${'a'.repeat(24)}/..`, `../bf-${'a'.repeat(24)}`, ` bf-${'a'.repeat(24)}`, `bf-${'a'.repeat(24)}\n`, 42, null, undefined]) {
      expect(isAgentName(bad)).toBe(false);
    }
  });
});

describe('per-agent keys', () => {
  it('derives a different key for every agent and every secret, and the same key each time', () => {
    const a = agentNameFor('usr_alice', 'prj_shop');
    const b = agentNameFor('usr_bob', 'prj_shop');
    expect(agentKeyFor(KEY_SECRET, a)).toBe(agentKeyFor(KEY_SECRET, a));
    expect(agentKeyFor(KEY_SECRET, a)).not.toBe(agentKeyFor(KEY_SECRET, b));
    expect(agentKeyFor(`${KEY_SECRET}x`, a)).not.toBe(agentKeyFor(KEY_SECRET, a));
    expect(agentKeyFor(KEY_SECRET, a)).toMatch(/^[0-9a-f]{64}$/);
    expect(agentKeyFor(KEY_SECRET, a)).not.toContain(KEY_SECRET);
  });
});

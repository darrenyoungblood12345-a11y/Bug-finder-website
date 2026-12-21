import { describe, expect, it } from 'vitest';
import { CANARY_AGENT } from '../../src/hermes/agents.ts';
import { AGENT_NAME_PATTERN, agentKeyFor, agentKindOf, agentNameFor, isAgentName, personalAgentNameFor } from '../../src/hermes/names.ts';
import { KEY_SECRET } from './helpers.ts';

describe('personal agent names', () => {
  it('is the same for a user every time and different for every user', () => {
    expect(personalAgentNameFor('usr_alice')).toBe(personalAgentNameFor('usr_alice'));
    expect(personalAgentNameFor('usr_alice')).not.toBe(personalAgentNameFor('usr_bob'));
  });

  it('is a name Hermes accepts that says nothing about the user, whatever the id holds', () => {
    for (const id of ['usr_alice', '../../etc', 'x\n--clone-from other', '']) {
      const name = personalAgentNameFor(id);
      expect(name).toMatch(/^bfp-[0-9a-f]{24}$/);
      expect(name).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
      expect(name).toMatch(AGENT_NAME_PATTERN);
      expect(name).not.toContain('alice');
    }
  });

  it('can never be the name of a project agent, because the two shapes exclude each other', () => {
    // The same digest in both shapes: still two names, each of one kind only.
    const hex = '0123456789abcdef01234567';
    expect(agentKindOf(`bf-${hex}`)).toBe('project');
    expect(agentKindOf(`bfp-${hex}`)).toBe('personal');
    for (const user of ['usr_alice', 'usr_bob', '']) {
      expect(agentKindOf(personalAgentNameFor(user))).toBe('personal');
      for (const project of ['prj_shop', '', 'personal']) expect(agentKindOf(agentNameFor(user, project))).toBe('project');
    }
  });

  it('leaves the names of existing project agents as they were', () => {
    expect(agentNameFor('usr_alice', 'prj_shop')).toBe('bf-00059773f026bb6cc0c23559');
  });

  it('recognises nothing else as an agent, the canary included', () => {
    const hex = 'a'.repeat(24);
    for (const bad of [CANARY_AGENT, `bfp${hex}`, `bfp-${hex}a`, `bfp-${hex.slice(1)}`, `bfpp-${hex}`, `bfx-${hex}`, `bfp-${hex.toUpperCase()}`, `bfp-${hex}\n`, `bfp-${hex}/..`, `bf-p${hex}`, 7, null, undefined]) {
      expect(agentKindOf(bad)).toBeNull();
      expect(isAgentName(bad)).toBe(false);
    }
  });

  it('has a key of its own', () => {
    const keys = [personalAgentNameFor('usr_alice'), personalAgentNameFor('usr_bob'), agentNameFor('usr_alice', 'prj_shop')].map((name) => agentKeyFor(KEY_SECRET, name));
    expect(new Set(keys).size).toBe(3);
  });
});

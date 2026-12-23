import { describe, expect, it } from 'vitest';
import { ContainerError } from '../../src/hermes/containers.ts';
import type { ContainerProvisioner } from '../../src/hermes/containers.ts';
import { MANAGER_ROUTES, createManagerServer } from '../../src/hermes/manager.ts';
import type { AgentProvisioner } from '../../src/hermes/manager.ts';
import { agentNameFor, personalAgentNameFor, userContainerNameFor } from '../../src/hermes/names.ts';
import { emptyStats } from '../../src/hermes/stats-read.ts';
import { MANAGER_SECRET } from './helpers.ts';

const ALICE = userContainerNameFor('usr_alice');
const SHOP = agentNameFor('usr_alice', 'prj_shop');
const OWN = personalAgentNameFor('usr_alice');
const auth = { authorization: `Bearer ${MANAGER_SECRET}` };

/** Containers as the manager's routes see them: what was asked for, and what to answer. */
function stub(overrides: Partial<ContainerProvisioner> = {}) {
  const asked: string[] = [];
  const setUp = new Set<string>();
  const containers: ContainerProvisioner = {
    start: async () => undefined,
    ensure: async (container, agent) => {
      asked.push(`${container}/${agent}`);
      const created = !setUp.has(`${container}/${agent}`);
      setUp.add(`${container}/${agent}`);
      return { created };
    },
    isSetUp: (container, agent) => setUp.has(`${container}/${agent}`),
    health: async () => ({ ok: true, problem: null }),
    sweep: async () => undefined,
    importMemory: async () => ({ written: [] }),
    readStats: async (_container, agents) => ({ read: emptyStats(agents), measuredAt: 0, capMb: 3072 }),
    running: () => [],
    stop: async () => undefined,
    ...overrides,
  };
  const errors: string[] = [];
  return { app: createManagerServer({ containers, sharedSecret: MANAGER_SECRET, onError: (m) => errors.push(m) }), asked, errors };
}

describe('agent manager service with one container per user', () => {
  it('needs the shared secret for everything', async () => {
    const { app, asked } = stub();
    for (const attempt of [
      { method: 'GET' as const, url: MANAGER_ROUTES.health },
      { method: 'GET' as const, url: MANAGER_ROUTES.userAgent(ALICE, SHOP) },
      { method: 'PUT' as const, url: MANAGER_ROUTES.userAgent(ALICE, SHOP) },
      { method: 'PUT' as const, url: MANAGER_ROUTES.agent(SHOP) },
      { method: 'GET' as const, url: '/v1/users' },
    ]) {
      for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: MANAGER_SECRET }]) {
        expect((await app.inject({ ...attempt, headers })).statusCode).toBe(401);
      }
    }
    expect(asked).toEqual([]);
  });

  it('sets an agent up in its user\'s container and says whether it was new', async () => {
    const { app, asked } = stub();
    const first = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth });
    expect([first.statusCode, first.json()]).toEqual([201, { name: SHOP, container: ALICE, created: true }]);
    const second = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth });
    expect([second.statusCode, second.json()]).toEqual([200, { name: SHOP, container: ALICE, created: false }]);
    const own = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.userAgent(ALICE, OWN), headers: auth });
    expect(own.statusCode).toBe(201);
    expect(asked).toEqual([`${ALICE}/${SHOP}`, `${ALICE}/${SHOP}`, `${ALICE}/${OWN}`]);
  });

  it('says whether an agent was set up before, without asking for a container', async () => {
    const { app, asked } = stub();
    const before = await app.inject({ method: 'GET', url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth });
    expect([before.statusCode, before.json()]).toEqual([200, { name: SHOP, container: ALICE, set_up: false }]);
    expect(asked).toEqual([]);
    await app.inject({ method: 'PUT', url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth });
    expect((await app.inject({ method: 'GET', url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth })).json()).toEqual({ name: SHOP, container: ALICE, set_up: true });
    expect(asked).toHaveLength(1);
  });

  it('accepts nothing but the two names: no paths, flags, images or other containers', async () => {
    const { app, asked } = stub();
    const bad: Array<[string, string]> = [
      ['bugfinder-door', SHOP],
      [SHOP, SHOP],
      [`${ALICE}x`, SHOP],
      [ALICE.toUpperCase(), SHOP],
      ['--privileged', SHOP],
      ['...', SHOP],
      [ALICE, 'default'],
      [ALICE, 'bugfinder-template'],
      [ALICE, 'bf-canary-not-an-agent'],
      [ALICE, '--clone-all'],
      [ALICE, encodeURIComponent('../../etc')],
      [ALICE, ALICE],
    ];
    for (const [container, name] of bad) {
      for (const method of ['GET', 'PUT'] as const) {
        const res = await app.inject({ method, url: `/v1/users/${container}/agents/${name}`, headers: auth });
        expect([container, name, method, res.statusCode]).toEqual([container, name, method, 400]);
        expect(res.json().error.code).toBe('invalid_name');
      }
    }
    // Nothing in a query or a body reaches the containers either.
    const res = await app.inject({ method: 'PUT', url: `${MANAGER_ROUTES.userAgent(ALICE, SHOP)}?image=other&privileged=1`, headers: { ...auth, 'content-type': 'application/json' }, payload: { image: 'other', args: ['--privileged'] } });
    expect(res.statusCode).toBe(201);
    expect(asked).toEqual([`${ALICE}/${SHOP}`]);
  });

  it('has no way to list, read into, change or remove a container or an agent', async () => {
    const { app } = stub();
    for (const method of ['POST', 'DELETE', 'PATCH'] as const) {
      expect((await app.inject({ method, url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth })).statusCode).toBe(404);
    }
    for (const url of ['/v1/users', `/v1/users/${ALICE}`, `/v1/users/${ALICE}/agents`, `/v1/users/${ALICE}/agents/${SHOP}/memory`, '/v1/containers']) {
      expect((await app.inject({ method: 'GET', url, headers: auth })).statusCode).toBe(404);
    }
  });

  it('answers 503 with the reason, and nothing about the host, when a container cannot serve', async () => {
    for (const code of ['at_capacity', 'storage_full', 'start_failed', 'door_unavailable', 'docker_unavailable', 'create_failed', 'instructions_missing'] as const) {
      const { app } = stub({
        ensure: async () => {
          throw new ContainerError(code, 'Could not serve.');
        },
      });
      const res = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth });
      expect([code, res.statusCode, res.json().error.code]).toEqual([code, 503, code]);
    }
    const { app, errors } = stub({
      ensure: async () => {
        throw new Error('EACCES: /srv/agents/homes/secret-path');
      },
    });
    const res = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret-path');
    expect(errors.join('\n')).toContain('secret-path');
  });

  it('reports its health from Docker, the images and the door, for both kinds of agent', async () => {
    const healthy = stub();
    expect((await healthy.app.inject({ method: 'GET', url: MANAGER_ROUTES.health, headers: auth })).json()).toEqual({ ok: true, isolation: 'containers' });
    expect((await healthy.app.inject({ method: 'GET', url: MANAGER_ROUTES.personalHealth, headers: auth })).json()).toEqual({ ok: true, isolation: 'containers' });

    const broken = stub({ health: async () => ({ ok: false, problem: 'the agent door does not answer' }) });
    const res = await broken.app.inject({ method: 'GET', url: MANAGER_ROUTES.health, headers: auth });
    expect(res.json()).toEqual({ ok: false, isolation: 'containers' });
    expect(broken.errors).toEqual(['not ready: the agent door does not answer']);
  });

  it('says which image the door was made from, beside what it always says', async () => {
    const { app } = stub({ health: async () => ({ ok: true, problem: null, doorImage: 'sha256:0123' }) });
    const res = await app.inject({ method: 'GET', url: MANAGER_ROUTES.health, headers: auth });
    expect(res.json()).toEqual({ ok: true, isolation: 'containers', door_image: 'sha256:0123' });
    expect(res.body).toContain('"ok":true');
  });

  it('refuses a website that expects the other way of keeping agents apart, in both directions', async () => {
    const { app, asked } = stub();
    const res = await app.inject({ method: 'PUT', url: MANAGER_ROUTES.agent(SHOP), headers: auth });
    expect([res.statusCode, res.json().error.code]).toEqual([409, 'wrong_isolation']);
    expect(asked).toEqual([]);

    const created: string[] = [];
    const provisioner: AgentProvisioner = {
      ensure: async (name: string) => {
        created.push(name);
        return { created: true };
      },
      templatePresent: () => true,
    } as unknown as AgentProvisioner;
    const profiles = createManagerServer({ provisioner, sharedSecret: MANAGER_SECRET });
    for (const method of ['GET', 'PUT'] as const) {
      const other = await profiles.inject({ method, url: MANAGER_ROUTES.userAgent(ALICE, SHOP), headers: auth });
      expect([other.statusCode, other.json().error.code]).toEqual([409, 'wrong_isolation']);
    }
    expect(created).toEqual([]);
  });

  it('serves profiles or containers, never both and never neither', () => {
    const { containers, provisioner } = { containers: {} as ContainerProvisioner, provisioner: {} as AgentProvisioner };
    expect(() => createManagerServer({ sharedSecret: MANAGER_SECRET })).toThrow(/exactly one/);
    expect(() => createManagerServer({ containers, provisioner, sharedSecret: MANAGER_SECRET })).toThrow(/exactly one/);
  });
});

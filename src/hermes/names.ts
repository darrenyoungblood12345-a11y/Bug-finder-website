import { createHash, createHmac } from 'node:crypto';
import { doorAccessKeyFor as accessKeyFromControlKey, modelTokenFor } from './door.ts';

/**
 * Names of the Hermes agents the site uses. Hermes accepts `[a-z0-9][a-z0-9_-]{0,63}`; the
 * site only ever uses these two narrower shapes, and the agent manager refuses anything else:
 *   `bf-` + 24 hex   the agent of one user for one project
 *   `bfp-` + 24 hex  the personal agent of one user, for all of their projects
 * The prefixes differ, so no name can ever be of both kinds, whatever the digests are.
 */
export const AGENT_NAME_PATTERN = /^(bfp?)-[0-9a-f]{24}$/;

export type AgentKind = 'project' | 'personal';

/** Which kind of agent a name belongs to, or null when it is not an agent name at all. */
export function agentKindOf(value: unknown): AgentKind | null {
  const prefix = typeof value === 'string' ? AGENT_NAME_PATTERN.exec(value)?.[1] : undefined;
  if (prefix === undefined) return null;
  return prefix === 'bfp' ? 'personal' : 'project';
}

export function isAgentName(value: unknown): value is string {
  return agentKindOf(value) !== null;
}

/**
 * The agent of one user for one project. Stable for as long as both ids exist, different for
 * every other pair, and it does not reveal either id on the agent host.
 */
export function agentNameFor(userId: string, projectId: string): string {
  const digest = createHash('sha256').update(`bug-finder-agent:v1:${userId.length}:${userId}:${projectId}`, 'utf8').digest('hex');
  return `bf-${digest.slice(0, 24)}`;
}

/**
 * The personal agent of one user. Stable for as long as the user exists, different for every
 * other user, never the name of a project's agent, and it does not reveal the user id.
 */
export function personalAgentNameFor(userId: string): string {
  const digest = createHash('sha256').update(`bug-finder-personal-agent:v1:${userId}`, 'utf8').digest('hex');
  return `bfp-${digest.slice(0, 24)}`;
}

/**
 * The API key of one agent, for Hermes versions that give every agent its own key. Both the
 * website (to call the agent) and the agent manager (to write the key into the agent's home)
 * derive it from the same secret, so no key is stored or sent between them.
 */
export function agentKeyFor(secret: string, agentName: string): string {
  return createHmac('sha256', secret).update(`bug-finder-agent-key:v1:${agentName}`, 'utf8').digest('hex');
}

/**
 * With AGENT_ISOLATION=containers, every user has one container on the agent host that holds
 * all of that user's agents and nobody else's. Its name is `bfu-` + 24 hex, derived from the
 * user's id: stable for as long as the user exists, different for every other user, never an
 * agent's name, and it does not reveal the id on the agent host.
 */
export const USER_CONTAINER_PATTERN = /^bfu-[0-9a-f]{24}$/;

export function isUserContainerName(value: unknown): value is string {
  return typeof value === 'string' && USER_CONTAINER_PATTERN.test(value);
}

export function userContainerNameFor(userId: string): string {
  const digest = createHash('sha256').update(`bug-finder-user-container:v1:${userId}`, 'utf8').digest('hex');
  return `bfu-${digest.slice(0, 24)}`;
}

/**
 * The API key of one user's container. The website (to call the user's agents) and the agent
 * manager (to start the container with it) derive it from the same secret, so no key is stored
 * or sent between them, and a key that leaks opens one user's container only.
 */
export function containerKeyFor(secret: string, container: string): string {
  return createHmac('sha256', secret).update(`bug-finder-container-key:v1:${container}`, 'utf8').digest('hex');
}

/** The key to the agent door's own routes (who used which container, and when). Only the agent manager uses it. */
export function doorControlKeyFor(secret: string): string {
  return createHmac('sha256', secret).update('bug-finder-door-control:v1', 'utf8').digest('hex');
}

/**
 * What one user's container shows the agent door when it asks the model something. The agent
 * manager gives it to the container at its start; the door can make the same and compares.
 * It opens the door's model port and nothing else.
 */
export function containerModelTokenFor(secret: string, container: string): string {
  return modelTokenFor(doorControlKeyFor(secret), container);
}

/**
 * What the website and the agent manager show the agent door to be let through to a user's
 * container. It is not the door's control key and does not lead to it.
 */
export function doorAccessKeyFor(secret: string): string {
  return accessKeyFromControlKey(doorControlKeyFor(secret));
}

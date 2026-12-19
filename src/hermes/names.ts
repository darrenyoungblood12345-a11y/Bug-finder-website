import { createHash, createHmac } from 'node:crypto';

/**
 * Names of the Hermes agents the site uses. Hermes accepts `[a-z0-9][a-z0-9_-]{0,63}`; the
 * site only ever uses this narrower shape, and the agent manager refuses anything else.
 */
export const AGENT_NAME_PATTERN = /^bf-[0-9a-f]{24}$/;

export function isAgentName(value: unknown): value is string {
  return typeof value === 'string' && AGENT_NAME_PATTERN.test(value);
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
 * The API key of one agent, for Hermes versions that give every agent its own key. Both the
 * website (to call the agent) and the agent manager (to write the key into the agent's home)
 * derive it from the same secret, so no key is stored or sent between them.
 */
export function agentKeyFor(secret: string, agentName: string): string {
  return createHmac('sha256', secret).update(`bug-finder-agent-key:v1:${agentName}`, 'utf8').digest('hex');
}

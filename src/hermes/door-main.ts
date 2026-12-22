/**
 * Agent door entry point. It runs in a container of its own, started by the agent manager
 * (src/hermes/containers.ts) from the image in deploy/hermes/door:
 *   node door-main.ts
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { createDoor } from './door.ts';

function setting(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function port(name: string, fallback: number): number {
  const value = Number(setting(name) ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be a port number`);
  return value;
}

/** This container's IPv4 addresses, with the networks they are on. */
function addresses(): Array<{ name: string; address: string; cidr: string }> {
  const found: Array<{ name: string; address: string; cidr: string }> = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const one of list ?? []) {
      if (!one.internal && one.family === 'IPv4' && one.cidr) found.push({ name, address: one.address, cidr: one.cidr });
    }
  }
  return found;
}

/**
 * The door's address on the network it was started on: the one the way out goes through. The
 * users' networks have no way out, so it is the same one after Docker has restarted the door
 * with all of them attached.
 */
function frontAddress(): string {
  const all = addresses();
  if (all.length === 1) return (all[0] as { address: string }).address;
  let routes = '';
  try {
    routes = fs.readFileSync('/proc/net/route', 'utf8');
  } catch {
    // Not Linux: there is nothing to tell the networks apart by.
  }
  for (const line of routes.split('\n').slice(1)) {
    const [name, destination] = line.split('\t');
    const found = destination === '00000000' ? all.find((one) => one.name === name) : undefined;
    if (found) return found.address;
  }
  throw new Error(`the network the door was started on cannot be told from the others (${all.length} addresses, no way out through any)`);
}

/** True for an address on one of the users' networks: any network the door is on but the one it was started on. */
function onUserNetwork(front: string): (address: string) => boolean {
  return (address) => {
    if (!net.isIPv4(address)) return false;
    const users = new net.BlockList();
    for (const one of addresses()) {
      const [network, prefix] = one.cidr.split('/');
      if (one.address !== front && network && prefix) users.addSubnet(network, Number(prefix), 'ipv4');
    }
    return users.check(address, 'ipv4');
  };
}

function main(): void {
  const modelBaseUrl = setting('DOOR_MODEL_BASE_URL');
  const controlKey = setting('DOOR_CONTROL_KEY');
  if (modelBaseUrl === null) throw new Error('DOOR_MODEL_BASE_URL is required');
  if (controlKey === null) throw new Error('DOOR_CONTROL_KEY is required');
  const front = setting('DOOR_FRONT_ADDRESS') ?? frontAddress();
  const door = createDoor({ modelBaseUrl, modelApiKey: setting('DOOR_MODEL_API_KEY'), controlKey, frontAddress: front, agentAddressAllowed: onUserNetwork(front) });
  const inboundPort = port('DOOR_INBOUND_PORT', 8080);
  const modelPort = port('DOOR_MODEL_PORT', 8081);
  door.inbound.listen(inboundPort, front, () => console.log(`[door] inbound on ${front}:${inboundPort}`));
  door.model.listen(modelPort, '0.0.0.0', () => console.log(`[door] model requests on port ${modelPort}`));

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    for (const server of [door.inbound, door.model]) {
      server.close();
      server.closeAllConnections();
    }
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// One request that goes wrong in a way nobody foresaw must not take the door from everyone.
process.on('uncaughtException', (error) => console.error(`[door] unexpected error: ${error instanceof Error ? error.message : String(error)}`));

try {
  main();
} catch (error) {
  console.error(`[door] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

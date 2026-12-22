/**
 * Agent door entry point. It runs in a container of its own, started by the agent manager
 * (src/hermes/containers.ts) from the image in deploy/hermes/door:
 *   node door-main.ts
 */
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

/**
 * The door's address on the network it was started on. The agent manager starts it on one
 * network and attaches the users' networks afterwards, so at this moment there is exactly one.
 */
function frontAddress(): string {
  const found: string[] = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address.internal && address.family === 'IPv4') found.push(address.address);
    }
  }
  if (found.length !== 1) throw new Error(`the door must start on exactly one network, found ${found.length} addresses`);
  return found[0] as string;
}

function main(): void {
  const modelBaseUrl = setting('DOOR_MODEL_BASE_URL');
  const controlKey = setting('DOOR_CONTROL_KEY');
  if (modelBaseUrl === null) throw new Error('DOOR_MODEL_BASE_URL is required');
  if (controlKey === null) throw new Error('DOOR_CONTROL_KEY is required');
  const front = setting('DOOR_FRONT_ADDRESS') ?? frontAddress();
  const door = createDoor({ modelBaseUrl, modelApiKey: setting('DOOR_MODEL_API_KEY'), controlKey, frontAddress: front });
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

try {
  main();
} catch (error) {
  console.error(`[door] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

/**
 * Agent manager entry point (live mode, on the agent host). Run it as the same account, and
 * with the same HERMES_HOME, as the Hermes gateway:
 *   node src/hermes/manager-main.ts
 */
import { ConfigError, loadAgentManagerConfig } from '../config.ts';
import type { AgentManagerConfig } from '../config.ts';
import { createContainerProvisioner, defaultDockerRun, ContainerError } from './containers.ts';
import { PERSONAL_INSTRUCTIONS_FILE, createAgentProvisioner, createManagerServer, defaultHermesRun } from './manager.ts';

const logger = {
  info: (msg: string) => console.log(`[agents] ${msg}`),
  warn: (msg: string) => console.warn(`[agents] ${msg}`),
};

/** One container per user: brings the agent door up, then serves. */
async function containerServer(config: AgentManagerConfig) {
  const settings = config.containers;
  if (settings === null) throw new ConfigError('the container settings are missing');
  const containers = createContainerProvisioner({ settings, run: defaultDockerRun(settings.dockerBin), logger });
  await containers.start();
  const health = await containers.health();
  if (!health.ok) logger.warn(`no agent can be served yet: ${health.problem}`);
  logger.info(`one container per user: at most ${settings.maxRunning} running, stopped after ${Math.round(settings.idleMs / 1000)} s without a question, ${settings.storageCapMb} MB of storage each`);
  return createManagerServer({ containers, sharedSecret: config.sharedSecret, onError: (message) => logger.warn(message) });
}

async function profileServer(config: AgentManagerConfig) {
  const provisioner = createAgentProvisioner({
    hermesHome: config.hermesHome,
    templateProfile: config.templateProfile,
    run: defaultHermesRun(config.hermesBin, config.hermesHome),
    agentKeySecret: config.agentKeySecret,
    createTimeoutMs: config.createTimeoutMs,
    logger,
  });
  // After the per-agent key secret was rotated (or the key mode changed), every existing agent
  // home gets the new setting now; restart the gateway afterwards so it reads them.
  const keys = await provisioner.reconcileAll();
  logger.info(`agent key settings checked in ${keys.checked} agent home(s), ${keys.updated} brought up to date`);
  if (keys.failed > 0) logger.warn(`agent key settings could not be checked or changed in ${keys.failed} agent home(s): see the warnings above`);
  if (!provisioner.templatePresent()) logger.warn(`template profile "${config.templateProfile}" does not exist yet: no agent can be created until it does`);
  else if (!provisioner.templatePresent('personal')) logger.warn(`template profile "${config.templateProfile}" has no ${PERSONAL_INSTRUCTIONS_FILE}: no personal agent can be created until it does (project agents are not affected)`);
  return createManagerServer({ provisioner, sharedSecret: config.sharedSecret, onError: (message) => logger.warn(message) });
}

async function main(): Promise<void> {
  const config = loadAgentManagerConfig();
  const server = config.isolation === 'containers' ? await containerServer(config) : await profileServer(config);
  await server.listen({ host: config.host, port: config.port });
  logger.info(`agent manager listening on ${config.host}:${config.port}`);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, stopping`);
    server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  if (err instanceof ConfigError) console.error(`Configuration error: ${err.message}`);
  else if (err instanceof ContainerError) console.error(`The agent manager could not start: ${err.message} (${err.code}; see the warnings above)`);
  else console.error(err);
  process.exit(1);
});

/**
 * Agent manager entry point (live mode, on the agent host). Run it as the same account, and
 * with the same HERMES_HOME, as the Hermes gateway:
 *   node src/hermes/manager-main.ts
 */
import { ConfigError, loadAgentManagerConfig } from '../config.ts';
import type { AgentManagerConfig } from '../config.ts';
import { ProcessLockError } from '../core/process-lock.ts';
import { ContainerError } from './containers.ts';
import { startContainerManager } from './manager-startup.ts';
import { PERSONAL_INSTRUCTIONS_FILE, createAgentProvisioner, createManagerServer, defaultHermesRun } from './manager.ts';

const logger = {
  info: (msg: string) => console.log(`[agents] ${msg}`),
  warn: (msg: string) => console.warn(`[agents] ${msg}`),
};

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

/** Starts serving, and resolves to what ends it. */
async function serve(config: AgentManagerConfig): Promise<() => Promise<void>> {
  if (config.isolation === 'containers') return (await startContainerManager({ config, logger })).stop;
  const server = await profileServer(config);
  await server.listen({ host: config.host, port: config.port });
  logger.info(`agent manager listening on ${config.host}:${config.port}`);
  return () => server.close();
}

async function main(): Promise<void> {
  const stop = await serve(loadAgentManagerConfig());

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, stopping`);
    stop().then(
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
  else if (err instanceof ProcessLockError) console.error(`The agent manager could not start: ${err.message}`);
  else console.error(err);
  process.exit(1);
});

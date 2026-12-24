/**
 * Lab worker entry point (live mode). Run as its own unprivileged account:
 *   node src/lab/worker-main.ts
 * It accepts jobs over the contract in ./contract.ts and runs each one in throwaway containers.
 */
import { loadWorkerConfig } from '../config.ts';
import { createModelClient } from '../model/client.ts';
import { createModelSourceReviewer } from './checks/model-source-review.ts';
import { createTrafficWriters } from './traffic.ts';
import { startWorker } from './worker-startup.ts';

const logger = {
  info: (msg: string) => console.log(`[lab] ${msg}`),
  warn: (msg: string) => console.warn(`[lab] ${msg}`),
  error: (msg: string) => console.error(`[lab] ${msg}`),
};

async function main(): Promise<void> {
  const config = loadWorkerConfig();

  const model = createModelClient(config.model);
  const sourceReviewer = model.describe().configured ? createModelSourceReviewer({ model, secret: config.sharedSecret }) : null;
  if (!sourceReviewer) logger.warn('No local model configured: the model source review will report an error instead of running.');
  const trafficWriters = createTrafficWriters(config.model, config.traffic.models);
  if (trafficWriters.length === 0) logger.warn('TRAFFIC_MODELS is empty: the input-logging check will be skipped.');
  else logger.info(`input-logging check writes with ${trafficWriters.length} local model(s)`);

  // Takes the jobs directory's lock and binds the socket before touching any container or
  // job record; see worker-startup.ts for the order.
  const worker = await startWorker({ config, logger, sourceReviewer, trafficWriters });
  logger.info(`worker ${config.workerId} listening on ${config.host}:${config.port}`);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, stopping`);
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    worker.stop().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error: unknown) => {
  console.error(`[lab] failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

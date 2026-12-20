/**
 * Lab worker entry point (live mode). Run as its own unprivileged account:
 *   node src/lab/worker-main.ts
 * It accepts jobs over the contract in ./contract.ts and runs each one in throwaway containers.
 */
import fs from 'node:fs';
import { loadWorkerConfig } from '../config.ts';
import { createModelClient } from '../model/client.ts';
import { createModelSourceReviewer } from './checks/model-source-review.ts';
import { createDockerExecutor, defaultDockerRun, sweepLabLeftovers } from './executors/docker.ts';
import { createFileJobStore } from './job-store.ts';
import { createLabEngine } from './engine.ts';
import { createWorkerServer } from './worker-server.ts';
import { createTrafficWriters } from './traffic.ts';

const logger = {
  info: (msg: string) => console.log(`[lab] ${msg}`),
  warn: (msg: string) => console.warn(`[lab] ${msg}`),
  error: (msg: string) => console.error(`[lab] ${msg}`),
};

async function main(): Promise<void> {
  const config = loadWorkerConfig();
  for (const dir of [config.jobsDir, config.workDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const model = createModelClient(config.model);
  const sourceReviewer = model.describe().configured ? createModelSourceReviewer({ model }) : null;
  if (!sourceReviewer) logger.warn('No local model configured: the model source review will report an error instead of running.');
  const trafficWriters = createTrafficWriters(config.model, config.traffic.models);
  if (trafficWriters.length === 0) logger.warn('TRAFFIC_MODELS is empty: the input-logging check will be skipped.');
  else logger.info(`input-logging check writes with ${trafficWriters.length} local model(s)`);

  // Containers and networks a crashed or killed worker left behind are removed before any new job runs.
  const swept = await sweepLabLeftovers(defaultDockerRun(config.docker.bin));
  if (swept.containers > 0 || swept.networks > 0) logger.warn(`removed ${swept.containers} leftover container(s) and ${swept.networks} network(s)`);

  const executor = createDockerExecutor({
    docker: config.docker,
    snapshotDir: config.snapshotDir,
    workDir: config.workDir,
    sourceReviewer,
    trafficWriters,
  });
  const engine = createLabEngine({
    executor,
    jobs: createFileJobStore(config.jobsDir, { logger }),
    workerId: config.workerId,
    maxAttempts: config.maxAttempts,
    jobTimeoutMs: config.jobTimeoutMs,
    logger,
  });
  engine.start();

  const server = createWorkerServer({ engine, sharedSecret: config.sharedSecret });
  await server.listen({ host: config.host, port: config.port });
  logger.info(`worker ${config.workerId} listening on ${config.host}:${config.port}`);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, stopping`);
    // An unfinished job stays "running" on disk and is retried (or failed) at the next start.
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    Promise.allSettled([server.close(), engine.stop()]).then(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error: unknown) => {
  console.error(`[lab] failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

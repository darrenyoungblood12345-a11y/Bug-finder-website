import { composeServices } from './compose.ts';
import type { Services } from './compose.ts';
import { ConfigError, loadAppConfig } from './config.ts';
import type { AppConfig } from './config.ts';
import { buildApp } from './web/app.ts';

/** Longest a stopping site waits for the requests in progress before it cuts them off. */
const REQUESTS_LIMIT_MS = 30_000;

async function main(): Promise<void> {
  let config: AppConfig;
  let services: Services;
  try {
    config = loadAppConfig();
    services = composeServices(config);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Configuration error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  const app = buildApp(services);
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    console.error(`Could not listen on port ${config.port}: ${err instanceof Error ? err.message : 'unknown error'}`);
    await app.close().catch(() => undefined);
    await Promise.resolve(services.close()).catch(() => undefined);
    process.exit(1);
  }
  services.startPolling();
  services.logger.info(`Bug Finder listening on http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port} (${config.mode} mode)`);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    services.logger.info(`Received ${signal}, shutting down`);
    // No new requests from here on. Questions are given up on at once and not after the requests
    // in progress: one of those may be waiting for an answer that takes minutes.
    const requestsDone = app.close();
    services.stopAnswering().catch(() => undefined); // told by services.close() below
    // A browser keeps its connection open after the last answer, for longer than a stop may take.
    const hangUp = setInterval(() => app.server.closeIdleConnections(), 200);
    const limit = setTimeout(() => app.server.closeAllConnections(), REQUESTS_LIMIT_MS);
    requestsDone
      .finally(() => {
        clearInterval(hangUp);
        clearTimeout(limit);
      })
      .then(() => services.close())
      .then(
        () => process.exit(0),
        (err: unknown) => {
          services.logger.error(`Shutdown failed: ${err instanceof Error ? err.message : 'unknown error'}`);
          process.exit(1);
        },
      );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

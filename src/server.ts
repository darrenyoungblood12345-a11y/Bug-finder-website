import { ConfigError, loadAppConfig } from './config.ts';
import type { AppConfig } from './config.ts';
import { WebsiteStartError, startWebsite } from './startup.ts';
import type { RunningWebsite } from './startup.ts';

/** Longest a stopping site waits for the requests in progress before it cuts them off. */
const REQUESTS_LIMIT_MS = 30_000;

async function main(): Promise<void> {
  let config: AppConfig;
  let site: RunningWebsite;
  try {
    config = loadAppConfig();
    site = await startWebsite(config);
  } catch (err) {
    if (err instanceof ConfigError || err instanceof WebsiteStartError) {
      console.error(err instanceof ConfigError ? `Configuration error: ${err.message}` : err.message);
      process.exit(1);
    }
    throw err;
  }
  const { app, services } = site;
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
    services.stopAnswering().catch(() => undefined); // told by site.close() below
    // A browser keeps its connection open after the last answer, for longer than a stop may take.
    const hangUp = setInterval(() => app.server.closeIdleConnections(), 200);
    const limit = setTimeout(() => app.server.closeAllConnections(), REQUESTS_LIMIT_MS);
    requestsDone
      .finally(() => {
        clearInterval(hangUp);
        clearTimeout(limit);
      })
      .then(() => site.close())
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

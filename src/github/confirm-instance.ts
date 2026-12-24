/**
 * Operator command: confirm that the accounts stored in the live database are of the GitHub
 * instance that GITHUB_API_BASE_URL names.
 *
 *   node --env-file=.env src/github/confirm-instance.ts
 *
 * Only needed for a database from before the site recorded its instance. There, an account counts
 * as the same person when both its GitHub id and its login are what they were; this is for those
 * who have changed their login since. It also corrects the instance on record when the first start
 * was made with a wrong address, as long as nobody has signed in with that one. Run it with the
 * website's settings, and only if the site never used another GitHub instance: an account number
 * means someone else there. The website must be stopped: one that runs may still talk to the wrong
 * address, so the command takes the same lock as the website and does nothing when it cannot.
 */
import fs from 'node:fs';
import { ConfigError, githubIssuer, loadAppConfig } from '../config.ts';
import { lockDatabase } from '../core/database-lock.ts';
import { ProcessLockError } from '../core/process-lock.ts';
import type { ProcessLock } from '../core/process-lock.ts';
import { openStore } from '../db/index.ts';

function main(): number {
  let config;
  try {
    config = loadAppConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Configuration error: ${err.message}`);
      return 1;
    }
    throw err;
  }
  if (config.mode !== 'live') {
    console.error('The accounts of a demo site are not from GitHub, so there is nothing to confirm.');
    return 1;
  }
  const issuer = githubIssuer(config.github.apiBaseUrl);
  if (!fs.existsSync(config.databasePath)) {
    console.error(`There is no database at ${config.databasePath}, so there is nothing to confirm.`);
    return 1;
  }
  let lock: ProcessLock;
  try {
    lock = lockDatabase(config.databasePath);
  } catch (err) {
    if (!(err instanceof ProcessLockError)) throw err;
    console.error(`Nothing was changed: the website has to be stopped first, and started again afterwards. ${err.message}`);
    return 1;
  }
  if (lock.warning) console.error(lock.warning);
  try {
    return confirm(config.databasePath, issuer);
  } finally {
    lock.release();
  }
}

function confirm(databasePath: string, issuer: string): number {
  const store = openStore({ path: databasePath });
  try {
    const confirmed = store.confirmGitHubIssuer(issuer);
    if (confirmed === null) {
      console.error(`Nothing was changed: accounts of this database have signed in with ${store.bindGitHubIssuer(issuer)}, not with ${issuer}.`);
      return 1;
    }
    console.log(`The accounts stored here are of ${issuer} (${confirmed} confirmed now). Start the website again.`);
    return 0;
  } finally {
    store.close();
  }
}

process.exitCode = main();

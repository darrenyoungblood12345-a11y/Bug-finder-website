/**
 * Operator command: approve a repository name again on purpose after it was moved to another
 * repository (deleted and recreated, transferred, or renamed and the name reused).
 *
 *   node --env-file=.env src/github/forget-approval.ts owner/name
 *
 * The site remembers the repository id each APPROVED_REPOS name was first seen with, and refuses
 * the name when it later belongs to a different repository. This forgets that id, so the next
 * repository seen under the name becomes the approved one. Run it with the website's settings.
 */
import { ConfigError, loadAppConfig } from '../config.ts';
import { openStore } from '../db/index.ts';
import { approvalInstance } from './real.ts';

function main(): number {
  const name = process.argv[2]?.trim().toLowerCase() ?? '';
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(name)) {
    console.error('Usage: node --env-file=.env src/github/forget-approval.ts owner/name');
    return 2;
  }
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
  if (!config.github.approvedRepos.includes(name)) {
    console.error(`${name} is not in APPROVED_REPOS, so there is nothing to approve again.`);
    return 1;
  }
  const store = openStore({ path: config.databasePath });
  try {
    const forgot = store.forgetApprovedRepo(approvalInstance(config), name);
    console.log(forgot ? `${name}: forgotten. The next repository seen under this name is approved.` : `${name}: was not bound to a repository yet. The next repository seen under this name is approved.`);
    return 0;
  } finally {
    store.close();
  }
}

process.exitCode = main();

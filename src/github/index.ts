import type { AppConfig } from '../config.ts';
import type { Clock } from '../core/clock.ts';
import type { GitHubProvider, Store } from '../core/ports.ts';
import { createFixtureGitHubProvider } from './fixture.ts';
import { createRealGitHubProvider } from './real.ts';

export { createFixtureGitHubProvider } from './fixture.ts';
export type { FixtureGitHubProvider } from './fixture.ts';
export { createRealGitHubProvider } from './real.ts';
export { createTokenVault } from './token-vault.ts';
export type { GitHubTokenSet, TokenVault } from './token-vault.ts';

export function createGitHubProvider(deps: { config: AppConfig; store: Store; clock?: Clock; fetch?: typeof fetch }): GitHubProvider {
  return deps.config.mode === 'fixture' ? createFixtureGitHubProvider() : createRealGitHubProvider(deps);
}

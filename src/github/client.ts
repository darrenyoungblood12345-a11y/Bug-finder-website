import { z } from 'zod';
import type { AppConfig } from '../config.ts';
import { AppError, GitHubAuthRequiredError } from '../core/errors.ts';
import type { GitHubTokenSet } from './token-vault.ts';

export const USER_AGENT = 'bug-finder-website';
export const API_TIMEOUT_MS = 30_000;

export function githubUnavailable(message = 'GitHub could not be reached. Try again shortly.'): AppError {
  return new AppError('github_unavailable', message);
}

export function apiHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
  };
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(4096).optional(),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).max(4096).optional(),
  refresh_token_expires_in: z.number().int().positive().optional(),
  error: z.string().optional(),
});

function addSeconds(now: Date, seconds: number | undefined): string | null {
  return seconds === undefined ? null : new Date(now.getTime() + seconds * 1000).toISOString();
}

/**
 * Calls GitHub's token endpoint (code exchange or refresh). A refusal from GitHub becomes
 * GitHubAuthRequiredError; an outage becomes `github_unavailable`. Error messages never
 * contain the code, the secret or a token.
 */
export async function requestUserToken(
  deps: { config: AppConfig; fetch: typeof fetch; now: () => Date },
  grant: { code: string; redirectUri: string } | { refreshToken: string },
): Promise<GitHubTokenSet> {
  const { github } = deps.config;
  if (github.clientId === null || github.clientSecret === null) throw new GitHubAuthRequiredError('GitHub sign-in is not configured');
  const body: Record<string, string> =
    'code' in grant
      ? { client_id: github.clientId, client_secret: github.clientSecret, code: grant.code, redirect_uri: grant.redirectUri }
      : { client_id: github.clientId, client_secret: github.clientSecret, grant_type: 'refresh_token', refresh_token: grant.refreshToken };

  let response: Response;
  try {
    response = await deps.fetch(`${github.webBaseUrl}/login/oauth/access_token`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch {
    throw githubUnavailable();
  }
  if (response.status >= 500 || response.status === 429) throw githubUnavailable();
  if (!response.ok) throw new GitHubAuthRequiredError('GitHub did not accept the sign-in. Please sign in again.');

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw githubUnavailable('GitHub returned an unreadable response.');
  }
  const parsed = tokenResponseSchema.safeParse(json);
  if (!parsed.success || parsed.data.error !== undefined || parsed.data.access_token === undefined) {
    throw new GitHubAuthRequiredError('GitHub did not accept the sign-in. Please sign in again.');
  }
  const now = deps.now();
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token ?? null,
    accessExpiresAt: addSeconds(now, parsed.data.expires_in),
    refreshExpiresAt: parsed.data.refresh_token === undefined ? null : addSeconds(now, parsed.data.refresh_token_expires_in),
  };
}

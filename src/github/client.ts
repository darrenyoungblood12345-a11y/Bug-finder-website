import { z } from 'zod';
import { isSecureEndpoint } from '../config.ts';
import type { AppConfig } from '../config.ts';
import { AppError, GitHubAuthRequiredError } from '../core/errors.ts';
import type { GitHubTokenSet } from './token-vault.ts';

export const USER_AGENT = 'bug-finder-website';
export const API_TIMEOUT_MS = 30_000;

export function githubUnavailable(message = 'GitHub could not be reached. Try again shortly.'): AppError {
  return new AppError('github_unavailable', message);
}

/**
 * Refuses to send a secret or token to a GitHub address without TLS. The settings loader
 * already refuses one; this also covers a configuration built some other way.
 */
export function requireSecureEndpoint(address: string): void {
  if (!isSecureEndpoint(address)) throw githubUnavailable('The GitHub address is not https, so no credentials were sent. Check GITHUB_API_BASE_URL and GITHUB_WEB_BASE_URL.');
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

function refused(): GitHubAuthRequiredError {
  return new GitHubAuthRequiredError('GitHub did not accept the sign-in. Please sign in again.');
}

function addSeconds(now: Date, seconds: number | undefined): string | null {
  return seconds === undefined ? null : new Date(now.getTime() + seconds * 1000).toISOString();
}

/**
 * Calls GitHub's token endpoint (code exchange or refresh). A refusal from GitHub (HTTP 400/401,
 * or a 2xx body with an `error` field or without a token) becomes GitHubAuthRequiredError; any
 * other failure (network, 403 rate limit, 404, 429, 5xx, malformed body) becomes `github_unavailable`. Error messages never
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

  requireSecureEndpoint(github.webBaseUrl);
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
  // Only 400/401 count as a refusal. Anything else that is not 2xx (403 rate limit, 404, 429,
  // 5xx, ...) is an outage: during a refresh a refusal deletes the stored token, an outage must not.
  if (response.status === 400 || response.status === 401) throw refused();
  if (!response.ok) throw githubUnavailable();

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw githubUnavailable('GitHub returned an unreadable response.');
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw githubUnavailable('GitHub returned an unexpected response.');
  const record = json as Record<string, unknown>;
  // A 2xx body carrying an `error` field (bad_refresh_token, bad_verification_code, ...) or no token is a refusal.
  if ((record.error !== undefined && record.error !== null) || record.access_token === undefined || record.access_token === null || record.access_token === '') {
    throw refused();
  }
  const parsed = tokenResponseSchema.safeParse(json);
  if (!parsed.success || parsed.data.access_token === undefined) throw githubUnavailable('GitHub returned an unexpected response.');
  const now = deps.now();
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token ?? null,
    accessExpiresAt: addSeconds(now, parsed.data.expires_in),
    refreshExpiresAt: parsed.data.refresh_token === undefined ? null : addSeconds(now, parsed.data.refresh_token_expires_in),
  };
}

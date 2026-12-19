import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { AppConfig } from '../config.ts';
import { systemClock } from '../core/clock.ts';
import type { Clock } from '../core/clock.ts';
import type { Store } from '../core/ports.ts';

/** Decrypted GitHub user-to-server tokens. Never leaves the trusted server. */
export interface GitHubTokenSet {
  accessToken: string;
  refreshToken: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
}

export interface TokenVault {
  encrypt(plaintext: string): string;
  /** Throws when the value is malformed, was encrypted with another key, or was altered. */
  decrypt(value: string): string;
  save(userId: string, tokens: GitHubTokenSet): void;
  /** Null when nothing is stored. Throws when the stored value cannot be decrypted. */
  load(userId: string): GitHubTokenSet | null;
  remove(userId: string): void;
}

export class TokenDecryptError extends Error {
  constructor() {
    super('Stored token could not be decrypted');
    this.name = 'TokenDecryptError';
  }
}

const VERSION = 'v1';
const B64URL = /^[A-Za-z0-9_-]*$/;

function loadKey(encoded: string | null): Buffer | null {
  if (encoded === null) return null;
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32) throw new Error('The token encryption key must be 32 bytes');
  return key;
}

export function createTokenVault(deps: { config: AppConfig; store: Store; clock?: Clock }): TokenVault {
  const key = loadKey(deps.config.tokenEncryptionKey);
  const clock = deps.clock ?? systemClock;

  function requireKey(): Buffer {
    if (key === null) throw new Error('No token encryption key is configured');
    return key;
  }

  function encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', requireKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
  }

  function decrypt(value: string): string {
    const k = requireKey();
    const parts = typeof value === 'string' ? value.split('.') : [];
    if (parts.length !== 4 || parts[0] !== VERSION) throw new TokenDecryptError();
    const [, ivText, tagText, dataText] = parts as [string, string, string, string];
    if (!B64URL.test(ivText) || !B64URL.test(tagText) || !B64URL.test(dataText)) throw new TokenDecryptError();
    const iv = Buffer.from(ivText, 'base64url');
    const tag = Buffer.from(tagText, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) throw new TokenDecryptError();
    try {
      const decipher = createDecipheriv('aes-256-gcm', k, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(dataText, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      throw new TokenDecryptError();
    }
  }

  return {
    encrypt,
    decrypt,

    save(userId, tokens) {
      deps.store.putGitHubToken({
        userId,
        accessTokenEnc: encrypt(tokens.accessToken),
        refreshTokenEnc: tokens.refreshToken === null ? null : encrypt(tokens.refreshToken),
        accessExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
        updatedAt: clock.now().toISOString(),
      });
    },

    load(userId) {
      const stored = deps.store.getGitHubToken(userId);
      if (stored === null) return null;
      return {
        accessToken: decrypt(stored.accessTokenEnc),
        refreshToken: stored.refreshTokenEnc === null ? null : decrypt(stored.refreshTokenEnc),
        accessExpiresAt: stored.accessExpiresAt,
        refreshExpiresAt: stored.refreshExpiresAt,
      };
    },

    remove(userId) {
      deps.store.deleteGitHubToken(userId);
    },
  };
}

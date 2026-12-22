import { randomBytes } from 'node:crypto';

/** Prefixes for every record type. An id looks like `run_4k2j9x0q7hs8d1m3`. */
export type IdPrefix = 'usr' | 'prj' | 'run' | 'chk' | 'obs' | 'evd' | 'fnd' | 'fev' | 'msg' | 'note' | 'job' | 'chat';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

export function newId(prefix: IdPrefix): string {
  const bytes = randomBytes(16);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % 32];
  return `${prefix}_${out}`;
}

const ID_PATTERN = /^(usr|prj|run|chk|obs|evd|fnd|fev|msg|note|job|chat)_[0-9a-z]{8,40}$/;

export function isId(value: unknown, prefix?: IdPrefix): value is string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) return false;
  return prefix ? value.startsWith(`${prefix}_`) : true;
}

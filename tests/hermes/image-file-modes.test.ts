import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Both images copy files from the checkout and then run as a user that does not own them.
 * Docker keeps the modes of what it copies, so a checkout made with a strict umask (files that
 * only their owner may read) gave an image whose containers ended at once with "Permission
 * denied". Each Dockerfile therefore sets the modes itself, after its last copy and before it
 * changes the user.
 */
const root = path.resolve(import.meta.dirname, '../..');
const FIX = 'RUN chmod -R a+rX /opt/bugfinder';

describe.each(['deploy/hermes/container/Dockerfile', 'deploy/hermes/door/Dockerfile'])('%s', (file) => {
  const lines = fs
    .readFileSync(path.join(root, file), 'utf8')
    .split('\n')
    .map((line) => line.trim());

  it('makes what it copied readable for the user it runs as', () => {
    const lastCopy = lines.findLastIndex((line) => line.startsWith('COPY '));
    const fix = lines.indexOf(FIX);
    const user = lines.findIndex((line) => line.startsWith('USER '));
    expect(lastCopy).toBeGreaterThan(-1);
    expect(user).toBeGreaterThan(-1);
    expect(fix).toBeGreaterThan(lastCopy);
    expect(fix).toBeLessThan(user);
  });

  it('copies only to the folder whose modes it sets', () => {
    for (const line of lines.filter((one) => one.startsWith('COPY '))) expect(line.split(/\s+/).at(-1)).toMatch(/^\/opt\/bugfinder\//);
  });
});

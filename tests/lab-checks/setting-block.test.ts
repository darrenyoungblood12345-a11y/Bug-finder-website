import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { findSecrets } from '../../src/lab/checks/secret-rules.ts';
import { blocksAround } from '../../src/lab/checks/setting-block.ts';
import { withinMs } from './time-limit.ts';

const [ONE, TWO] = ['Winter2026!', 'Summer2027!'] as const;

/** The block of each secret in a file, from top to bottom. */
function blocks(path: string, content: string): string[] {
  const hits = findSecrets({ path, content });
  const found = blocksAround({ path, content }, hits);
  expect(found).toHaveLength(hits.length);
  return found;
}

describe('the block that a setting stands in', () => {
  it.each<[string, string, (blocks: Array<[string, string]>) => string]>([
    ['nested keys', 'config.yml', (of) => of.map(([name, value]) => `${name}:\n  user: app\n  password: ${value}\n`).join('')],
    ['keys nested deeper', 'config.yml', (of) => `databases:\n${of.map(([name, value]) => `    ${name}:\n        main:\n            password: ${value}\n`).join('')}`],
    ['entries of a list that have a name', 'config.yml', (of) => `servers:\n${of.map(([name, value]) => `- name: ${name}\n  password: ${value}\n`).join('')}`],
    ['entries of a list with the name below', 'config.yml', (of) => `servers:\n${of.map(([name, value]) => `  - password: ${value}\n    name: ${name}\n`).join('')}`],
    ['sections', 'app.ini', (of) => of.map(([name, value]) => `[${name}]\npassword = ${value}\n`).join('')],
    ['sections of TOML', 'app.toml', (of) => of.map(([name, value]) => `[database.${name}]\npassword = "${value}"\n`).join('')],
    ['JSON', 'config.json', (of) => JSON.stringify(Object.fromEntries(of.map(([name, password]) => [name, { host: 'db', password }])), null, 2)],
    ['JSON on one line', 'config.json', (of) => JSON.stringify(Object.fromEntries(of.map(([name, password]) => [name, { host: 'db', password }])))],
    ['a list in JSON', 'config.json', (of) => JSON.stringify(of.map(([name, password]) => ({ name, password })), null, 2)],
    ['objects in code', 'config.js', (of) => of.map(([name, value]) => `const ${name} = {\n\tpassword: '${value}',\n};\n`).join('')],
    ['objects in one line of code', 'config.js', (of) => `module.exports = { ${of.map(([name, value]) => `${name}: { password: '${value}' }`).join(', ')} };`],
    ['functions', 'app.py', (of) => of.map(([name, value]) => `def connect_${name}(self):\n    password = "${value}"\n\n`).join('')],
    ['resources', 'main.tf', (of) => of.map(([name, value]) => `resource "aws_db_instance" "${name}" {\n  password = "${value}"\n}\n`).join('')],
  ])('is told from another one, wherever it stands: %s', (_name, path, write) => {
    const both = blocks(path, write([['production', ONE], ['staging', TWO]]));
    expect(both).toHaveLength(2);
    for (const block of both) expect(block).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(both).size).toBe(2);
    expect(blocks(path, write([['staging', TWO]]))).toEqual([both[1]]);
    expect(blocks(path, write([['production', TWO], ['test', ONE], ['staging', ONE]]))[0]).toBe(both[0]);
    expect(blocks(path, `\n\n${write([['production', ONE]])}`)).toEqual([both[0]]);
  });

  it('is none for a setting that is in no block, or in one without a name', () => {
    expect(blocks('.env', `DB_PASSWORD=${ONE}\nMAIL_PASSWORD=${TWO}\n`)).toEqual(['', '']);
    expect(blocks('a.js', `const password = '${ONE}';`)).toEqual(['']);
    expect(blocks('a.json', `{\n  "password": "${ONE}"\n}`)).toEqual(['']);
  });

  it('does not go by comments, empty lines or the settings around it', () => {
    const plain = `production:\n  password: ${ONE}\n`;
    const [block] = blocks('a.yml', plain);
    expect(blocks('a.yml', `# staging:\nproduction:\n\n# the old one\n  user: app\n  password: ${ONE}\n`)).toEqual([block]);
    expect(blocks('a.yml', plain.replaceAll('\n', '\r\n'))).toEqual([block]);
  });

  it('is never a digest of a value', () => {
    const digest = (...names: string[]): string => createHash('sha256').update(`block of a setting\n${JSON.stringify(names)}`).digest('hex').slice(0, 16);
    expect(blocks('a.yml', `production:\n  password: ${ONE}\n`)).toEqual([digest('production')]);
    // Lines whose own value stands in front of a deeper one.
    const lines: Array<[string, string]> = [
      ['a.yml', `password: ${ONE}\n  password: ${TWO}\n`],
      ['Dockerfile', `ENV DB_PASSWORD ${ONE}\n    DB_PASSWORD=${TWO}\n`],
      ['.netrc', `password ${ONE}\n  password=${TWO}\n`],
      ['a.js', `connect('${ONE}', { password: '${TWO}' })`],
      ['a.js', `const password = '${ONE}', other = {\n  password: '${TWO}' }`],
    ];
    for (const [path, content] of lines) {
      const last = blocks(path, content).at(-1);
      for (const names of [[ONE], ['password', ONE], [`password ${ONE}`], [`DB_PASSWORD ${ONE}`], [`ENV DB_PASSWORD ${ONE}`], ['connect', ONE], [ONE, 'password']]) expect(last, content).not.toBe(digest(...names));
    }
    // A key that is used as a name.
    const random = ['q7Rt2LmX9vKc4WzB', '8nHd3FsJ6pYg5TuA'].join('');
    expect(blocks('a.yml', `${random}:\n  password: ${ONE}\n`)).toEqual([digest('*')]);
  });

  it.each(['"', "'a", '{', '(((', '- ', '  \n', 'a\n b\n', '- - - -', '\\"', '[x]\n', 'a:\n', "password='Winter2026!';"])('takes little time for a file full of %j', (piece) => {
    const content = piece.repeat(Math.ceil((256 * 1024) / piece.length)).slice(0, 256 * 1024);
    for (const path of ['a.js', 'a.ini']) {
      const hits = [...findSecrets({ path, content }, 1000), { start: content.length - 1, end: content.length }];
      const started = performance.now();
      blocksAround({ path, content }, hits);
      expect(performance.now() - started).toBeLessThan(withinMs(500));
    }
  });
});

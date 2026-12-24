import { describe, expect, it } from 'vitest';
import { redactText, redactedText } from '../../src/lab/redact.ts';

// Regression: an option such as `-p` does not say that its value is a password, so that the value
// was kept, and of a password with an `@` in it only the part before that was taken out.

describe('the shared redactor removes a password given to a command', () => {
  it.each(['output', 'source', 'prose'] as const)('in the mode for %s, and names it', (mode) => {
    const result = redactText('mysql -uroot -pletmein shop', mode);
    expect(result).toEqual({ text: 'mysql -uroot -p[redacted] shop', redactions: ['1 password in a command or a setting'], removed: ['letmein'] });
  });

  it('leaves the name of the user alone in other text when the password is the same word', () => {
    expect(redactText('mysql -uroot -proot shop', 'output')).toMatchObject({ text: 'mysql -uroot -p[redacted] shop', removed: [] });
  });

  it('hands on a password that is only a part of another word of the command', () => {
    expect(redactText('mysql -h shopdb -u app -pshop', 'output').removed).toEqual(['shop']);
  });

  it('reads the start of the command from the text before, without giving it back', () => {
    expect(redactText('  -p letmein', 'output', 'docker login \\\n  -u bob \\\n')).toEqual({ text: '  -p [redacted]', redactions: ['1 password in a command or a setting'], removed: ['letmein'] });
    expect(redactText('  registry.example.com', 'output', 'docker login -p letmein \\\n')).toEqual({ text: '  registry.example.com', redactions: [], removed: [] });
  });

  it('finds the option on the next line of the command', () => {
    expect(redactText('docker login \\\n  -u bob \\\n  -p letmein', 'output').text).toBe('docker login \\\n  -u bob \\\n  -p [redacted]');
  });
});

describe('the shared redactor tells the password of a command from a sentence about the command', () => {
  it.each([
    'Using docker login with -p exposes the password in the process list.',
    'sshpass -p puts the password on the command line.',
    'The option redis-cli -a passes the password in clear text.',
    'The directive requirepass is commented out, so Redis accepts any client.',
    'Redis runs without requirepass so anyone on the network can read the cache.',
    'Set requirepass and bind to localhost, masterauth is missing too.',
    'zip -P uses weak ZipCrypto encryption.',
    'Use mongodump -p with a prompt instead.',
    'keytool -storepass shows the password in the process list',
  ])('%s', (sentence) => {
    for (const mode of ['output', 'source', 'prose'] as const) expect(redactText(sentence, mode)).toMatchObject({ text: sentence, redactions: [] });
  });

  it.each([
    'docker login -p reveals passwords to other users',
    'Run docker login -u ci -p letmein registry.example.com once',
  ])('keeps a plain word after an option in the text of the model: %s', (sentence) => {
    expect(redactText(sentence, 'prose')).toMatchObject({ text: sentence, redactions: [] });
  });

  it.each([
    ['Connect with redis-cli -a swordfish to see the keys.', 'Connect with redis-cli -a [redacted] to see the keys.'],
    ['Run docker login -u ci -p swordfish registry.example.com once.', 'Run docker login -u ci -p [redacted] registry.example.com once.'],
    ['unzip -P letmein a.zip', 'unzip -P [redacted] a.zip'],
    ['requirepass foobared', 'requirepass [redacted]'],
    ['# requirepass foobared', '# requirepass [redacted]'],
    ['masterauth swordfish  # as on the primary', 'masterauth [redacted]  # as on the primary'],
    ['RUN echo "requirepass swordfish" >> /etc/redis.conf', 'RUN echo "requirepass [redacted]" >> /etc/redis.conf'],
    ['redis-cli config set requirepass swordfish', 'redis-cli config set requirepass [redacted]'],
    ['redis-server --requirepass swordfish --port 6379', 'redis-server --requirepass [redacted] --port 6379'],
  ])('%s', (line, expected) => {
    expect(redactedText(line, 'output')).toBe(expected);
  });

  it('keeps the ports of a container in a network with the name of a command', () => {
    const line = 'docker run -d --network mongo -p 27017-27019:27017-27019/tcp mongo:4';
    expect(redactText(line, 'output')).toMatchObject({ text: line, redactions: [] });
  });
});

describe('the shared redactor removes the whole password of an address', () => {
  it.each([
    ['postgres://admin:P@ss@w0rd@db:5432/app', 'postgres://[redacted]@db:5432/app'],
    ['postgres://admin:let/me/in@db:5432/app', 'postgres://[redacted]@db:5432/app'],
    ['redis://:let/mein@cache:6379', 'redis://[redacted]@cache:6379'],
  ])('%s', (address, expected) => {
    for (const mode of ['output', 'source', 'prose'] as const) expect(redactedText(`url ${address} used`, mode)).toBe(`url ${expected} used`);
  });

  it.each(['http://localhost:3000/@fs/a.js', 'http://localhost:port/users/@me', 'http://${host}:${port}/users/@me', 'https://cdn.example.com/npm/pkg@1.2.3/a.js'])(
    'an address without one stays: %s',
    (address) => {
      expect(redactText(address, 'output')).toMatchObject({ text: address, redactions: [] });
    },
  );
});

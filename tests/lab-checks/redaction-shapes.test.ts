import { describe, expect, it } from 'vitest';
import { redactText, redactedText } from '../../src/lab/redact.ts';

// Regression: common secret shapes went through the redactor unchanged (`pass=`, `pw=`,
// `DB_PASS=`, `--password value`, a phrase after `secret:`, a hex literal), while text a reader
// needs was destroyed: a git commit id, and a file path whose name mixes case and digits.

describe('secret shapes the redactor removes', () => {
  it.each([
    ['pass=letmein123', 'pass=[redacted]'],
    ['pw=abc12345', 'pw=[redacted]'],
    ['passwd=abc12345', 'passwd=[redacted]'],
    ['{"pass": "letmein123"}', '{"pass": "[redacted]"}'],
    ['export DB_PASS="s3cr3t-value"', 'export DB_PASS="[redacted]"'],
    ['mysql -u root --password rootpw2 app', 'mysql -u root --password [redacted] app'],
    ['pg_dump --pass "rootpw2" app', 'pg_dump --pass "[redacted]" app'],
    ['secret: s3cr3t pass with spaces', 'secret: [redacted]'],
    ['connecting with password hunter2-Correct-Horse', 'connecting with password [redacted]'],
    ['password 2024-Su#mmer was refused', 'password [redacted] was refused'],
    ['the password is p@ssword!, port 5432', 'the password is [redacted], port 5432'],
    ['Access denied for user svc using password "letmein now"', 'Access denied for user svc using password "[redacted]"'],
    ["bad api key 'letmein'; token password abc123x", "bad api key '[redacted]'; token password [redacted]"],
    ["argv: [ 'node', 'server.js', '--password', 'rootpw' ]", "argv: [ 'node', 'server.js', '--password', '[redacted]' ]"],
    ["[ '--token',\n  'letmein', '-pin', '4711' ]", "[ '--token',\n  '[redacted]', '-pin', '[redacted]' ]"],
    ["{ clientKey: 'letmein', encryptionKey: 'letmein' }", "{ clientKey: '[redacted]', encryptionKey: '[redacted]' }"],
    ["{ pin: '4711', passcode: 'letmein' }", "{ pin: '[redacted]', passcode: '[redacted]' }"],
    ['SIGNING_KEY=letmein', 'SIGNING_KEY=[redacted]'],
    ["pin '4711' and password secret-pass-2024", "pin '[redacted]' and password [redacted]"],
  ])('output: %s', (input, expected) => {
    expect(redactedText(input, 'output')).toBe(expected);
  });

  it.each([
    ["const pass = 'letmein';", "const pass = '[redacted]';"],
    ['const DB_PASS = "s3cr3t-value";', 'const DB_PASS = "[redacted]";'],
    ["spawn('mysql', ['--password', 'rootpw2']);", "spawn('mysql', ['--password', 'rootpw2']);"],
    ['const id = "0123456789abcdef01234567";', 'const id = "[redacted]";'],
  ])('source: %s', (input, expected) => {
    expect(redactedText(input, 'source')).toBe(expected);
  });

  it('a variable passed to a flag names the secret, it is not the secret', () => {
    expect(redactedText('mysql --password "$DB_PASS"', 'output')).toBe('mysql --password "$DB_PASS"');
  });
});

describe('ordinary words are kept', () => {
  it.each([
    'All 12 tests passed in 3.1 s',
    'Requests bypass the cache for /admin',
    'Open the password reset page to choose a new one.',
    'The password reset page sends a link by mail.',
    'compass heading 270, passport check done',
    "SyntaxError: Unexpected token '}'",
    `SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
    'SyntaxError: Unexpected token i1 in JSON at position 4711',
    'The password is hashed with scrypt, the token with sha256-hmac.',
    'token SessionGuard2.ts:41:17 and secret ./config2/keys were read',
    'A password 12-character minimum, a token 3600sec lifetime, a secret v1.22.333 file',
    'password %(password1)s, token ${TOKEN_2}, secret (HS256-based), token id=12',
    "args: [ '--password', '--verbose' ]",
    // Regression: advice and names in a review were hidden as if they were the value.
    'Pin actions/checkout@v2 to a commit, pin node:22.1-slim and pin "lodash@4.17.21" as well.',
    'The secret process.env.SECRET2 is not set, the API key X-Api-Key2 is not checked, the token refresh_token2 never expires.',
    'The secret is 32bytes long.',
    'pinned opinions: spinning, pinpoint 12345, mapping 3 pins',
  ])('%s', (text) => {
    expect(redactText(text, 'output')).toMatchObject({ text, redactions: [] });
  });
});

describe('text a reader needs survives', () => {
  it('keeps a Node stack trace with its paths, and still removes a token in it', () => {
    const trace = [
      'TypeError: Cannot read properties of undefined (reading \'user\')',
      '    at requireSession (/app/src/server/middleware/SessionGuardV2.ts:41:17)',
      '    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)',
      '    at renderProfile (/app/src/components/UserProfileSettingsPanel2.tsx:12:9)',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
      'request id aZ3kP9qL2mN8xR4tV7wY1bC5dF6gH0j',
    ].join('\n');
    const result = redactText(trace, 'output');
    expect(result.text).toBe(trace.replace('aZ3kP9qL2mN8xR4tV7wY1bC5dF6gH0j', '[redacted]'));
    expect(result.redactions).toEqual(['1 long token-like string']);
  });

  it('keeps file paths and a commit id in model prose', () => {
    const prose =
      'In src/components/UserProfileSettingsPanel2.tsx line 12 the session cookie is set without HttpOnly. ' +
      'It was introduced by commit 3f9a1c2b4d5e6f708192a3b4c5d6e7f8091a2b3c, which also changed src/server/AuthMiddlewareV3.ts.';
    expect(redactText(prose, 'output')).toMatchObject({ text: prose, redactions: [] });
  });

  it('still removes long random tokens, including hex ones of other lengths', () => {
    expect(redactedText('key 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 loaded', 'output')).toBe('key [redacted] loaded');
    expect(redactedText('id Xk29PqLm38ZtRw47NvBc56Hy loaded', 'output')).toBe('id [redacted] loaded');
  });
});

import { describe, expect, it } from 'vitest';
import { hideOutputValues, startupDiagnostics } from '../../src/lab/checks/output-lines.ts';
import { sessionCookieResult } from '../../src/lab/checks/session-cookie.ts';
import { expectValidResult } from './helpers.ts';
import { withinMs } from './time-limit.ts';

// Regression: the last output of an app that did not start was stored with only the values removed
// that a pattern knows, so an app that printed its settings before it failed had them copied.

function reason(output: string): string {
  const result = sessionCookieResult({ probe: { reachable: false, signIn: null, error: null }, startupTimeoutMs: 1000, durationMs: 1, exitCode: 1, logTail: output });
  expectValidResult(result);
  return result.reason!;
}

describe('regression: the output of an app that did not start', () => {
  it('keeps what went wrong and none of the settings printed before it', () => {
    const text = reason(
      [
        'Loaded settings:',
        '  signer: swordfish',
        "  tenant: 'Ada and Sons'",
        '{ plan: "gold", customer: 4711 }',
        '/app/config.js:3',
        "  throw new Error('no route for swordfish');",
        '  ^',
        '',
        "Error: Cannot find module './lib/note-store'",
        'Require stack:',
        '- /app/server.js',
        '    at Module._resolveFilename (node:internal/modules/cjs/loader:1212:15)',
        '    at Object.<anonymous> (/app/server.js:3:15)',
        '    at Module._compile (node:internal/modules/cjs/loader:1554:14)',
      ].join('\n'),
    );
    expect(text).toBe(
      "The app did not start within 1 seconds (it exited with code 1). Errors in its last output (values that may be private removed): Error: Cannot find module './lib/note-store' | " +
        'at Module._resolveFilename (node:internal/modules/cjs/loader:1212:15) | at Object.<anonymous> (/app/server.js:3:15) (10 other lines not shown)',
    );
  });

  it('hides the values in a line that says what went wrong', () => {
    expect(reason("Error: invalid signer 'swordfish' for tenant hunter2-zq (customer 471199)\n")).toContain(
      "Error: invalid signer '[redacted]' for tenant [redacted] (customer [redacted])",
    );
  });

  it('says that nothing in it reads as an error, without showing it', () => {
    expect(reason('signer swordfish\nready\n')).toBe(
      'The app did not start within 1 seconds (it exited with code 1). It printed 2 lines, not shown because nothing in them reads as an error.',
    );
    expect(startupDiagnostics('\n\n')).toBe('');
  });

  it('reads a line printed in colour', () => {
    expect(reason('\u001b[31mError: listen EADDRINUSE: address already in use :::3000\u001b[39m\n')).toContain('Error: listen EADDRINUSE: address already in use :::3000');
  });
});

describe('a stored line of output', () => {
  it.each([
    'Error: connect ECONNREFUSED 127.0.0.1:5432',
    "Error: ENOENT: no such file or directory, open '/app/config/settings.json'",
    "TypeError: Cannot read properties of undefined (reading 'headers')",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'express' imported from /app/server.mjs",
    'Error: Port 3000 is already in use',
    "Can't start: DATABASE_URL is not set",
    '2026-12-22T23:44:01.123Z error: this app needs Node.js 22.6.0',
    'POST /notes body=hi [marker] password=[password] key [redacted private key]',
    '{"level":"error","body":"[marker]"}',
  ])('stays as it is: %s', (line) => {
    expect(hideOutputValues(line)).toBe(line);
  });

  it.each([
    ['{"msg":"saved for Ada","body":"hi there [marker] and swordfish","pin":471199}', '{"msg":"[redacted]","body":"[redacted][marker][redacted]","pin":[redacted]}'],
    ['note=[marker] signer=hunter2 id=77a1b2', 'note=[marker] signer=[redacted] id=[redacted]'],
    ["it's saved: 'swordfish", "it's saved: '[redacted]"],
    ['GET /files/a1b2c3d4e5f6a7b8c9d0e1f2.txt', 'GET [redacted]'],
    ['`one` "seven [marker]" \'three', "`one` \"[redacted][marker]\" '[redacted]"],
  ])('%s', (line, expected) => {
    expect(hideOutputValues(line)).toBe(expected);
  });

  it.each(['"', "'", 'a=', '1 ', '[marker]', '"a":', "don't "])('takes time in proportion to its length: %s', (piece) => {
    const started = performance.now();
    hideOutputValues(piece.repeat(50_000));
    startupDiagnostics(`error ${piece.repeat(50_000)}\n`.repeat(3));
    expect(performance.now() - started).toBeLessThan(withinMs(1500));
  });

  // Regression: a file with such a line in a template kept the worker from doing anything else for minutes.
  it.each([
    ['letters and then a digit', `${'a'.repeat(200_000)}.1`],
    ['digits only', '1'.repeat(200_000)],
    ['dashes and digits', '1-'.repeat(100_000)],
    ['quotes, with a backslash at the end', '"\\'.repeat(100_000)],
  ])('takes time in proportion to its length: %s', (_, line) => {
    const started = performance.now();
    hideOutputValues(line);
    expect(performance.now() - started).toBeLessThan(withinMs(1500));
  });

  it('hides a quoted text that ends in a backslash', () => {
    expect(hideOutputValues("signer 'swordfish\\")).toBe("signer '[redacted]");
  });
});

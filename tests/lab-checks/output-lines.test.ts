import { describe, expect, it } from 'vitest';
import { hideOutputValues, outputLine, startupDiagnostics } from '../../src/lab/checks/output-lines.ts';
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

// Regression: a value that is one ordinary word, with no quotes around it and no digit in it, looks
// like any other word of the line and was stored with it.
describe('regression: a line an app printed keeps only what is known to be no value', () => {
  it.each([
    ['Error: invalid signer swordfish for tenant acmecorp', 'Error: invalid signer [redacted] for tenant [redacted]'],
    ["Error: invalid setting 'acmecorp'", "Error: invalid setting '[redacted]'"],
    ['Error: unknown customer Ada Lovelace', 'Error: unknown customer [redacted]'],
    ['Error: getaddrinfo ENOTFOUND db.acme.example', 'Error: getaddrinfo ENOTFOUND [redacted]'],
    ['error: permission denied for user ada', 'error: permission denied for user [redacted]'],
    ['error signer=swordfish', 'error signer=[redacted]'],
    ['error {"signer":"swordfish"}', 'error {"signer":"[redacted]"}'],
    ['Error: SWORDFISH is not allowed', 'Error: [redacted] is not allowed'],
    ['Error: no such file or directory, open /home/ada/acmecorp/notes', 'Error: no such file or directory, open [redacted]'],
    ['Error: swordfish_acmecorp is missing', 'Error: [redacted] is missing'],
    ['ValidationError: swordfish must be a string', 'ValidationError: [redacted] must be a string'],
    ['Error: port 3000 refused customer 4711', 'Error: port 3000 refused customer [redacted]'],
  ])('%s', (line, expected) => {
    expect(outputLine(line)).toBe(expected);
    expect(startupDiagnostics(`${line}\n`)).toContain(expected);
  });

  it.each([
    'Error: listen EADDRINUSE: address already in use :::3000',
    'Error: connect ECONNREFUSED 127.0.0.1:5432',
    "Error: ENOENT: no such file or directory, open '/app/config/settings.json'",
    "TypeError: Cannot read properties of undefined (reading 'headers')",
    'ReferenceError: noteStore is not defined',
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'express' imported from /app/server.mjs",
    "Can't start: DATABASE_URL is not set",
    '2026-12-22T23:44:01.123Z error: this app needs Node.js 22.6.0',
    'at Object.<anonymous> (/app/server.js:3:15)',
    'at async loadNotes (file:///app/src/notes.js:12:9)',
    'POST /notes body=[marker] password=[password] key [redacted private key]',
  ])('says what went wrong and where: %s', (line) => {
    expect(outputLine(line)).toBe(line);
  });

  it('keeps the words the lab knows itself', () => {
    expect(outputLine('saved greeting swordfish', new Set(['greeting']))).toBe('saved greeting [redacted]');
  });

  it.each(['"', "'", 'a=', '1 ', '[marker]', '[redacted] ', '"a":', "don't ", 'a.', 'a/', 'a:', 'aA', 'A_', "Cannot find module '", 'at a (', '-', '1-'])(
    'takes time in proportion to its length: %s',
    (piece) => {
      const line = piece.repeat(50_000);
      const started = performance.now();
      outputLine(line);
      outputLine(`TypeError: ${line}`);
      expect(performance.now() - started).toBeLessThan(withinMs(1500));
    },
  );
});

describe('a line of source in a longer text', () => {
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

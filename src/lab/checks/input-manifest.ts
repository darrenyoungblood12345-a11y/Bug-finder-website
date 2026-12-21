import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { clipText, plainText } from './common.ts';

/**
 * bugfinder.json at the repository root tells the lab where the app signs in and which form
 * routes take user input. The lab submits to those routes only and never guesses others.
 *
 * {
 *   "version": 1,
 *   "signIn": { "path": "/login", "usernameField": "username", "passwordField": "password" },
 *   "inputs": [{ "path": "/notes", "label": "New note", "fields": ["title", "body"] }]
 * }
 */
export const INPUT_MANIFEST_FILE = 'bugfinder.json';

const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_DECLARED_INPUTS = 5;
export const MAX_FIELDS_PER_INPUT = 5;
export const MAX_DECLARED_FIELDS = 8;

export const MAX_ROUTE_PATH = 64;
/** One path segment. No nested or optional repetition, so it runs in linear time. */
const ROUTE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/**
 * A same-origin path: no scheme, host, query, dot segments or empty segments; a trailing "/" is
 * allowed. The length is checked first and each segment is tested on its own: a single pattern
 * for the whole path with a repeated, optional "/" took time doubling with every character, and a
 * repository's bugfinder.json could have frozen the lab worker with one path.
 */
export function isRoutePath(value: string): boolean {
  if (value.length > MAX_ROUTE_PATH || !value.startsWith('/')) return false;
  if (value === '/') return true;
  const segments = value.slice(1).split('/');
  if (segments.at(-1) === '') segments.pop();
  return segments.every((segment) => ROUTE_SEGMENT.test(segment));
}

const routePath = z
  .string()
  .max(MAX_ROUTE_PATH)
  .refine(isRoutePath, 'must be a path such as "/notes", without a host, query, "." or ".." segments');
/** Names that, as a key of an ordinary object, would set or shadow its prototype instead of naming a field. */
export const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const fieldName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/, 'must be a form field name such as "body" (letters, digits, "_", "." or "-")')
  .refine((name) => !RESERVED_FIELD_NAMES.has(name), 'is a reserved name ("__proto__", "constructor" and "prototype" cannot be used); rename the field');

const manifestSchema = z
  .strictObject({
    version: z.literal(1),
    signIn: z
      .strictObject({ path: routePath, usernameField: fieldName, passwordField: fieldName })
      .refine((s) => s.usernameField !== s.passwordField, 'usernameField and passwordField must differ')
      .nullable(),
    inputs: z
      .array(
        z.strictObject({
          path: routePath,
          label: z.string().trim().min(1).max(80).optional(),
          fields: z
            .array(fieldName)
            .min(1)
            .max(MAX_FIELDS_PER_INPUT)
            .refine((fields) => new Set(fields).size === fields.length, 'lists a field more than once'),
        }),
      )
      .min(1)
      .max(MAX_DECLARED_INPUTS),
  })
  .refine((m) => m.inputs.reduce((sum, input) => sum + input.fields.length, 0) <= MAX_DECLARED_FIELDS, {
    message: `declares more than ${MAX_DECLARED_FIELDS} fields in total`,
    path: ['inputs'],
  })
  .refine(
    (m) => {
      const pairs = m.inputs.flatMap((input) => input.fields.map((field) => `${input.path} ${field}`));
      return new Set(pairs).size === pairs.length;
    },
    { message: 'declares the same field of the same path twice', path: ['inputs'] },
  );

export interface DeclaredSignIn {
  path: string;
  usernameField: string;
  passwordField: string;
}

export interface DeclaredInput {
  path: string;
  /** The declared label, or the path when there is none. Plain text. */
  label: string;
  fields: string[];
}

export interface InputManifest {
  signIn: DeclaredSignIn | null;
  inputs: DeclaredInput[];
}

export type ManifestReading = { ok: true; manifest: InputManifest } | { ok: false; reason: string };

const EXAMPLE =
  '{"version":1,"signIn":{"path":"/login","usernameField":"username","passwordField":"password"},"inputs":[{"path":"/notes","label":"New note","fields":["title","body"]}]}';

function problem(detail: string): ManifestReading {
  return {
    ok: false,
    reason: clipText(
      `${detail} This check only submits the routes the repository declares in ${INPUT_MANIFEST_FILE} at its root, for example ${EXAMPLE} (use "signIn": null when the app has no sign-in).`,
      1000,
    ),
  };
}

function describeIssue(issue: { path: PropertyKey[]; message: string }): string {
  const where = issue.path.length > 0 ? issue.path.map(String).join('.') : 'the file';
  return plainText(`${where}: ${issue.message}`);
}

/** Reads and validates bugfinder.json in `dir` without following links. */
export async function readInputManifest(dir: string): Promise<ManifestReading> {
  const file = path.join(dir, INPUT_MANIFEST_FILE);
  const stat = await lstat(file).catch(() => null);
  if (!stat) return problem(`There is no ${INPUT_MANIFEST_FILE} at the repository root.`);
  if (!stat.isFile()) return problem(`${INPUT_MANIFEST_FILE} at the repository root is not a regular file.`);
  if (stat.size > MAX_MANIFEST_BYTES) return problem(`${INPUT_MANIFEST_FILE} is larger than ${MAX_MANIFEST_BYTES / 1024} KB.`);

  let value: unknown;
  try {
    const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      value = JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
  } catch {
    return problem(`${INPUT_MANIFEST_FILE} could not be read as JSON.`);
  }

  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 3).map(describeIssue).join('; ');
    return problem(`${INPUT_MANIFEST_FILE} is not valid (${clipText(issues, 400)}).`);
  }
  const { signIn, inputs } = parsed.data;
  return {
    ok: true,
    manifest: {
      signIn: signIn ? { ...signIn } : null,
      inputs: inputs.map((input) => ({ path: input.path, label: plainText(input.label ?? input.path), fields: [...input.fields] })),
    },
  };
}

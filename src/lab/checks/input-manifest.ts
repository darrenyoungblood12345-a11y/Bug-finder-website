import { z } from 'zod';
import type { InputAccepted } from '../../../lab-probe/probe.mjs';
import { clipText, plainText } from './common.ts';
import { rootFilesIn } from './root-files.ts';
import type { RootFiles } from './root-files.ts';

/**
 * bugfinder.json at the repository root tells the lab where the app signs in and which form
 * routes take user input. The lab submits to those routes only and never guesses others.
 *
 * {
 *   "version": 1,
 *   "signIn": { "path": "/login", "usernameField": "username", "passwordField": "password" },
 *   "inputs": [{
 *     "path": "/notes", "label": "New note", "fields": ["title", "body"],
 *     "fixed": { "email": "lab@example.com" },
 *     "accepted": { "status": 303, "location": "/notes" }
 *   }]
 * }
 *
 * "fixed" fields are sent along as they are and not tested. "accepted" is what the app answers when
 * it really took an entry: an app can answer an entry it refused with a success or a redirect too,
 * and one that was refused says nothing about what the app logs.
 */
export const INPUT_MANIFEST_FILE = 'bugfinder.json';

const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_DECLARED_INPUTS = 5;
export const MAX_FIELDS_PER_INPUT = 5;
export const MAX_DECLARED_FIELDS = 8;
export const MAX_FIXED_FIELDS = 10;
const MAX_FIXED_VALUE = 200;
/** Of the "location" and the "text" of an accepted answer. The probe has the same limits. */
const MAX_ACCEPTED_LOCATION = 200;
const MAX_ACCEPTED_TEXT = 200;
/** What earlier versions of the lab wrote in a line to copy, for a part of an address that they did not show. Stored results still have it. */
const HIDDEN = '[hidden]';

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

const fixedValue = z.string('must be a text in quotes').max(MAX_FIXED_VALUE, `must not be longer than ${MAX_FIXED_VALUE} characters`);

/**
 * Read as a list: a reserved name such as "__proto__" would be dropped from a record instead of refused.
 * A problem is reported under the name of its field, as it is in the file.
 */
const fixedFields = z
  .custom<object>((value) => typeof value === 'object' && value !== null && !Array.isArray(value), 'must be an object such as {"email":"lab@example.com"}')
  .transform((fixed, context) => {
    const entries = Object.entries(fixed) as Array<[string, unknown]>;
    if (entries.length > MAX_FIXED_FIELDS) context.addIssue({ code: 'custom', message: `must not have more than ${MAX_FIXED_FIELDS} fields` });
    return entries.map(([name, value]) => {
      const problem = fieldName.safeParse(name).error ?? fixedValue.safeParse(value).error;
      if (problem) context.addIssue({ code: 'custom', path: [clipText(name, 60)], message: problem.issues[0]!.message });
      return { name, value: typeof value === 'string' ? value : '' };
    });
  });

/** Whether it is written the way the probe reads a redirect target; anything else would never match. */
function isRedirectTarget(value: string): boolean {
  if (value.length > MAX_ACCEPTED_LOCATION || !value.startsWith('/')) return false;
  const app = 'http://app.invalid';
  const url = URL.parse(value, app);
  return url !== null && url.origin === app && url.pathname + url.search === value;
}

const acceptedAnswer = z
  .strictObject({
    status: z.number().int().min(200, 'must be from 200 to 399').max(399, 'must be from 200 to 399'),
    location: z
      .string()
      .max(MAX_ACCEPTED_LOCATION)
      .refine(isRedirectTarget, 'must be a path with its query, such as "/notes?saved=1", percent-encoded and without a host, "#", "." or ".." segments; "*" stands for an id')
      .refine((location) => !location.includes(HIDDEN), `still has "${HIDDEN}" in it, which stands for a part that a result of the lab does not show: write that part as the app sends it, or "*" for an id`)
      .optional(),
    // Every page has spaces and dots, and "..." is what the lab writes where the text belongs.
    text: z
      .string()
      .max(MAX_ACCEPTED_TEXT)
      .refine((text) => /[\p{L}\p{N}]/u.test(text), 'must be a text that only the page after a taken entry shows, with a letter or a digit in it')
      .optional(),
  })
  .refine((a) => a.status < 300 || a.location !== undefined, { path: ['location'], message: 'is missing: a redirect needs the path it leads to when an entry was taken, such as "/notes"' })
  .refine((a) => a.status >= 300 || a.location === undefined, { path: ['location'], message: 'is only for a redirect (status 300 to 399)' })
  .refine((a) => a.status !== 200 || a.text !== undefined, { path: ['text'], message: 'is missing: an app can answer 200 with the form shown again, so status 200 needs a text that only the page after a taken entry shows' })
  .refine((a) => a.status < 300 || a.text === undefined, { path: ['text'], message: 'is not for a redirect: "location" says where it leads' });

const manifestSchema = z
  .strictObject({
    version: z.literal(1),
    signIn: z
      .strictObject({ path: routePath, usernameField: fieldName, passwordField: fieldName })
      .refine((s) => s.usernameField !== s.passwordField, 'usernameField and passwordField must differ')
      .nullable(),
    inputs: z
      .array(
        z
          .strictObject({
            path: routePath,
            label: z.string().trim().min(1).max(80).optional(),
            fields: z
              .array(fieldName)
              .min(1)
              .max(MAX_FIELDS_PER_INPUT)
              .refine((fields) => new Set(fields).size === fields.length, 'lists a field more than once'),
            fixed: fixedFields.optional(),
            accepted: acceptedAnswer.optional(),
          })
          .refine((input) => !input.fixed?.some(({ name }) => input.fields.includes(name)), {
            path: ['fixed'],
            message: 'has a field that "fields" lists too: a field is either tested or sent with a fixed value',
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
  /** Fields sent along with these values, not tested. */
  fixed?: Record<string, string>;
  /** What the app answers when it took an entry. Without it no answer shows that. */
  accepted?: InputAccepted;
}

export interface InputManifest {
  signIn: DeclaredSignIn | null;
  inputs: DeclaredInput[];
}

/** `detail` is what is wrong; `reason` says what the file is for as well. */
export type ManifestReading = { ok: true; manifest: InputManifest } | { ok: false; reason: string; detail: string };

const EXAMPLE =
  '{"version":1,"signIn":{"path":"/login","usernameField":"username","passwordField":"password"},"inputs":[{"path":"/notes","label":"New note","fields":["title","body"],"accepted":{"status":303,"location":"/notes"}}]}';

function problem(detail: string): ManifestReading {
  return {
    ok: false,
    detail,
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

/** Reads and validates bugfinder.json in a directory, without following links, or among these root files. */
export async function readInputManifest(source: string | RootFiles): Promise<ManifestReading> {
  const files = typeof source === 'string' ? rootFilesIn(source) : source;
  const stat = await files.stat(INPUT_MANIFEST_FILE);
  if (!stat) return problem(`There is no ${INPUT_MANIFEST_FILE} at the repository root.`);
  if (!stat.regular) return problem(`${INPUT_MANIFEST_FILE} at the repository root is not a regular file.`);
  if (stat.size > MAX_MANIFEST_BYTES) return problem(`${INPUT_MANIFEST_FILE} is larger than ${MAX_MANIFEST_BYTES / 1024} KB.`);

  let value: unknown;
  try {
    value = JSON.parse(await files.read(INPUT_MANIFEST_FILE));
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
      inputs: inputs.map(({ path: route, label, fields, fixed, accepted }) => ({
        path: route,
        label: plainText(label ?? route),
        fields: [...fields],
        ...(fixed ? { fixed: Object.fromEntries(fixed.map(({ name, value }) => [name, value])) } : {}),
        ...(accepted ? { accepted } : {}),
      })),
    },
  };
}

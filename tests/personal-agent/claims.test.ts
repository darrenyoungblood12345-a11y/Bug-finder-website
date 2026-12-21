import { describe, expect, it } from 'vitest';
import type { Project } from '../../src/core/types.ts';
import { PERSONAL_CONTRADICTED_TEXT } from '../../src/personal-agent/index.ts';
import { SHA_1, SHA_2, addRun, failResult, openFinding, passResult } from '../assistant/helpers.ts';
import type { World } from '../assistant/helpers.ts';
import { answering, liveWorld } from './helpers.ts';

type Outcome = 'checked' | 'noted' | 'contradicted';

/** How the service stores a reply: as checked, with the "not checked" note, or not at all. */
async function stored(w: World, reply: string): Promise<Outcome> {
  const [answer] = await answering(w, () => reply).personal.ask(w.alice, 'How are things?');
  if (answer!.source === 'records') {
    expect(answer!.content.startsWith(PERSONAL_CONTRADICTED_TEXT)).toBe(true);
    return 'contradicted';
  }
  expect(answer!.source).toBe('agent');
  return answer!.content.includes('Not checked against the records') ? 'noted' : 'checked';
}

function addProject(w: World, repoFullName: string): Project {
  return w.store.createProject({ userId: w.alice.id, mode: 'live', repoId: 100 + w.store.listProjects(w.alice.id, 'live').length, repoFullName, installationId: null, defaultBranch: 'main' });
}

/** demo/shop's only run failed and its finding is open. demo/blog's failed once, then passed, which fixed its finding. */
function twoProjects() {
  const w = liveWorld();
  const shop = addRun(w.store, w.project, { results: [failResult()] });
  const shopFinding = openFinding(w.store, w.project, shop);
  const blogOld = addRun(w.store, w.otherProject, { sha: SHA_1, results: [failResult()] });
  const blogFinding = openFinding(w.store, w.otherProject, blogOld);
  const blog = addRun(w.store, w.otherProject, { sha: SHA_2, results: [passResult()] });
  w.store.updateFinding(blogFinding.id, { status: 'verified_fixed', resolvedRunId: blog.id });
  const ids: Record<string, string> = { S: shop.id, SF: shopFinding.id, B: blog.id, BO: blogOld.id, BF: blogFinding.id };
  return { w, fill: (text: string) => text.replace(/\{(\w+)\}/g, (_, key: string) => `[${ids[key]!}]`) };
}

describe('a claim about a named repository', () => {
  it.each<[string, Outcome]>([
    // Another project's record, cited in the statement.
    ['In demo/shop, every check passed in {B}.', 'contradicted'],
    ['Every check passed in {B} for demo/shop.', 'contradicted'],
    ['The cookie check of shop passed in {B}.', 'contradicted'],
    ['`demo/shop` passed the cookie check ({B}).', 'contradicted'],
    ['In demo/shop, the cookie problem was fixed in {B}.', 'contradicted'],
    ['In demo/shop, the finding is resolved, see {BF}.', 'contradicted'],
    ['demo/shop failed the cookie check in {BO}.', 'noted'],
    ['demo/blog failed the cookie check in {S}.', 'noted'],
    ['In demo/shop, the cookie finding is still open, as {S} and {BO} show.', 'noted'],
    ['demo/shop failed in {S} and {BO}.', 'noted'],
    // Carried over from an earlier statement.
    ['demo/blog passed every check in {B}. demo/shop passed every check.', 'contradicted'],
    ['demo/blog passed in {B}, and demo/shop passed too.', 'contradicted'],
    ['demo/blog passed in {B} and so did demo/shop.', 'contradicted'],
    ['demo/blog failed in {BO}. demo/shop failed too.', 'noted'],
    ['demo/blog passed in {B}. The same goes for demo/shop.', 'contradicted'],
    ['demo/blog: the finding {BF} is fixed. demo/shop: it is fixed.', 'contradicted'],
    ['demo/shop failed in {S}, and the input was fine. demo/blog failed.', 'noted'],
    // The name holds for the rest of the sentence, and for what stands under it as a heading.
    ['In demo/shop, the cookie check failed in {S}, and every check passed in {B}.', 'noted'],
    ['demo/shop:\n- every check passed in {B}', 'noted'],
    ['### demo/shop\n\nEvery check passed in {B}.', 'noted'],
    // Nothing cited, and the project's own records say otherwise.
    ['demo/shop passed every check.', 'contradicted'],
    ["demo/shop's finding was fixed.", 'contradicted'],
    ['demo/shop failed the cookie check.', 'noted'],
    ['demo/blog failed the cookie check.', 'noted'],
    ['demo/shop should pass once the cookie is changed.', 'noted'],
    ['demo/shop and demo/blog both passed in {B}.', 'contradicted'],
  ])('%s is %s', async (text, expected) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe(expected);
  });

  it.each([
    'In demo/shop, the cookie check failed in {S}. In demo/blog, it passed in {B}.',
    'demo/shop failed in {S}, while demo/blog passed in {B}.',
    'demo/shop failed and demo/blog passed ({S}, {B}).',
    'demo/blog passed in {B}, unlike demo/shop in {S}.',
    "Compared with demo/shop's {S}, demo/blog passed in {B}.",
    'In demo/blog, {BF} was fixed in {B}. In demo/shop, {SF} is still open.',
    'demo/blog: the finding {BF} is fixed. In demo/shop, the cookie check failed in {S}.',
    'demo/shop and demo/blog both failed the cookie check, in {S} and {BO}.',
    '**demo/shop**\n- the cookie check failed in {S}\n\n**demo/blog**\n- the cookie check passed in {B}',
    'demo/blog ran {B}. It passed.',
    'Every check passed in {B}.',
  ])('%s is stored as checked', async (text) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe('checked');
  });

  it('is not held against a cited run that was not sent with the question', async () => {
    const w = liveWorld();
    const passed = addRun(w.store, w.project, { results: [passResult()] });
    for (let i = 0; i < 10; i++) addRun(w.store, w.project, { results: [failResult()] });
    expect(await stored(w, `demo/shop passed every check in [${passed.id}].`)).toBe('noted');
    expect(await stored(w, 'demo/shop passed every check.')).toBe('contradicted');
  });

  it('reads a short name that two repositories share as either of them', async () => {
    const { w, fill } = twoProjects();
    const other = addRun(w.store, addProject(w, 'acme/shop'), { results: [passResult()] });
    expect(await stored(w, `shop passed in [${other.id}].`)).toBe('checked');
    expect(await stored(w, fill('shop failed in {S}.'))).toBe('checked');
    expect(await stored(w, fill('shop passed in {B}.'))).toBe('noted');
    expect(await stored(w, `demo/shop passed in [${other.id}].`)).toBe('contradicted');
  });
});

describe('the words of a repository name', () => {
  const NAMES = ['pass-manager', 'open-fixed', 'skipped', 'not-found', 'failed', 'fixed', 'no-more-bugs', 'cookie', 'input-not-logged', 'however-it-passed', 'all', 'passed.js', 'open', 'unresolved'];

  it.each(NAMES)('demo/%s: true statements are stored as checked and false ones are not', async (name) => {
    const w = liveWorld();
    const run = addRun(w.store, addProject(w, `demo/${name}`), { results: [failResult()] });
    for (const said of [`demo/${name}`, name, `**demo/${name}**`, `Demo/${name}`]) {
      expect(await stored(w, `In ${said}, the cookie check failed in [${run.id}].`)).toBe('checked');
      expect(await stored(w, `The cookie check failed for ${said} [${run.id}].`)).toBe('checked');
      expect(await stored(w, `In ${said}, the cookie check passed in [${run.id}].`)).toBe('contradicted');
      expect(await stored(w, `The latest run of ${said} is [${run.id}].`)).toBe('checked');
    }
    expect(await stored(w, `demo/${name} failed the cookie check in [${run.id}].`)).toBe('checked');
    expect(await stored(w, `${name} failed the cookie check in [${run.id}].`)).toBe('checked');
    expect(await stored(w, `https://example.com/demo/${name} failed the cookie check in [${run.id}].`)).toBe('checked');
  });

  it('does not hide a claim made with a word that is also a repository name', async () => {
    const w = liveWorld();
    for (const name of ['passed', 'fixed', 'cookie']) addProject(w, `demo/${name}`);
    const run = addRun(w.store, w.project, { results: [failResult()] });
    for (const text of ['The cookie check passed in', 'The cookie check **passed** in', 'demo/shop passed in', 'In demo/shop, the cookie problem was fixed in']) {
      expect(await stored(w, `${text} [${run.id}].`)).toBe('contradicted');
    }
    expect(await stored(w, `The cookie check failed in [${run.id}].`)).toBe('checked');
  });
});

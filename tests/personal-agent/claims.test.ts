import { describe, expect, it } from 'vitest';
import type { Project } from '../../src/core/types.ts';
import { PERSONAL_CONTRADICTED_TEXT } from '../../src/personal-agent/index.ts';
import { mentionsIn } from '../../src/personal-agent/names.ts';
import { SHA_1, SHA_2, addRun, failResult, openFinding, passResult } from '../assistant/helpers.ts';
import type { World } from '../assistant/helpers.ts';
import { answering, liveWorld } from './helpers.ts';

type Outcome = 'checked' | 'noted' | 'contradicted';

/** How often a stored reply carries the "not checked" note: once at most. */
function counted(content: string): number {
  return content.split('(Not checked against the records: ').length - 1;
}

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

/** acme/orders' only run failed and acme/ledger's passed. The other repositories have no runs. */
function acme(...others: string[]) {
  const w = liveWorld();
  const orders = addRun(w.store, addProject(w, 'acme/orders'), { results: [failResult()] });
  const ledger = addRun(w.store, addProject(w, 'acme/ledger'), { results: [passResult()] });
  for (const name of others) addProject(w, `acme/${name}`);
  return { w, fill: (text: string) => text.replaceAll('{S}', `[${orders.id}]`).replaceAll('{B}', `[${ledger.id}]`) };
}

describe('names only add doubt', () => {
  it.each<[string, Outcome]>([
    // Another project's record, cited in the statement.
    ['In demo/shop, every check passed in {B}.', 'noted'],
    ['Every check passed in {B} for demo/shop.', 'noted'],
    ['The cookie check of shop passed in {B}.', 'noted'],
    ['`demo/shop` passed the cookie check ({B}).', 'noted'],
    ['In demo/shop, the cookie problem was fixed in {B}.', 'noted'],
    ['In demo/shop, the finding is resolved, see {BF}.', 'noted'],
    ['In demo/shop, {BF} was fixed in {B} and {S}.', 'noted'],
    ['demo/shop failed the cookie check in {BO}.', 'noted'],
    ['demo/blog failed the cookie check in {S}.', 'noted'],
    ['demo/shop passed every check in {B}, see {SF}.', 'noted'],
    ['demo/shop passed in {B}, compared with {S}.', 'noted'],
    // Carried over from an earlier statement.
    ['demo/blog passed every check in {B}. demo/shop passed every check.', 'noted'],
    ['demo/blog passed in {B}, and demo/shop passed too.', 'noted'],
    ['demo/blog passed in {B} and so did demo/shop.', 'noted'],
    ['demo/blog: the finding {BF} is fixed. demo/shop: it is fixed.', 'noted'],
    // Nothing cited: a project's own records are not held against a statement that cites none.
    ['demo/shop passed every check.', 'noted'],
    ["demo/shop's finding was fixed.", 'noted'],
    // The cited record itself shows otherwise, whatever is named.
    ['In demo/shop, every check passed in {S}.', 'contradicted'],
    ['In demo/blog, every check passed in {S}.', 'contradicted'],
    ['In demo/shop, {BF} is still open.', 'contradicted'],
    ['Every check passed in {S}.', 'contradicted'],
  ])('%s is %s', async (text, expected) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe(expected);
  });

  it.each([
    'In demo/shop, the cookie check failed in {S}. In demo/blog, the cookie check passed in {B}.',
    'demo/shop failed in {S}, while demo/blog passed in {B}.',
    'In demo/blog, {BF} was fixed in {B}. In demo/shop, {SF} is still open.',
    'Every check passed in {B}.',
    'Every check passed in {B}.\n\ndemo/shop failed in {S}.',
  ])('%s is stored as checked', async (text) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe('checked');
  });

  it.each([
    // True, but not all of it is a claim that the records it cites can be held against.
    'In demo/shop, the cookie check failed in {S}. In demo/blog, it passed in {B}.',
    'demo/shop and demo/blog both failed the cookie check, in {S} and {BO}.',
    '**demo/shop**\n- the cookie check failed in {S}\n\n**demo/blog**\n- the cookie check passed in {B}',
    '| demo/shop | failed | {S} |\n| demo/blog | passed | {B} |',
    'demo/blog ran {B}. It passed.',
    'In demo/blog, the cookie check has passed since {BO}.',
  ])('%s is true and kept with the note', async (text) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe('noted');
  });

  it.each([
    '**api**: every check passed in {B}',
    'All checks run against acme/orders passed in {B}.',
    '## acme/orders (latest)\n\nEvery check passed in {B}.',
    'acme/orders is doing well. It passed every check in {B}.',
    // True, and named beside a repository called "latest": kept, with the note.
    'In acme/orders, the latest run failed in {S}.',
  ])('%s is stored with the note', async (text) => {
    const { w, fill } = acme('api', 'latest');
    expect(await stored(w, fill(text))).toBe('noted');
  });

  it.each<[string, boolean]>([
    ['NAME passed in {S}.', true],
    ['NAME failed in {B}.', true],
    ['In NAME, {SF} was fixed in {B}.', true],
    // True sentences about two projects.
    ['NAME failed and OTHER passed ({S}, {B}).', false],
    ['OTHER passed in {B}, unlike NAME in {S}.', false],
    ['{SF} of NAME is still open - OTHER has {BF}, which was fixed in {B}.', false],
  ])('decides on a contradiction as if no repository had been named: %s', async (text, contradicted) => {
    const { w, fill } = twoProjects();
    for (const [name, other] of [['this app', 'that app'], ['demo/shop', 'demo/blog'], ['demo/blog', 'demo/shop'], ['shop', 'blog']]) {
      expect((await stored(w, fill(text.replace('NAME', name!).replace('OTHER', other!)))) === 'contradicted').toBe(contradicted);
    }
  });

  it('checks each half of a sentence about two projects, joined by a dash', async () => {
    const { w, fill } = acme('api', 'latest');
    expect(await stored(w, fill('acme/orders failed in {S} - acme/ledger passed in {B}.'))).toBe('checked');
  });
});

describe('the nearest name before a statement', () => {
  it.each<[string, Outcome]>([
    ['demo/shop:\n- every check passed in {B}', 'noted'],
    ['### demo/shop\n\nEvery check passed in {B}.', 'noted'],
    ['### demo/shop\n\nThis is the shopping app.\n\nIt has one note.\n\nEvery check passed in {B}.', 'noted'],
    ['| Repository | Run |\n| demo/shop | latest |\n\nEvery check passed in {B}.', 'noted'],
    ['How is demo/shop? Every check passed in {B}.', 'noted'],
    ['In demo/shop, the cookie check failed in {S}, and every check passed in {B}.', 'noted'],
    // A sentence that claims nothing is noted, whichever project it names.
    ['Here are demo/shop and demo/blog. Every check passed in {B}.', 'noted'],
    ['Here are demo/blog and demo/shop. Every check passed in {B}.', 'noted'],
    ['About demo/shop. In demo/blog, every check passed in {B}.', 'noted'],
    ['Every check passed in {B}. Next is demo/shop.', 'noted'],
  ])('%s is %s', async (text, expected) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe(expected);
  });
});

describe('the same again', () => {
  it.each([
    'The same goes for demo/shop.',
    'demo/shop: same.',
    'demo/shop is fine too.',
    'demo/shop also.',
    'demo/shop as well.',
    'Likewise demo/shop.',
    'That is so for both shop and blog.',
    'Either of demo/shop and demo/blog will do.',
    'Neither demo/shop nor demo/blog is worse.',
    'Similarly for demo/shop.',
    'So did demo/shop.',
    'As did demo/shop.',
    'The result of demo/shop is identical.',
  ])('demo/blog passed. %s', async (text) => {
    const { w, fill } = twoProjects();
    const [answer] = await answering(w, () => fill(`demo/blog passed in {B}. ${text}`)).personal.ask(w.alice, 'How are things?');
    expect(answer!.source).toBe('agent');
    expect(counted(answer!.content)).toBe(1);
  });

  it.each([
    // Also when it says nothing again: no sentence of a reply that cites a record is exempt.
    'demo/blog passed in {B}. The same check ran for demo/shop in {S}.',
    'demo/blog passed in {B}. The same goes for demo/blog.',
    'demo/blog passed in {B}. The same input was used.',
    'demo/blog passed in {B}. Next is demo/shop.',
    'The same checks run for demo/shop. In demo/blog, every check passed in {B}.',
  ])('%s is stored with the note', async (text) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe('noted');
  });
});

describe('the words of a repository name', () => {
  const NAMES = ['pass-manager', 'open-fixed', 'skipped', 'not-found', 'fixed', 'no-more-bugs', 'input-not-logged', 'however-it-passed', 'all', 'passed.js', 'open', 'unresolved'];

  it.each(NAMES)('demo/%s: the full name adds no claim, negation or check', async (name) => {
    const w = liveWorld();
    const run = addRun(w.store, addProject(w, `demo/${name}`), { results: [failResult()] });
    for (const said of [`demo/${name}`, `**demo/${name}**`, `Demo/${name}`, `https://example.com/demo/${name}`]) {
      expect(await stored(w, `In ${said}, the cookie check failed in [${run.id}].`)).toBe('checked');
      expect(await stored(w, `The cookie check failed for ${said} [${run.id}].`)).toBe('checked');
      expect(await stored(w, `${said} failed the cookie check in [${run.id}].`)).toBe('checked');
      expect(await stored(w, `In ${said}, the cookie check passed in [${run.id}].`)).toBe('contradicted');
      expect(await stored(w, `The latest run of ${said} is [${run.id}].`)).toBe('noted');
    }
    // By its short name alone, a true statement is kept and a false one is never shown as checked.
    expect(await stored(w, `In ${name}, the cookie check failed in [${run.id}].`)).not.toBe('contradicted');
    expect(await stored(w, `In ${name}, the cookie check passed in [${run.id}].`)).not.toBe('checked');
    expect(await stored(w, `The latest run of ${name} is [${run.id}].`)).toBe('noted');
  });

  it.each([
    ['passed', 'The cookie check passed in', 'The cookie check **passed** in'],
    ['failed', 'The cookie check failed in', 'The cookie check failed in'],
    ['not', 'The cookie check did not pass in', 'The cookie check has not failed in'],
    ['cookie', 'The cookie check failed in', 'The cookie check passed in'],
    ['all', 'In demo/shop, all checks failed in', 'In demo/shop, all checks passed in'],
  ])('demo/%s: a statement that uses the word is never checked and never contradicted', async (name, ...texts) => {
    const w = liveWorld();
    addProject(w, `demo/${name}`);
    const run = addRun(w.store, w.project, { results: [failResult()] });
    for (const text of texts) {
      const [answer] = await answering(w, () => `${text} [${run.id}].`).personal.ask(w.alice, 'How are things?');
      expect(answer!.source).toBe('agent');
      expect(counted(answer!.content)).toBe(1);
    }
    // The other statements of the reply are still judged.
    expect(await stored(w, `${texts[0]} [${run.id}]. This was resolved in [${run.id}].`)).toBe('contradicted');
  });

  it('notes a sentence that splits differently with and without the word, once', async () => {
    const w = liveWorld();
    addProject(w, 'demo/while');
    const run = addRun(w.store, w.project, { results: [failResult()] });
    const [answer] = await answering(w, () => `The cookie check failed while the input check failed in [${run.id}].`).personal.ask(w.alice, 'How are things?');
    expect(counted(answer!.content)).toBe(1);
  });
});

describe('mentions', () => {
  const project = (repoFullName: string) => ({ id: repoFullName, repoFullName }) as Project;
  const named = (text: string, ...repos: string[]) => mentionsIn(text, repos.map(project)).map((m) => m.projects.join('+'));

  it.each([
    ['demo/shop', 1],
    ['DEMO/Shop', 1],
    ['https://example.com/demo/shop/tree/main', 1],
    ['demo/shop.Every', 1],
    ["shop's", 1],
    ['**shop**: _Shop_, `shop`.', 3],
    ['-shop and ...shop', 2],
    ['shopping, my-shop, shop-api, shop.js, my_shop, run_shop1234', 0],
    ['other/shop, shop/src', 0],
  ])('%s', (text, count) => {
    expect(named(text, 'demo/shop')).toEqual(Array(count).fill('demo/shop'));
  });

  it('reads the longest name, and a shared short name as every project that has it', () => {
    expect(named('demo/shop-api', 'demo/shop', 'demo/shop-api')).toEqual(['demo/shop-api']);
    expect(named('shop', 'demo/shop', 'acme/shop')).toEqual(['demo/shop+acme/shop']);
    expect(named('a.b axb', 'demo/a.b')).toEqual(['demo/a.b']);
    expect(named('anything')).toEqual([]);
  });

  it('leaves a statement with a shared short name unchecked, but not one with the full name', async () => {
    const { w, fill } = twoProjects();
    addProject(w, 'acme/shop');
    expect(await stored(w, fill('shop failed in {S}.'))).toBe('noted');
    expect(await stored(w, fill('demo/shop failed in {S}.'))).toBe('checked');
  });
});

describe('any shape of sentence', () => {
  // X is named and Y's record is cited.
  const NAMED_AS = ['demo/shop', 'shop', '**demo/shop**', '`shop`', 'Demo/Shop'];
  const CLAIMS = ['every check passed in {Y}', 'the cookie check passed ({Y})', 'nothing failed in {Y}', 'the cookie problem was fixed in {Y}', '{F} is resolved'];
  const SHAPES = [
    'X: C.',
    '**X:** C',
    '## X (latest run)\n\nC.',
    '## Results for X, in short\n\nSome words first.\n\nC.',
    '- X: C',
    '- X\n  - C',
    '1. X - C',
    '| X | C |',
    '| Repository | Result |\n|---|---|\n| X | C |',
    'In the X repository, C.',
    'In the checks run against X, C.',
    'C, for X.',
    'C (X).',
    'X is doing well. There, C.',
    'X is doing well.\n\nIn its latest run, C.',
    'Unlike before, in X C.',
    'As for X: C!',
    'demo/blog comes first. X is next, and there C.',
    'For X; C.',
  ];

  it('never stores a claim about one project that cites another as checked', async () => {
    const { w, fill } = twoProjects();
    const wrong: string[] = [];
    for (const shape of SHAPES) {
      for (const [i, claim] of CLAIMS.entries()) {
        const text = fill(shape.replace('C', () => claim).replace('X', NAMED_AS[(i + SHAPES.indexOf(shape)) % NAMED_AS.length]!).replace('{Y}', '{B}').replace('{F}', '{BF}'));
        const outcome = await stored(w, text);
        if (outcome !== 'noted') wrong.push(`${outcome}: ${text}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('never throws away a true statement for naming several projects', async () => {
    const { w, fill } = twoProjects();
    const truths = ['demo/shop failed in {S}', 'demo/blog passed in {B}', 'the cookie check of shop failed ({S})', 'the finding of blog was fixed ({BF})', 'the finding of demo/shop is still open ({SF})', 'every check passed in {B} for demo/blog'];
    const joined = ['A. D.', 'A, and D.', 'A - D.', 'A; D.', 'A, while D.', 'A but D.', '- A\n- D', '| A |\n| D |', '## demo/blog and demo/shop\n\nA.\n\nD.', 'A (demo/blog and demo/shop were compared). D.', 'Unlike demo/blog, A. Unlike demo/shop, D.', 'A, and so on. Likewise D.'];
    // Where an id does not directly follow its claim, the claim reader can give it to another one.
    // It then does so whatever the projects are called.
    const misread = ['the finding of blog was fixed, see {BF}', '{SF} of demo/shop is still open', 'blog has {BF}, which was fixed in {B}'];
    const unnamed = (text: string) => text.replaceAll('demo/shop', 'this-prog').replaceAll('demo/blog', 'that-prog').replaceAll('shop', 'this').replaceAll('blog', 'that');
    const wrong: string[] = [];
    for (const shape of joined) {
      for (const a of [...truths, ...misread]) {
        for (const d of [...truths, ...misread]) {
          const text = shape.replace('A', () => a).replace('D', () => d);
          if ((await stored(w, fill(text))) !== 'contradicted') continue;
          const plain = !misread.includes(a) && !misread.includes(d);
          if (plain || (await stored(w, fill(unnamed(text)))) !== 'contradicted') wrong.push(text);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('the length of a repository name', () => {
  /** X's only run failed in {S} and Y's passed in {B}, so every statement below is true. */
  function pair(x: string, y: string) {
    const w = liveWorld();
    const failed = addRun(w.store, addProject(w, x), { results: [failResult()] });
    const passed = addRun(w.store, addProject(w, y), { results: [passResult()] });
    return { w, fill: (text: string) => text.replaceAll('X', x).replaceAll('Y', y).replaceAll('{S}', `[${failed.id}]`).replaceAll('{B}', `[${passed.id}]`) };
  }

  const TRUE_OF_BOTH = [
    'The cookie check failed for X in {S} - it passed for Y in {B}.',
    'The cookie check failed for X in {S} \u2014 passed for Y in {B}.',
    'Failed for X ({S}) \u2013 passed for Y ({B}).',
    '| failed | X | {S} | passed | Y | {B} |',
    'Failed in X ({S}) or passed in Y ({B}).',
  ];
  const PAIRS: Array<[string, string]> = [
    ['demo/shop', 'demo/blog'],
    ['acme/orders', 'acme/ledger'],
    ['northwind/orders-service', 'northwind/ledger-service'],
    ['a-very-long-organisation-name/a-very-long-repository-name-for-orders', 'a-very-long-organisation-name/a-very-long-repository-name-for-ledgers'],
  ];

  it.each(TRUE_OF_BOTH)('never decides whether "%s" is thrown away', async (text) => {
    const outcomes = new Set<boolean>();
    for (const [x, y] of PAIRS) {
      const { w, fill } = pair(x, y);
      // Two of these pairs are named like other projects of this world, which can add the note.
      outcomes.add((await stored(w, fill(text))) === 'contradicted');
    }
    // Whatever the reader makes of the sentence, it makes the same of it for every pair of names.
    expect([...outcomes]).toHaveLength(1);
  });

  it.each(TRUE_OF_BOTH)('keeps the true statement "%s" with long names', async (text) => {
    const { w, fill } = pair('northwind/orders-service', 'northwind/ledger-service');
    expect(await stored(w, fill(text))).not.toBe('contradicted');
  });
});

describe('a name that is also a claim word', () => {
  it.each([
    ['passed', 'The run of passed passed in {B}.'],
    ['fixed', 'fixed failed in {S}.'],
  ])('leaves the statement with one note (acme/%s)', async (name, text) => {
    const { w, fill } = acme(name);
    const [answer] = await answering(w, () => fill(text)).personal.ask(w.alice, 'How are things?');
    expect(answer!.source).toBe('agent');
    expect(counted(answer!.content)).toBe(1);
  });
});

describe('a bare answer to the question', () => {
  async function answered(question: string, reply: string): Promise<Outcome> {
    const { w, fill } = twoProjects();
    const [answer] = await answering(w, () => fill(reply)).personal.ask(w.alice, fill(question));
    if (answer!.source === 'records') return 'contradicted';
    return counted(answer!.content) > 0 ? 'noted' : 'checked';
  }

  it.each<[string, string, Outcome]>([
    ['Is {SF} fixed?', 'Yes.', 'contradicted'],
    ['Is {SF} of demo/shop fixed?', 'Yes.', 'contradicted'],
    ['Is {BF} fixed?', 'Yes.', 'checked'],
    ['Is {SF} fixed?', 'No.', 'checked'],
    // The question is about one project, and the record cited is another's.
    ['Is the problem in demo/shop fixed?', 'Yes. {BF} was fixed.', 'noted'],
    ['Is the problem in demo/shop fixed?', 'Yes.', 'noted'],
    ['How are things?', 'Yes.', 'checked'],
  ])('asked "%s", the answer "%s" is %s', async (question, reply, expected) => {
    expect(await answered(question, reply)).toBe(expected);
  });
});

describe('statements the reader cannot read', () => {
  it.each<[string, Outcome]>([
    ['demo/shop is bulletproof {S}.', 'noted'],
    ['{SF} of demo/shop has vanished.', 'noted'],
    ['{SF} was patched.', 'contradicted'],
    ['See {S} for demo/shop.', 'noted'],
    ['demo/shop is bulletproof. See {S}.', 'noted'],
    ['The cookie check passed from {BO} to {B}.', 'contradicted'],
    ['{BF} was fixed in {B} and then started again.', 'noted'],
    // A record of a project that is not the one named, beside one that is.
    ['In demo/shop, the cookie check failed in {S} and {BO}.', 'noted'],
    ['In demo/shop, the cookie check failed in {S}. demo/shop is bulletproof.', 'noted'],
    ['demo/shop {S}.', 'noted'],
  ])('%s is %s', async (text, expected) => {
    const { w, fill } = twoProjects();
    expect(await stored(w, fill(text))).toBe(expected);
  });

  it('are noted also when a repository is named like the word that is not known', async () => {
    const { w, fill } = twoProjects();
    addProject(w, 'demo/bulletproof');
    expect(await stored(w, fill('{SF} is bulletproof.'))).toBe('noted');
  });
});

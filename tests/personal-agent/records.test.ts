import { describe, expect, it } from 'vitest';
import type { Project } from '../../src/core/types.ts';
import { namedProjects } from '../../src/personal-agent/records.ts';
import { addRun, failResult, openFinding } from '../assistant/helpers.ts';
import { liveWorld, service } from './helpers.ts';

const project = (repoFullName: string) => ({ id: repoFullName, repoFullName }) as Project;
const names = (repos: string[], question: string) => namedProjects(repos.map(project), question).named.map((p) => p.repoFullName);

describe('naming a repository in a question', () => {
  it.each([
    ['How is demo/shop?', ['demo/shop']],
    ['how is DEMO/Shop doing', ['demo/shop']],
    ["What about the shop's cookies?", ['demo/shop']],
    ['Tell me about shop.', ['demo/shop']],
    ['See https://github.com/demo/shop/tree/main and demo/shop.git', ['demo/shop']],
    ['Compare shop and blog', ['demo/shop', 'demo/blog']],
    ['Is shop-api fine?', []],
    ['Is my-shop or shop.js fine?', []],
    ['How is other/shop?', []],
    ['I went shopping', []],
  ])('%s', (question, expected) => {
    expect(names(['demo/shop', 'demo/blog'], question)).toEqual(expected);
  });

  it('tells repositories with the same short name apart by full name, and reads special characters literally', () => {
    expect(names(['demo/shop', 'acme/shop'], 'How is acme/shop?')).toEqual(['acme/shop']);
    expect(names(['demo/shop', 'acme/shop'], 'How is shop?')).toEqual(['demo/shop', 'acme/shop']);
    expect(names(['demo/a.b'], 'How is axb?')).toEqual([]);
    expect(names(['demo/a.b', 'demo/.github'], 'How are a.b and .github?')).toEqual(['demo/a.b', 'demo/.github']);
  });
});

describe('the records answer', () => {
  it('covers every project, each under its repository name', async () => {
    const w = liveWorld();
    const shop = openFinding(w.store, w.project, addRun(w.store, w.project, { results: [failResult()] }));
    const [reply] = await service(w).ask(w.alice, 'Which findings are open?');
    expect(reply!.content).toContain(`Project demo/shop:\nThere is 1 open finding:\nOpen finding [${shop.id}]`);
    expect(reply!.content).toContain('Project demo/blog:\nThere are no open findings for this project.');
    expect(reply!.content).not.toContain('bobs-app');
    expect(reply!.citations).toContainEqual({ type: 'finding', id: shop.id });
  });

  it('covers only the repositories the question names', async () => {
    const w = liveWorld();
    const shop = addRun(w.store, w.project, { results: [failResult()] });
    const blog = addRun(w.store, w.otherProject, { results: [failResult()] });
    const [reply] = await service(w).ask(w.alice, 'What changed in Blog?');
    expect(reply!.content).toContain('This covers only the project your question names: demo/blog.\n\nProject demo/blog:');
    expect(reply!.content).not.toContain('demo/shop');
    expect(reply!.content).not.toContain(shop.id);
    expect(reply!.citations).toEqual([{ type: 'run', id: blog.id }]);
  });

  it('follows the question, not the words of a repository name', async () => {
    const w = liveWorld();
    w.store.createProject({ userId: w.alice.id, mode: 'live', repoId: 9, repoFullName: 'fixture-lab/bug-tracker', installationId: null, defaultBranch: 'main' });
    const personal = service(w);
    const [overview] = await personal.ask(w.alice, 'How is fixture-lab/bug-tracker doing?');
    expect(overview!.content).toContain('Findings: 0 open, 0 resolved.');
    const [findings] = await personal.ask(w.alice, 'Any problems in fixture-lab/bug-tracker?');
    expect(findings!.content).toContain('There are no open findings');
  });
});

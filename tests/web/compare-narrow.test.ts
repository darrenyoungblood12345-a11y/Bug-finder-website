import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { C1, C2, SHOP, addProject, closeWorlds, finishRun, makeWorld, signIn, startReview } from './helpers.ts';

afterEach(closeWorlds);

/*
 * The populated fixture comparison must fit a phone. This was checked in a 375 px wide
 * browser; here the page structure and the style rules it relies on are pinned down.
 */
describe('comparison on a narrow screen', () => {
  it('puts each outcome table in a labelled, keyboard-focusable scroll region', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app, 'fixture-alex');
    const projectId = await addProject(alex, SHOP.id);
    const run1 = await startReview(alex, projectId, C1);
    await finishRun(world, alex, run1);
    const run2 = await startReview(alex, projectId, C2);
    await finishRun(world, alex, run2);

    const page = await alex.get(`/projects/${projectId}/compare?base=${run1}&head=${run2}`);
    expect(page.status).toBe(200);
    const tables = page.body.match(/<table\b/g) ?? [];
    const regions = page.body.match(/<div class="table-scroll" role="region" aria-label="[^"]+" tabindex="0">\s*<table class="table table--outcomes">/g) ?? [];
    expect(tables.length).toBeGreaterThan(0);
    expect(regions).toHaveLength(tables.length);
  });

  it('lets long badges wrap and the region scroll instead of the page', () => {
    const css = readFileSync(new URL('../../public/style.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.table-scroll\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/\.table--outcomes \.badge,\s*\.observation h4 \.badge\s*\{\s*white-space:\s*normal/);
    expect(css).toMatch(/\.compare__side\s*\{[^}]*min-width:\s*0/);
  });
});

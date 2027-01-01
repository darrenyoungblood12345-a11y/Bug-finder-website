import { afterEach, describe, expect, it } from 'vitest';
import { Client, closeWorlds, FIXTURE_BANNER, makeWorld, signIn, addProject, SHOP } from './helpers.ts';

afterEach(closeWorlds);

describe('Change Trace shell', () => {
  it('provides a branded sign-in and a fixture warning without authenticated navigation', async () => {
    const page = await new Client(makeWorld().app).get('/');
    expect(page.body).toContain('<title>Sign in - Collide</title>');
    expect(page.body).toContain('<h1>Sign in to Collide</h1>');

    expect(page.body).toContain(FIXTURE_BANNER);
    expect(page.body).toContain('href="#main-content"');
    expect(page.body).toContain('id="main-content" tabindex="-1"');
    expect(page.body).not.toContain('<nav class="site-nav"');
  });

  it('keeps all destinations, current location and logout available when signed in', async () => {
    const client = await signIn(makeWorld().app);
    const page = await client.get('/projects');
    expect(page.body).toContain('<nav class="site-nav" aria-label="Main">');
    expect(page.body).toContain('href="/projects" aria-current="page"');
    expect(page.body).toContain('href="/agent">Personal agent</a>');
    expect(page.body).toContain('href="/stats">Stats</a>');
    expect(page.body).toContain('action="/auth/logout"');
    expect(page.body).toContain(FIXTURE_BANNER);
  });

  it('chooses an inert landscape for each section and a neutral fallback', async () => {
    const world = makeWorld();
    const signInPage = await new Client(world.app).get('/');
    expect(signInPage.body).toContain('<div class="landscape-ground landscape-ground--neutral" aria-hidden="true"></div>');
    const client = await signIn(world.app);
    for (const [path, section] of [['/projects', 'projects'], ['/agent', 'agent'], ['/stats', 'stats']] as const) {
      const page = await client.get(path);
      expect(page.body).toContain(`<div class="landscape-ground landscape-ground--${section}" aria-hidden="true"></div>`);
      expect(page.body.indexOf('class="landscape-ground')).toBeGreaterThan(page.body.indexOf('</main>'));
    }
    const projectId = await addProject(client, SHOP.id);
    const detail = await client.get(`/projects/${projectId}`);
    expect(detail.body).toContain('<div class="landscape-ground landscape-ground--projects" aria-hidden="true"></div>');
  });
});

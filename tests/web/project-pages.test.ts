import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.ts';
import type { GitHubProvider, RepoRef } from '../../src/core/ports.ts';
import { createFixtureGitHubProvider } from '../../src/github/index.ts';
import { C1, SHOP, addProject, closeWorlds, formValue, makeWorld, reviewForm, signIn, startReview, userIdOf } from './helpers.ts';
import type { World } from './helpers.ts';

afterEach(closeWorlds);

/** The fixture provider, with switches for an outage, an inconclusive walk and a renamed repository. */
function switchableGitHub() {
  const base = createFixtureGitHubProvider();
  const state = {
    down: false,
    inconclusive: false,
    renamed: null as { fullName: string; defaultBranch: string } | null,
    listedWith: [] as RepoRef[],
  };
  const provider: GitHubProvider = {
    ...base,
    async checkRepoAccess(userId, repoId) {
      if (state.down) throw new AppError('github_unavailable', 'GitHub could not be reached. Try again shortly.');
      if (state.inconclusive) throw new AppError('github_unavailable', 'GitHub lists more installations or repositories than this site checks.');
      const repo = await base.checkRepoAccess(userId, repoId);
      return repo && state.renamed ? { ...repo, ...state.renamed } : repo;
    },
    async listAuthorizedRepos(userId) {
      const listed = await base.listAuthorizedRepos(userId);
      if (!state.renamed) return listed;
      return { ...listed, repos: listed.repos.map((r) => (r.id === SHOP.id ? { ...r, ...state.renamed! } : r)) };
    },
    async listCommits(userId, repo, options) {
      state.listedWith.push(repo);
      // The fixture keys commits by the original name; the point here is which ref is asked for.
      return base.listCommits(userId, { ...repo, fullName: SHOP.fullName }, options);
    },
  };
  return { provider, state, base };
}

function addRuns(world: World, userId: string, projectId: string, count: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const run = world.services.store.createRun({
      projectId,
      userId,
      mode: 'fixture',
      commitSha: C1,
      commitSummary: `run number ${i}`,
      commitCommittedAt: null,
      checksRequested: [{ id: 'session-cookie-httponly', version: '1' }],
      idempotencyKey: `rv_history_${i}`,
      snapshotId: 'a'.repeat(64),
      commitRelations: {},
    });
    // Over, as in a real history: more than a few reviews of one user never wait or run together.
    world.services.store.updateRun(run.id, { state: 'complete', reconciled: true });
    ids.push(run.id);
  }
  return ids; // oldest first
}

describe('project metadata follows the repository on GitHub', () => {
  it('a new default branch or name is used by the commit picker and saved, with the same project and history', async () => {
    const { provider, state } = switchableGitHub();
    const world = makeWorld({ github: provider });
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const runId = await startReview(alex, projectId, C1);

    state.renamed = { fullName: 'example-org/shop-renamed', defaultBranch: 'trunk' };
    state.listedWith = [];
    const page = await alex.get(`/projects/${projectId}`);
    expect(page.status).toBe(200);
    expect(state.listedWith.at(-1)).toMatchObject({ id: SHOP.id, fullName: 'example-org/shop-renamed', defaultBranch: 'trunk' });
    expect(page.body).toContain('example-org/shop-renamed');
    expect(page.body).toContain('<dd>trunk</dd>');
    const stored = world.services.store.getProject(userId, projectId);
    expect(stored).toMatchObject({ id: projectId, repoFullName: 'example-org/shop-renamed', defaultBranch: 'trunk' });
    expect(world.services.store.listRuns(userId, projectId).map((r) => r.id)).toEqual([runId]);
  });

  it('an active project has a refresh action that records the current metadata', async () => {
    const { provider, state } = switchableGitHub();
    const world = makeWorld({ github: provider });
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const page = await alex.get(`/projects/${projectId}`);
    expect(page.body).toContain(`action="/projects/${projectId}/access/refresh"`);
    expect(page.body).toContain('Refresh from GitHub');

    state.renamed = { fullName: 'example-org/shop-moved', defaultBranch: 'release' };
    const res = await alex.post(`/projects/${projectId}/access/refresh`, { _csrf: formValue(page.body, '_csrf') });
    expect(res.status).toBe(303);
    expect(world.services.store.getProject(userId, projectId)).toMatchObject({ repoFullName: 'example-org/shop-moved', defaultBranch: 'release', accessState: 'ok' });
  });

  it('the projects page brings saved names up to date and links an added repository to its project', async () => {
    const { provider, state } = switchableGitHub();
    const world = makeWorld({ github: provider });
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    state.renamed = { fullName: 'example-org/shop-again', defaultBranch: 'dev' };
    const page = await alex.get('/projects');
    expect(page.body).toContain(`<a href="/projects/${projectId}" class="muted">already added</a>`);
    expect(world.services.store.getProject(userId, projectId)).toMatchObject({ repoFullName: 'example-org/shop-again', defaultBranch: 'dev' });
  });
});

describe('access recheck when GitHub cannot answer', () => {
  it('says that nothing was checked, keeps the last state and time, and offers the recheck again', async () => {
    const { provider, state, base } = switchableGitHub();
    const world = makeWorld({ github: provider });
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    (base as ReturnType<typeof createFixtureGitHubProvider>).setAccess(userId, SHOP.id, false);
    const page = await alex.get(`/projects/${projectId}`);
    const revoke = await alex.post(`/projects/${projectId}/access/refresh`, { _csrf: formValue(page.body, '_csrf') });
    expect(revoke.status).toBe(303);
    const before = world.services.store.getProject(userId, projectId)!;
    expect(before.accessState).toBe('revoked');

    state.down = true;
    const res = await alex.post(`/projects/${projectId}/access/refresh`, { _csrf: formValue(page.body, '_csrf') });
    expect(res.status).toBe(502);
    expect(res.body).toContain('GitHub could not be reached, so access was not rechecked.');
    expect(res.body).toContain('The access shown is from the last check');
    expect(res.body).toContain('Recheck access');
    const after = world.services.store.getProject(userId, projectId)!;
    expect(after.accessState).toBe('revoked');
    expect(after.accessCheckedAt).toBe(before.accessCheckedAt);
  });

  it('an inconclusive walk never records a revocation, neither on recheck nor when starting a review', async () => {
    const { provider, state } = switchableGitHub();
    const world = makeWorld({ github: provider });
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const form = await reviewForm(alex, projectId, C1);
    const before = world.services.store.getProject(userId, projectId)!;

    state.inconclusive = true;
    const review = await alex.post(`/projects/${projectId}/reviews`, { ...form });
    expect(review.status).toBe(502);
    expect(world.services.store.getProject(userId, projectId)!.accessState).toBe(before.accessState);
    const recheck = await alex.post(`/projects/${projectId}/access/refresh`, { _csrf: form._csrf });
    expect(recheck.status).toBe(502);
    expect(world.services.store.getProject(userId, projectId)!.accessState).not.toBe('revoked');
  });
});

describe('run history beyond the newest 50', () => {
  it('pages through every run, says that more exist, and links each run to its previous one', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const ids = addRuns(world, userId, projectId, 53);

    const first = await alex.get(`/projects/${projectId}`);
    expect(first.body).toContain('More runs exist than are listed here.');
    expect(first.body).not.toContain(`href="/runs/${ids[0]}"`);
    const next = /href="\/projects\/[^"?]+\?runs_before=(run_[0-9a-z]+)"/.exec(first.body)?.[1];
    expect(next).toBe(ids[3]);

    const second = await alex.get(`/projects/${projectId}?runs_before=${next}`);
    expect(second.status).toBe(200);
    for (const id of ids.slice(0, 3)) expect(second.body).toContain(`href="/runs/${id}"`);
    expect(second.body).not.toContain(`href="/runs/${ids[3]}"`);
    expect(second.body).not.toContain('Older runs');
    expect(second.body).toContain(`/compare?base=${ids[0]}&head=${ids[52]}`);

    // The oldest run on the first page still knows its predecessor, which is on the next page.
    const run = await alex.get(`/runs/${ids[3]}`);
    expect(run.body).toContain(ids[2]!);
    expect(world.services.store.getPreviousRun(userId, ids[0]!)).toBeNull();
  });

  it('lets any two runs be compared, also when they are on different pages', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const ids = addRuns(world, userId, projectId, 120);
    const options = (body: string, name: string) => {
      const select = new RegExp(`<select name="${name}">(.*?)</select>`, 's').exec(body)?.[1] ?? '';
      return {
        all: [...select.matchAll(/<option value="(run_[0-9a-z]+)"/g)].map((m) => m[1]),
        chosen: [...select.matchAll(/<option value="(run_[0-9a-z]+)" selected/g)].map((m) => m[1]),
      };
    };

    // ids[119]..ids[70] are on the first page, ids[69]..ids[20] on the second, the rest on the third.
    const first = await alex.get(`/projects/${projectId}`);
    expect(options(first.body, 'base').chosen).toEqual([ids[118]]);
    expect(options(first.body, 'head').chosen).toEqual([ids[119]]);
    expect(first.body).toContain('These lists hold the runs on this page');
    expect(first.body).toContain(`href="/projects/${projectId}?compare_base=${ids[90]}"`);

    // Choose a run of the first page as base, then walk to the older pages with the link shown.
    let page = await alex.get(`/projects/${projectId}?compare_base=${ids[90]}`);
    for (const reachable of [ids[69], ids[19]]) {
      const older = /href="([^"]+)">Older runs</.exec(page.body)?.[1]?.replaceAll('&amp;', '&');
      expect(older).toContain(`compare_base=${ids[90]}`);
      page = await alex.get(older!);
      expect(page.status).toBe(200);
      expect(options(page.body, 'base').chosen).toEqual([ids[90]]);
      expect(options(page.body, 'head').chosen).toEqual([reachable]);
      expect(options(page.body, 'head').all).toContain(ids[90]);
    }
    const compared = await alex.get(`/projects/${projectId}/compare?base=${ids[90]}&head=${ids[5]}`);
    expect(compared.status).toBe(200);

    // The other direction: an old base, compared with a run on the first page.
    const back = await alex.get(`/projects/${projectId}?compare_base=${ids[0]}`);
    expect(options(back.body, 'base').chosen).toEqual([ids[0]]);
    expect(options(back.body, 'head').all).toContain(ids[75]);
  });

  it('never says that runs are missing when they are on another page', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const ids = addRuns(world, userId, projectId, 51);

    // One run is left for the second page: it can still be compared with the latest.
    const last = await alex.get(`/projects/${projectId}?runs_before=${ids[1]}`);
    expect(last.body).not.toContain('Two runs are needed to compare.');
    expect(last.body).toContain(`<option value="${ids[0]}" selected>`);
    expect(last.body).toContain(`<option value="${ids[50]}" selected>`);

    const past = await alex.get(`/projects/${projectId}?runs_before=${ids[0]}`);
    expect(past.body).not.toContain('No runs yet. Pick a commit');
    expect(past.body).not.toContain('Two runs are needed to compare.');
    expect(past.body).toContain('Newest runs');
  });

  it('takes only a run of this project as the comparison base', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const projectId = await addProject(alex, SHOP.id);
    const [mine] = addRuns(world, userIdOf(world, alex), projectId, 1);
    const blake = await signIn(world.app, 'fixture-blake');
    const blakeProject = await addProject(blake, SHOP.id);
    expect((await blake.get(`/projects/${blakeProject}?compare_base=${mine}`)).status).toBe(404);
    expect((await alex.get(`/projects/${projectId}?compare_base=nope`)).status).toBe(400);
  });

  it('the project endpoint pages too, owner-scoped', async () => {
    const world = makeWorld();
    const alex = await signIn(world.app);
    const userId = userIdOf(world, alex);
    const projectId = await addProject(alex, SHOP.id);
    const ids = addRuns(world, userId, projectId, 5);

    const all: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      pages += 1;
      expect(pages).toBeLessThan(10);
      const res = await alex.get(`/api/v1/projects/${projectId}?runs_limit=2${cursor ? `&runs_before=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      const body = res.json() as { runs: { id: string }[]; nextRunsBefore: string | null };
      all.push(...body.runs.map((r) => r.id));
      cursor = body.nextRunsBefore ?? null;
    } while (cursor !== null);
    expect(all).toEqual([...ids].reverse());

    expect((await alex.get(`/api/v1/projects/${projectId}?runs_limit=0`)).status).toBe(400);
    expect((await alex.get(`/api/v1/projects/${projectId}?runs_before=nope`)).status).toBe(400);

    const blake = await signIn(world.app, 'fixture-blake');
    const blakeProject = await addProject(blake, SHOP.id);
    const foreign = await blake.get(`/api/v1/projects/${blakeProject}?runs_before=${ids[4]}`);
    expect(foreign.json().runs).toEqual([]);
    expect(world.services.store.getPreviousRun(userIdOf(world, blake), ids[4]!)).toBeNull();
  });
});

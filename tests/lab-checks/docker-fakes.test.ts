import { describe, expect, it } from 'vitest';
import { PROBE_PASS_LINE, stateDocker } from './docker-fakes.ts';

const opts = { timeoutMs: 1000 };
const labels = ['--label', 'bug-finder-lab=1', '--label', 'bug-finder-worker=owner', '--label', 'bug-finder-job=0123456789ab'];

describe('stateDocker lifecycle fake', () => {
  it('tracks separate app and probe IDs, labels, names, and probe lifecycle', async () => {
    const docker = stateDocker();
    const app = (await docker.run(['run', '-d', '--name', 'job-app', ...labels, 'image'], opts)).stdout.trim();
    const probe = (await docker.run(['create', '--name', 'job-probe', ...labels, 'image'], opts)).stdout.trim();
    expect(app).toMatch(/^[0-9a-f]{64}$/);
    expect(probe).toMatch(/^[0-9a-f]{64}$/);
    expect(probe).not.toBe(app);
    expect(docker.containers.get(probe)).toEqual({ 'bug-finder-lab': '1', 'bug-finder-worker': 'owner', 'bug-finder-job': '0123456789ab' });
    const format = '{{.Id}} {{index .Config.Labels "bug-finder-lab"}} {{index .Config.Labels "bug-finder-worker"}} {{index .Config.Labels "bug-finder-job"}} {{.Name}} {{.Config.Image}} {{json .Config.Cmd}}';
    expect((await docker.run(['inspect', '--format', format, probe], opts)).stdout).toBe(`${probe} 1 owner 0123456789ab /job-probe image []\n`);
    expect((await docker.run(['start', probe], opts)).stdout).toBe(`${probe}\n`);
    expect((await docker.run(['wait', 'job-probe'], opts)).stdout).toBe('0\n');
    expect((await docker.run(['logs', probe], opts)).stdout).toBe(`${PROBE_PASS_LINE}\n`);
    expect((await docker.run(['wait', app], opts)).stdout).toBe('93\n');
    expect((await docker.run(['kill', '--signal', 'USR2', app], opts)).stdout).toBe(`${app}\n`);
    expect((await docker.run(['kill', 'unknown'], opts)).code).not.toBe(0);
    const listing = await docker.run(['ps', '-a', '--no-trunc', '--filter', 'label=bug-finder-job=0123456789ab', '--filter', 'label=bug-finder-lab=1', '--format', '{{.ID}} {{.Label "bug-finder-worker"}}'], opts);
    expect(listing.stdout).toBe(`${app} owner\n${probe} owner\n`);
    await docker.run(['rm', '-f', 'job-probe'], opts);
    expect(docker.containers.has(probe)).toBe(false);
    expect(docker.containers.has(app)).toBe(true);
    expect((await docker.run(['logs', probe], opts)).code).not.toBe(0);
  });
});

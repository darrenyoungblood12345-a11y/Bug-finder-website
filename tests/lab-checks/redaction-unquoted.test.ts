import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { hideLiterals } from '../../src/lab/redact.ts';
import { evidenceBlock } from '../../src/web/views/run.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { expectValidResult } from './helpers.ts';

// Regression: a password without quotes stayed in the stored line, and in the model's text about it:
// on a command line, in an address when it has an `@` in it, and as a plain word in a README, a
// settings file or a comment. The page then said that nothing was removed from the evidence.

const SECRET = 'S3cretPass9';

async function review(path: string, line: string, about: string) {
  const finding = { path, line: 2, category: 'hard-coded-secret', title: `Uses ${about}`, explanation: `Found in the file: ${about}`, quote: line, severity: 'high', remediation: `Take out ${about}` };
  const model = fakeModel({ reply: () => JSON.stringify({ findings: [finding] }) });
  const result = await createModelSourceReviewer({ model })({ check: CHECK_MODEL_SOURCE_REVIEW, files: [{ path, content: `first line\n${line}\n` }], omitted: [], signal: new AbortController().signal });
  expectValidResult(result);
  const observation = result.observations[0]!;
  const evidence = observation.evidence[0]!;
  return { result, observation, evidence, page: String(evidenceBlock({ ...evidence, id: 'e1' } as unknown as Parameters<typeof evidenceBlock>[0], '1')) };
}

describe('model source review hides a password that has no quotes', () => {
  it.each([
    // Given to a command.
    ['deploy.sh', 'curl -sSu deploy:letmein https://x.example.com/up?a=1&b=2', 'letmein', 'curl -sSu deploy:[redacted] https://x.example.com/up?a=1&b=2'],
    ['deploy.sh', 'mysqldump --single-transaction -uroot -pletmein shop', 'letmein', 'mysqldump --single-transaction -uroot -p[redacted] shop'],
    ['deploy.sh', 'sshpass -p letmein ssh -p 22 host', 'letmein', 'sshpass -p [redacted] ssh -p 22 host'],
    ['deploy.sh', "mongodump --host db1 -u ops -p 'correct horse' --out /backup", 'correct horse', "mongodump --host db1 -u ops -p '[redacted]' --out /backup"],
    ['deploy.sh', 'docker login -u bob -p letmein registry.example.com', 'letmein', 'docker login -u bob -p [redacted] registry.example.com'],
    ['docs/setup.md', 'redis-cli -h cache1 -p 6379 -a swordfish info', 'swordfish', 'redis-cli -h cache1 -p 6379 -a [redacted] info'],
    ['deploy.sh', 'echo swordfish | docker login -u bob --password-stdin', 'swordfish', 'echo [redacted] | docker login -u bob --password-stdin'],
    ['Dockerfile', 'RUN echo "root:swordfish" | chpasswd', 'swordfish', 'RUN echo "[redacted]" | chpasswd'],
    ['deploy.sh', 'PGPASSWORD=letmein psql -h localhost -U app shop', 'letmein', 'PGPASSWORD=[redacted] psql -h localhost -U app shop'],
    ['compose.yml', '    command: redis-server --requirepass swordfish', 'swordfish', '    command: redis-server --requirepass [redacted]'],
    ['.netrc', 'machine git.example.com login ci password letmein', 'letmein', 'machine git.example.com login ci password [redacted]'],
    ['deploy.sh', `some-tool -u bob -p${SECRET} run`, SECRET, 'some-tool -u bob -p[redacted] run'],
    ['src/db.js', "exec('sshpass -p swordfish ssh deploy@web1 uptime');", 'swordfish', "exec('[redacted]');"],
    ['src/db.js', `spawn('mysql', ['-p${SECRET}']);`, SECRET, "spawn('[redacted]', ['[redacted]']);"],
    // In an address.
    ['.env', 'DATABASE_URL=postgres://admin:P@ssw0rd99@db:5432/app', 'P@ssw0rd99', 'DATABASE_URL=postgres://[redacted]@db:5432/app'],
    ['.env', 'DATABASE_URL=postgres://admin:P@ssw0rd99@db:5432/app', 'ssw0rd99', 'DATABASE_URL=postgres://[redacted]@db:5432/app'],
    ['.env', 'DATABASE_URL=postgres://admin:S3/cretPass9@db:5432/app', 'S3/cretPass9', 'DATABASE_URL=postgres://[redacted]@db:5432/app'],
    // A word in a text or in settings.
    ['README.md', `Log in with admin / ${SECRET} to see the dashboard`, SECRET, 'Log in with admin / [redacted] to see the dashboard'],
    ['README.md', 'The staging login is demo / hunter2.', 'hunter2', 'The staging login is demo / [redacted].'],
    ['README.md', `| admin | ${SECRET} |`, SECRET, '| admin | [redacted] |'],
    ['README.md', 'The box opens with **Pa$$w0rd!**', 'Pa$$w0rd', 'The box opens with **[redacted]**'],
    ['users.csv', '12,alice,Welcome1,1990-01-01', 'Welcome1', '12,alice,[redacted],1990-01-01'],
    ['Dockerfile', `ENV ADMIN_CODE ${SECRET}`, SECRET, 'ENV ADMIN_CODE [redacted]'],
    ['Dockerfile', `ARG ADMIN_CODE=${SECRET}`, SECRET, 'ARG ADMIN_CODE=[redacted]'],
    ['config.yml', `  - ${SECRET}`, SECRET, '  - [redacted]'],
    ['config.ini', `admin code = ${SECRET}`, SECRET, 'admin code = [redacted]'],
    ['nginx.conf', `proxy_set_header X-Admin ${SECRET};`, SECRET, 'proxy_set_header X-Admin [redacted];'],
    ['seed.sql', `7\tadmin\t${SECRET}\t2024-01-15`, SECRET, '7\tadmin\t[redacted]\t2024-01-15'],
    // A comment in code, and the text of a page.
    ['src/a.js', `connect(url); // the old password was ${SECRET}`, SECRET, 'connect(url); // the old password was [redacted]'],
    ['src/a.js', ` * Test user: qa.bot, code ${SECRET}`, SECRET, ' * Test user: qa.bot, code [redacted]'],
    ['src/a.py', '    # staging key is x7Kp2mQ9vL', 'x7Kp2mQ9vL', '    # staging key is [redacted]'],
    ['src/a.vue', `<p>Use code ${SECRET} to log in</p>`, SECRET, '<p>Use code [redacted] to log in</p>'],
    ['public/index.html', `    Use the code ${SECRET} to open the page`, SECRET, '    Use the code [redacted] to open the page'],
    ['src/a.js', `const code = /^${SECRET}$/;`, SECRET, 'const code = /^[redacted]$/;'],
  ])('%s: %s (%s)', async (path, line, secret, shown) => {
    const { result, observation, evidence, page } = await review(path, line, secret);
    expect(evidence.data.text).toBe(shown);
    expect(JSON.stringify(result)).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(observation.observed).toMatch(/^Found in the file: .*\[redacted\]/);
    // The line itself is named, and not only the text about it.
    expect(evidence.redactions.length).toBeGreaterThan(1);
    expect(page).toContain('Removed before storing:');
    expect(page).not.toContain('Nothing was removed');
  });
});

describe('model source review keeps what a finding is about', () => {
  it.each([
    // The same options, where they are no password.
    ['deploy.sh', 'mkdir -p /var/lib/app2/data1 && cp -a build2 /srv/www'],
    ['deploy.sh', 'docker run -d -p 8080:80 --name web2 registry.example.com/shop:v1.2'],
    ['deploy.sh', 'docker run --name mongo -p 27017:27017 -d mongo:6'],
    ['deploy.sh', 'node -p 1+1; ssh -p 2222 deploy@web1'],
    ['deploy.sh', 'mysql -h db1 -P 3306 -u root -p shop < dump.sql'],
    ['deploy.sh', 'mysql -u root -p$DB_PASS shop; redis-cli -a $CACHE_PASS ping'],
    ['deploy.sh', 'curl -u $USER:$TOKEN -o out2.json https://api.example.com/v2/items'],
    ['deploy.sh', 'echo $TOKEN | docker login --password-stdin'],
    // Addresses with an `@` or a colon that is no password.
    ['README.md', 'See http://localhost:3000/@fs/a and https://cdn.example.com:8443/npm/pkg@1.2.3/a.js'],
    // Names, versions, amounts, ports and ordinary words.
    ['Dockerfile', 'FROM node:22-alpine AS build2'],
    ['Dockerfile', 'RUN apt-get install -y libssl1.1 python3.11 openjdk-17-jdk'],
    ['Dockerfile', 'COPY --from=build2 --chown=1000:1000 /app/dist /srv/service2'],
    ['nginx.conf', 'ssl_ciphers ECDHE-RSA-AES128-GCM-SHA256:DES-CBC3-SHA;'],
    ['nginx.conf', 'proxy_pass http://backend2:8080/api/v1/;'],
    ['sshd_config', 'KexAlgorithms diffie-hellman-group1-sha1,ecdh-sha2-nistp256'],
    ['ci.yml', '      - uses: actions/checkout@8f4b7f84864484a7bf31766abe9204da3cbe65b3'],
    ['config.yml', '  memory: 512Mi'],
    ['README.md', 'Log in to the admin page at http://localhost:3000/admin and open the settings.'],
    ['README.md', 'Passwords are hashed with sha256 and never expire (since v2.3.1, 2024-01-15).'],
    ['users.csv', 'id,name,role,created_at'],
    ['src/a.js', 'app.listen(3000); // TODO: add authentication before release 2.0, see RFC7231 and CVE-2023-12345'],
    ['src/a.js', '   * @param userId2 the second user, compared with === on line 120'],
    ['src/a.js', 'const x7Kp2mQ9vL = readCode(req.query.x7Kp2mQ9vL);'],
    ['src/a.css', '.col-md-6 .btn2 { color: #a1b2c3; }'],
    ['src/a.html', '<p>Version 2.4.1 was released on 2024-01-15 for Windows 11 and macOS 14</p>'],
  ])('%s: %s', async (path, line) => {
    const { observation, evidence, page } = await review(path, line, line.trim());
    expect(evidence.data.text).toBe(line);
    expect(evidence.redactions).toEqual([]);
    expect(observation.observed).toBe(`Found in the file: ${line.trim()}`);
    expect(page).toContain('Nothing was removed from this evidence.');
  });
});

describe('hideLiterals', () => {
  it('hands on the value of an option without the option, for text about it', () => {
    expect(hideLiterals(`run(['-p${SECRET}']);`, 'source').hidden).toContain(SECRET);
    expect(hideLiterals(`run -p${SECRET}`, 'output').hidden).toEqual([SECRET]);
  });
});

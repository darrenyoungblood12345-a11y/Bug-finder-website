import { describe, expect, it } from 'vitest';
import { CHECK_MODEL_SOURCE_REVIEW } from '../../src/checks/catalog.ts';
import { createModelSourceReviewer } from '../../src/lab/checks/model-source-review.ts';
import { hideLiterals, linesInsideComments } from '../../src/lab/redact.ts';
import { evidenceBlock } from '../../src/web/views/run.ts';
import { fakeModel } from '../assistant/helpers.ts';
import { expectValidResult } from './helpers.ts';

// Regression: a password without quotes stayed in the stored line, and in the model's text about it:
// on a command line, in an address when it has an `@` in it, and as a plain word in a README, a
// settings file or a comment. The page then said that nothing was removed from the evidence.

const SECRET = 'S3cretPass9';

async function review(path: string, line: string, about: string, content = `first line\n${line}\n`) {
  const finding = { path, line: content.split('\n').indexOf(line) + 1, category: 'hard-coded-secret', title: `Uses ${about}`, explanation: `Found in the file: ${about}`, quote: line, severity: 'high', remediation: `Take out ${about}` };
  const model = fakeModel({ reply: () => JSON.stringify({ findings: [finding] }) });
  const result = await createModelSourceReviewer({ model })({ check: CHECK_MODEL_SOURCE_REVIEW, files: [{ path, content }], omitted: [], signal: new AbortController().signal });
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

describe('model source review reads comments and the text of a page in code as text', () => {
  it.each([
    // A line in a comment, with the marks code is made of.
    ['src/a.js', '/*\n', `   Default login: admin / ${SECRET} (change before release)`, '\n*/\nstart();', '   Default login: admin / [redacted] (change before release)'],
    ['src/a.c', '/*\n * x\n', `   user=admin; pass=${SECRET};`, '\n */', '   user=admin; pass=[redacted];'],
    ['src/a.py', '"""\n', `    admin / ${SECRET} (old)`, '\n"""\n', '    admin / [redacted] (old)'],
    ['public/index.html', '<!--\n', `  pw = ${SECRET};`, '\n-->', '  pw = [redacted];'],
    ['src/settings.py', 'import os\n', `#DB_PASSWORD=${SECRET}`, '\n', '#DB_PASSWORD=[redacted]'],
    ['src/settings.py', 'import os\n', `#admin ${SECRET}`, '\n', '#admin [redacted]'],
    ['contract.sol', 'contract A {\n', `  // deployer code ${SECRET}`, '\n}', '  // deployer code [redacted]'],
    // The text of a page.
    ['public/index.html', '<div>\n', `  Demo login: demo / ${SECRET}<br>`, '\n</div>', '  Demo login: demo / [redacted]<br>'],
    ['public/index.html', '<div>\n', `  Demo login: demo / ${SECRET} (read only)`, '\n</div>', '  Demo login: demo / [redacted] (read only)'],
    ['public/index.html', '<div>\n', `  Login: demo@example.com / ${SECRET}`, '\n</div>', '  Login: [redacted email] / [redacted]'],
    ['public/index.html', '<div>\n', `<p>Demo login: demo / ${SECRET}<br/>`, '\n</div>', '<p>Demo login: demo / [redacted]<br/>'],
    ['public/index.html', '<ul>\n', `<li>Demo login: demo / ${SECRET}`, '\n</ul>', '<li>Demo login: demo / [redacted]'],
    ['src/a.jsx', 'return (\n', `<p>Log in as {name} with ${SECRET}</p>`, '\n)', '<p>Log in as {name} with [redacted]</p>'],
    // A row of a database dump, whose other fields can hold anything.
    ['dump.sql', 'COPY users FROM stdin;\n', `7\tadmin\t${SECRET}\t{"theme":"dark"}`, '\n', '7\tadmin\t[redacted]\t{"[redacted]":"[redacted]"}'],
    ['dump.sql', 'COPY users FROM stdin;\n', `7\tadmin\t${SECRET}\tBob (old)`, '\n', '7\tadmin\t[redacted]\tBob (old)'],
  ])('%s: %s%s', async (path, before, line, after, shown) => {
    const { result, evidence } = await review(path, line, SECRET, `${before}${line}${after}`);
    expect(evidence.data.text).toBe(shown);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(evidence.redactions).toContain(`${shown.split('[redacted]').length - 1} other value${shown.split('[redacted]').length > 2 ? 's' : ''} in the line that may be private`);
  });

  it('finds the lines that begin inside a comment, but not after a mark in a quoted text or one that never ends', () => {
    const inside = (text: string) => [...linesInsideComments(text.split('\n'))];
    expect(inside('a();\n/* one\ntwo\nthree */ b();\nc();')).toEqual([3, 4]);
    expect(inside('/* a */ b(); /* c\nd */\ne();')).toEqual([2]);
    expect(inside("glob('src/**/*.ts');\na();\n/* b */")).toEqual([]);
    expect(inside('// see http://localhost/*\na();\n/* b */')).toEqual([]);
    expect(inside('const marks = /[/*]/;\na();')).toEqual([]);
  });
});

describe('model source review hides a password on a later line of a command', () => {
  it.each([
    ['docker login \\\n  -u bob \\\n', '  -p hunter2 \\', '\n  registry.example.com', 'hunter2', '  -p [redacted] \\'],
    ['mysql -h db1 \\\n', '  -u root -pletmein shop', '', 'letmein', '  -u root -p[redacted] shop'],
    ['RUN curl \\\n', '  -u ci:tiger1 \\', '\n  https://x.example.com', 'tiger1', '  -u ci:[redacted] \\'],
  ])('%s%s', async (before, line, after, secret, shown) => {
    const { result, evidence } = await review('deploy.sh', line, secret, `${before}${line}${after}`);
    expect(evidence.data.text).toBe(shown);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(evidence.redactions[0]).toBe('1 password in a command or a setting');
  });

  it.each([
    ['docker run -d \\\n  --name mongo \\\n', '  -p 27017:27017 \\'],
    ['docker login registry.example.com\n', 'mkdir -p letmein'],
  ])('%s%s stays', async (before, line) => {
    const { evidence } = await review('deploy.sh', line, 'x', `${before}${line}\n`);
    expect(evidence.data.text).toBe(line);
    expect(evidence.redactions).toEqual([]);
  });
});

describe('model source review says what it took out of the text of the model alone', () => {
  it.each([
    ['anyone can run mysql -uroot -proot against this port', 'anyone can run mysql -uroot -p[redacted] against this port'],
    ['curl -u admin:admin http://localhost:6379 works', 'curl -u admin:[redacted] http://localhost:6379 works'],
  ])('%s', async (about, shown) => {
    const { observation, evidence, page } = await review('compose.yml', '      - "6379:6379"', about);
    expect(observation.observed).toBe(`Found in the file: ${shown}`);
    expect(evidence.redactions).toEqual(["secret-like values in the model's text about this line"]);
    expect(page).not.toContain('Nothing was removed');
  });
});

describe('model source review keeps what a finding is about', () => {
  it.each([
    // Variables of a shell, and patterns.
    ['deploy.sh', 'rsync -avz --delete ./dist/ $user@$host:/var/www/app'],
    ['deploy.sh', 'ssh -o StrictHostKeyChecking=no $deploy_user@$server1 uptime'],
    ['deploy.sh', 'scp build.tar.gz deploy@$server:/srv/app'],
    ['deploy.sh', 'mysql -h$host -u$user -p$pass shop'],
    ['.gitlab-ci.yml', '    - /^release-.*$/'],
    ['nginx.conf', '    location ~ ^/v2/users/.*$ { deny all; }'],
    // Versions, ciphers and hash functions.
    ['go.mod', '\tgolang.org/x/crypto v0.0.0-20190308221718-c2843e01d9a2'],
    ['nginx.conf', 'ssl_ciphers ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:DHE-RSA-CAMELLIA256-SHA;'],
    ['config.properties', 'jasypt.encryptor.algorithm=PBEWithMD5AndDES'],
    ['contract.sol', '    bytes32 hash = keccak256(abi.encodePacked(msg.sender, amount));'],
    ['a.lua', 'local sig = ngx.md5(ngx.var.arg_user1id)'],
    ['a.ex', '  :crypto.hash(:md5, password) |> Base.encode16()'],
    ['src/a.py', 'from hashlib import blake2b, md5'],
    ['src/a.py', 'from Crypto.Cipher import ChaCha20_Poly1305, DES3'],
    ['src/a.js', 'const h = md5(pw); // weaker than HMACSHA256, keccak256 or sha512crypt'],
    ['README.md', 'Upgrade to v14.2.0-canary.12 to fix GHSA-p6mc-m468-83gw'],
    // Code that only looks a little like a text.
    ['src/a.ts', 'export function parseRFC9457Error<C extends string>(value: C): void {'],
    ['src/a.py', 'if line0withend != line0withoutend: # We really have a line end'],
    ['src/a.c', '#define HTTP2_MAX_FRAME4K 4096'],
    // Settings and options that a sentence is about.
    ['redis.conf', '# requirepass is not set, so any client can connect'],
    ['redis.conf', '# The requirepass directive is not compatible with the aclfile option'],
    ['README.md', 'The flag docker login -p is deprecated, and sshpass -p shows the password to other users.'],
    ['deploy.sh', 'docker run -d --network mongo -p 27017-27019:27017-27019 mongo:4'],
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

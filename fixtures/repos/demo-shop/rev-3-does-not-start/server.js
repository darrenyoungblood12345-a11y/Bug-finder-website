'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function loadSettings() {
  const file = path.join(__dirname, 'config', 'settings.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`Cannot start: could not read config/settings.json (${err.code || err.message})`);
    process.exit(1);
  }
}

const settings = loadSettings();

const PORT = Number(process.env.PORT) || settings.port || 8080;
const USER = process.env.LAB_SYNTHETIC_USER || '';
const PASSWORD = process.env.LAB_SYNTHETIC_PASSWORD || '';

const sessions = new Map();

const loginPage = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Demo Shop</title></head>
  <body>
    <h1>Demo Shop</h1>
    <form method="post" action="/login">
      <label>Username <input name="username" autocomplete="username"></label>
      <label>Password <input name="password" type="password" autocomplete="current-password"></label>
      <button type="submit">Sign in</button>
    </form>
  </body>
</html>
`;

function sameText(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function readSession(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === 'sid') {
      const id = rest.join('=');
      if (sessions.has(id)) return sessions.get(id);
    }
  }
  return null;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(loginPage);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/login') {
    let body;
    try {
      body = await readBody(req, 4096);
    } catch {
      res.writeHead(413);
      res.end();
      return;
    }
    const form = new URLSearchParams(body);
    const username = form.get('username') || '';
    const password = form.get('password') || '';
    if (USER && PASSWORD && sameText(username, USER) && sameText(password, PASSWORD)) {
      const id = crypto.randomBytes(32).toString('base64url');
      sessions.set(id, { username });
      res.writeHead(302, {
        Location: '/account',
        'Set-Cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Lax`,
      });
      res.end();
      return;
    }
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Sign-in failed.\n');
    return;
  }

  if (req.method === 'GET' && url.pathname === '/account') {
    const session = readSession(req);
    if (!session) {
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Signed in as ${session.username}.\n`);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found.\n');
});

server.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log(`Demo Shop listening on port ${PORT}`);
});

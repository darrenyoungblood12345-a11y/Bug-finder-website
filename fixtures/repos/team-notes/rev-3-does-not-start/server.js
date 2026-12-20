'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

function loadNoteStore() {
  try {
    return require('./lib/note-store').createNoteStore();
  } catch (err) {
    console.error(`Cannot start: could not load lib/note-store.js (${err.code || err.message})`);
    process.exit(1);
  }
}

const PORT = Number(process.env.PORT) || 8080;
const USER = process.env.LAB_SYNTHETIC_USER || '';
const PASSWORD = process.env.LAB_SYNTHETIC_PASSWORD || '';

const sessions = new Map();
const notes = loadNoteStore();

const page = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Team Notes</title></head>
  <body>
    <h1>Team Notes</h1>
    <form method="post" action="/login">
      <label>Username <input name="username" autocomplete="username"></label>
      <label>Password <input name="password" type="password" autocomplete="current-password"></label>
      <button type="submit">Sign in</button>
    </form>
    <form method="post" action="/notes">
      <label>Title <input name="title"></label>
      <label>Note <textarea name="body"></textarea></label>
      <button type="submit">Save note</button>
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
    res.end(page);
    return;
  }

  if (req.method === 'POST' && (url.pathname === '/login' || url.pathname === '/notes')) {
    let body;
    try {
      body = await readBody(req, 16 * 1024);
    } catch {
      res.writeHead(413);
      res.end();
      return;
    }
    const form = new URLSearchParams(body);

    if (url.pathname === '/login') {
      const username = form.get('username') || '';
      const password = form.get('password') || '';
      if (USER && PASSWORD && sameText(username, USER) && sameText(password, PASSWORD)) {
        const id = crypto.randomBytes(32).toString('base64url');
        sessions.set(id, { username });
        console.log(`sign-in ok for ${username}`);
        res.writeHead(302, { Location: '/', 'Set-Cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Lax` });
        res.end();
        return;
      }
      console.log('sign-in failed');
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Sign-in failed.\n');
      return;
    }

    const session = readSession(req);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Sign in first.\n');
      return;
    }
    const note = notes.add({ author: session.username, title: form.get('title') || '', body: form.get('body') || '' });
    // Log the event, never the text people typed.
    console.log('saved note', { id: note.id, titleLength: note.title.length, bodyLength: note.body.length });
    res.writeHead(303, { Location: '/' });
    res.end();
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found.\n');
});

server.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log(`Team Notes listening on port ${PORT}`);
});

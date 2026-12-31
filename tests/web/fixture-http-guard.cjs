'use strict';
// Test-only instrumentation. This is not an OS network sandbox: native code can bypass it.
const fs = require('node:fs');
const net = require('node:net');
const cp = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns');
const { syncBuiltinESMExports } = require('node:module');
const audit = process.env.FIXTURE_AUDIT;
if (!audit) throw new Error('fixture audit path missing');
fs.appendFileSync(audit, JSON.stringify({ type: 'start', pid: process.pid }) + '\n', { mode: 0o600 });
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let options = args[0];
  // net.connect normalizes its overloads into an internal [options, callback] pair.
  if (Array.isArray(options)) options = options[0];
  if (typeof options === 'number') options = { port: options, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
  if (typeof options === 'string') throw new Error('fixture guard: socket path forbidden');
  // Numeric literals only: a caller-provided lookup can redirect localhost anywhere.
  if (!options || !['127.0.0.1', '::1'].includes(options.host)) {
    fs.appendFileSync(audit, JSON.stringify({ type: 'blocked', pid: process.pid }) + '\n');
    throw new Error('fixture guard: non-loopback connection forbidden');
  }
  fs.appendFileSync(audit, JSON.stringify({ type: 'loopback', pid: process.pid }) + '\n');
  return connect.apply(this, args);
};
// Fixture runs have no reason to send datagrams or do independent DNS queries.
const deny = () => {
  fs.appendFileSync(audit, JSON.stringify({ type: 'blocked', pid: process.pid }) + '\n');
  throw new Error('fixture guard: network operation forbidden');
};
for (const name of ['send', 'connect']) dgram.Socket.prototype[name] = deny;
for (const name of Object.keys(dns)) {
  if (name.startsWith('resolve') || name === 'reverse') dns[name] = deny;
}
const lookup = dns.lookup;
dns.lookup = function (name, ...args) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(name)) return deny();
  return lookup.call(this, name, ...args);
};
const spawn = cp.spawn;
cp.spawn = function (command, args, options) {
  // The fixture executor should only launch Node fixture servers. Do not permit an
  // uninstrumented subprocess to silently escape the guard.
  if (command !== process.execPath || !Array.isArray(args) || args.at(-1) !== 'server.js' || !options?.env?.LAB_SYNTHETIC_PASSWORD) {
    throw new Error('fixture guard: unexpected subprocess');
  }
  fs.appendFileSync(process.env.FIXTURE_SECRETS, options.env.LAB_SYNTHETIC_PASSWORD + '\n', { mode: 0o600 });
  options = { ...options, env: { ...options.env, FIXTURE_AUDIT: audit, FIXTURE_SECRETS: process.env.FIXTURE_SECRETS, NODE_OPTIONS: `--require=${__filename}` } };
  const child = spawn.call(this, command, args, options);
  fs.appendFileSync(audit, JSON.stringify({ type: 'spawn', pid: child.pid }) + '\n');
  return child;
};
for (const name of ['exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
  cp[name] = () => { throw new Error('fixture guard: unexpected subprocess'); };
}
syncBuiltinESMExports();

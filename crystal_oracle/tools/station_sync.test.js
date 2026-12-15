const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const path = require('node:path');

// Run the handlers without sockets, real configuration or counter files.
function load(file, env, mocks = {}) {
  const files = new Map();
  const fs = {
    existsSync: () => false, mkdirSync() {},
    readFileSync(name) {
      if (!files.has(name)) throw Object.assign(new Error(), { code: 'ENOENT' });
      return files.get(name);
    },
    writeFileSync(name, text) { files.set(name, text); },
    renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
  };
  const ctx = {
    module: {}, __dirname: path.dirname(file), process: { env, uptime: () => 1 },
    URL, Buffer, AbortSignal, setInterval() {},
    require: id => ({ fs, path, crypto: require('crypto'), readline: { createInterface: () => new EventEmitter() }, ...mocks })[id] || {},
    fetch: mocks.fetch,
  };
  require('vm').runInNewContext(require('fs').readFileSync(path.join(__dirname, file), 'utf8'), ctx);
  return ctx.module.exports;
}

test('station sends the token without exposing it in the displayed address', async () => {
  const { link } = await import('../station/js/link.js');
  let opened;
  const original = global.WebSocket;
  global.WebSocket = class { constructor(url) { opened = String(url); } };
  try {
    link.begin('reader', 1, 'fixture');
    assert.equal(opened, 'ws://reader:81/?token=fixture');
    assert.equal(link.url(), 'ws://reader:81/');
  } finally { link.disconnect(); global.WebSocket = original; }
});

test('fake plinth gates status and upgrade', () => {
  const server = new EventEmitter();
  server.listen = () => {};
  load('../station/fake_plinth.js', { LINK_TOKEN: 'fixture' }, {
    http: { createServer(fn) { server.on('request', fn); return server; } },
  });
  for (const url of ['/', '/?token=fixtureX', '/?token=fixture']) {
    const req = { method: 'GET', url, headers: { upgrade: 'websocket', 'sec-websocket-key': 'test' } };
    const ok = url === '/?token=fixture';
    server.emit('request', req, { writeHead(code) { assert.equal(code, ok ? 200 : 403); }, end() {} });
    let upgraded = false;
    server.emit('upgrade', req, { write(s) { if (String(s).includes('101 Switching')) upgraded = true; }, destroy() {}, setNoDelay() {}, on() {} });
    assert.equal(upgraded, ok);
  }
});

function request(handler, method, url, body = '', headers = {}) {
  return new Promise(resolve => {
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method, url, headers });
    handler(req, { setHeader() {}, writeHead(code) { this.code = code; }, end(text) { resolve({ code: this.code, text }); } });
  });
}

test('station only pushes selected totals when configured', async () => {
  const calls = [];
  const mocks = { async fetch(url, options) { calls.push(options); return { ok: true }; } };
  const tonight = { year: 2027, moonPoints: 8, moonFull: false };
  const savedAt = '2027-10-31T22:00:00Z';
  for (const env of [{}, { BEACON_URL: 'https://example.invalid/api/beacon/station', BEACON_TOKEN: 'fixture' }]) {
    const { handler } = load('../station/server.js', env, mocks);
    const r = await request(handler, 'PUT', '/api/state', JSON.stringify({ savedAt, tonight: { ...tonight, tier: [] } }));
    assert.equal(r.code, 200);
    assert.equal(calls.length, env.BEACON_URL ? 1 : 0);
  }
  assert.equal(calls[0].headers.Authorization, 'Bearer fixture');
  assert.deepEqual(JSON.parse(calls[0].body), { savedAt, tonight });
});

test('Beacon accepts authenticated Halloween totals and reports freshness', async () => {
  const year = Number(new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: 'America/Chicago' }).format(new Date()));
  const savedAt = year + '-10-31T23:00:00Z';
  const post = (handler, authorization, when = savedAt, moonPoints = 9) => request(handler, 'POST', '/api/beacon/station',
    JSON.stringify({ savedAt: when, tonight: { year, moonPoints, moonFull: true } }), { authorization });
  const auth = 'Bearer fixture';
  assert.ok((await post(load('../../site/server.js', {}).handler, auth)).code >= 400);
  const { handler } = load('../../site/server.js', { BEACON_TOKEN: 'fixture' });
  assert.equal((await post(handler, 'Bearer wrong')).code, 403);
  assert.equal((await post(handler, auth, year + '-11-01T12:00:00Z')).code, 400);
  assert.equal((await post(handler, auth)).code, 200);
  await post(handler, auth, year + '-10-31T22:00:00Z', 3);
  const view = JSON.parse((await request(handler, 'GET', '/api/beacon')).text);
  assert.equal(view.travelers, 9);
  assert.equal(view.porchLit, true);
  assert.equal(view.stationUpdatedAt, savedAt);
});

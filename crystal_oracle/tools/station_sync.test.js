const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const path = require('node:path');

// Run the handlers without sockets, real configuration or counter files.
function load(file, env, mocks = {}) {
  const files = mocks.files instanceof Map ? mocks.files : new Map(mocks.files);   // pass a Map to see what was written
  const fs = {
    existsSync: () => false, mkdirSync() {},
    readFile(name, encoding, done) { done(null, files.get(name) || '{}'); },
    readFileSync(name) {
      if (!files.has(name)) throw Object.assign(new Error(), { code: 'ENOENT' });
      return files.get(name);
    },
    writeFileSync(name, text) { files.set(name, text); },
    appendFileSync(name, text) { files.set(name, (files.get(name) || '') + text); },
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
    opened = '';
    link.connect('other');
    assert.equal(opened, 'ws://reader:81/?token=fixture');
    link.begin('other', 1, 'second');
    assert.equal(opened, 'ws://other:81/?token=second');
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

const year = Number(new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: 'America/Chicago' }).format(new Date()));
const sync = { BEACON_URL: 'https://example.invalid/api/beacon/station', BEACON_TOKEN: 'fixture', STATION_TOKEN: 'local' };
const live = { ...sync, BEACON_LIVE_YEAR: String(year) };
const headers = { authorization: 'Basic ' + Buffer.from('station:local').toString('base64'), 'content-type': 'application/json' };
const tonight = { year, moonPoints: 8, moonFull: false };
const savedAt = year + '-11-01T02:00:00Z'; // still Halloween in Chicago

test('synced state requires station credentials and JSON for both write methods', async () => {
  const calls = [];
  const mocks = { async fetch(url, options) { calls.push(options); return { ok: true }; } };
  const { handler } = load('../station/server.js', sync, mocks);
  const body = JSON.stringify({ savedAt, tonight });
  assert.equal((await request(handler, 'GET', '/')).code, 401);
  for (const method of ['PUT', 'POST']) {
    for (const authorization of ['', 'Bearer fixture', 'Basic wrong']) {
      assert.equal((await request(handler, method, '/api/state', body, { ...headers, authorization })).code, 401);
    }
    assert.equal((await request(handler, method, '/api/state', body, { authorization: headers.authorization })).code, 415);
  }
  const missing = load('../station/server.js', { ...sync, STATION_TOKEN: '' }, mocks);
  assert.equal((await request(missing.handler, 'PUT', '/api/state', body, headers)).code, 503);
  assert.equal(calls.length, 0);
  assert.equal(String((await request(handler, 'GET', '/api/state', '', headers)).text), '{}');
});

test('synced station guards the log endpoint like the state endpoint', async () => {
  const files = [];
  const { handler } = load('../station/server.js', sync, { files });
  const body = JSON.stringify({ file: 'visits_2026.csv', line: 'x' });
  for (const authorization of ['', 'Bearer fixture', 'Basic wrong']) {
    assert.equal((await request(handler, 'POST', '/api/log', body, { ...headers, authorization })).code, 401);
  }
  assert.equal((await request(handler, 'POST', '/api/log', body, { authorization: headers.authorization })).code, 415);
  assert.equal((await request(handler, 'POST', '/api/log', body, headers)).code, 200);
  // an unsynced station (rehearsal on the LAN) keeps working without a login
  assert.equal((await request(load('../station/server.js', {}).handler, 'POST', '/api/log', body)).code, 200);
});

test('state and logs go to STATION_STATE_DIR / STATION_LOG_DIR when set', async () => {
  const dir = path.resolve('isolated');
  const store = new Map();
  const { handler } = load('../station/server.js', { STATION_STATE_DIR: path.join(dir, 's'), STATION_LOG_DIR: path.join(dir, 'l') }, { files: store });
  const state = JSON.stringify({ savedAt, tonight });
  assert.equal((await request(handler, 'PUT', '/api/state', state)).code, 200);
  assert.equal((await request(handler, 'POST', '/api/log', JSON.stringify({ file: 'events.log', line: 'hello' }))).code, 200);
  assert.deepEqual([...store.keys()].sort(), [path.join(dir, 'l', 'events.log'), path.join(dir, 's', 'state.json')]);
  assert.equal(store.get(path.join(dir, 's', 'state.json')), state);
  assert.equal(store.get(path.join(dir, 'l', 'events.log')), 'hello\n');
});

test('station rejects invalid state before saving', async () => {
  const { handler } = load('../station/server.js', {});
  for (const body of ['null', '[]', 'false', ...[{ moonPoints: -1 }, { moonPoints: 65536 }, { moonPoints: 1.5 },
    { moonFull: 1 }, { year: '2027' }].map(fields => JSON.stringify({ savedAt, tonight: { ...tonight, ...fields } }))]) {
    assert.equal((await request(handler, 'POST', '/api/state', body)).code, 400);
  }
});

test('Halloween fill, finale and reset stay local until this season goes live', async () => {
  const calls = [];
  for (const env of [sync, { ...sync, BEACON_LIVE_YEAR: String(year - 1) }]) {
    const { handler } = load('../station/server.js', env, { async fetch() { calls.push(1); return { ok: true }; } });
    for (const [moonPoints, moonFull] of [[500, false], [500, true], [0, false]]) {
      const body = JSON.stringify({ savedAt, tonight: { year, moonPoints, moonFull } });
      assert.equal((await request(handler, 'PUT', '/api/state', body, headers)).code, 200);
      assert.equal(String((await request(handler, 'GET', '/api/state', '', headers)).text), body);
    }
  }
  assert.equal(calls.length, 0);
});

test('off-season and wrong-year saves stay local', async () => {
  const calls = [];
  const { handler } = load('../station/server.js', live, { async fetch() { calls.push(1); return { ok: true }; } });
  for (const [y, when] of [[year, year + '-11-01T06:00:00Z'], [year - 1, (year - 1) + '-10-31T22:00:00Z'], [year - 1, savedAt]]) {
    const body = JSON.stringify({ savedAt: when, tonight: { ...tonight, year: y } });
    assert.equal((await request(handler, 'POST', '/api/state', body, headers)).code, 200);
    assert.equal(String((await request(handler, 'GET', '/api/state', '', headers)).text), body);
  }
  assert.equal(calls.length, 0);
});

test('station only pushes selected totals when configured', async () => {
  const calls = [];
  const mocks = { async fetch(url, options) { calls.push(options); return { ok: true }; } };
  for (const env of [{}, live]) {
    const { handler } = load('../station/server.js', env, mocks);
    const r = await request(handler, 'PUT', '/api/state', JSON.stringify({ savedAt, tonight: { ...tonight, tier: [] } }), env === live ? headers : {});
    assert.equal(r.code, 200);
    assert.equal(calls.length, env.BEACON_URL ? 1 : 0);
  }
  assert.equal(calls[0].headers.Authorization, 'Bearer fixture');
  assert.deepEqual(JSON.parse(calls[0].body), { savedAt, tonight });
});

test('Beacon accepts authenticated Halloween totals and reports freshness', async () => {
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

test('synced Beacon ignores local rehearsal files', async () => {
  const file = path.join('../../crystal_oracle/station/state/state.json');
  const body = moonPoints => JSON.stringify({ savedAt, tonight: { year, moonPoints, moonFull: true } });
  const { handler } = load('../../site/server.js', { BEACON_TOKEN: 'fixture' }, { files: [[file, body(500)]] });
  const view = JSON.parse((await request(handler, 'GET', '/api/beacon')).text);
  assert.equal(view.travelers, 0);
  assert.equal(view.porchLit, false);
});

test('Beacon enforces the station counter limit', async () => {
  const { handler } = load('../../site/server.js', { BEACON_TOKEN: 'fixture' });
  const body = moonPoints => JSON.stringify({ savedAt, tonight: { ...tonight, moonPoints } });
  const post = n => request(handler, 'POST', '/api/beacon/station', body(n), { authorization: 'Bearer fixture' });
  assert.equal((await post(65536)).code, 400);
  assert.equal((await post(65535)).code, 200);
  assert.equal(JSON.parse((await request(handler, 'GET', '/api/beacon')).text).travelers, 65535);
});

test('a save from before a season reset is refused, also while the state file cannot be read', async () => {
  const file = path.resolve('../station', 'state', 'state.json');
  const put = resetId => request(handler, 'PUT', '/api/state', JSON.stringify({ savedAt, tonight, resetId }));
  const wiped = JSON.stringify({ tonight, resetId: 'season-2' });
  const files = new Map([[file, wiped]]);
  let broken = '';
  const fs = { existsSync: () => false, mkdirSync() {}, writeFileSync: (f, t) => files.set(f, t), renameSync(a, b) { files.set(b, files.get(a)); files.delete(a); },
    readFileSync(f) { const code = broken || (files.has(f) ? '' : 'ENOENT'); if (code) throw Object.assign(new Error(code), { code }); return files.get(f); } };
  const { handler } = load('../station/server.js', {}, { fs });
  for (broken of ['EBUSY', 'EIO', 'EACCES']) for (const id of ['season-1', 'season-2']) assert.equal((await put(id)).code, 500);
  broken = '';
  assert.equal((await put('season-1')).code, 409);
  files.set(file, '\uFEFF' + wiped);                                 // the wipe written by a tool that adds a BOM
  assert.equal((await put('season-1')).code, 409);
  assert.deepEqual([...files], [[file, '\uFEFF' + wiped]]);          // nothing written so far
  assert.equal((await put('season-2')).code, 200);
  files.set(file, '');                                               // cut off by a power failure: the next save mends it
  assert.equal((await put('season-2')).code, 200);
  assert.equal(JSON.parse(files.get(file)).resetId, 'season-2');
});

test('an empty asset or a disk error ends that answer, not the server', async t => {
  const http = require('node:http'), fs = require('node:fs'), os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-assets-'));
  fs.writeFileSync(path.join(dir, 'empty.wav'), '');
  fs.writeFileSync(path.join(dir, 'bad.wav'), 'x'.repeat(100));
  fs.writeFileSync(path.join(dir, 'good.wav'), 'sound');
  const was = process.env.STATION_ASSETS;
  process.env.STATION_ASSETS = dir;
  const file = require.resolve('../station/server.js');
  delete require.cache[file];
  const server = http.createServer(require(file).handler).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); delete require.cache[file];
    if (was === undefined) delete process.env.STATION_ASSETS; else process.env.STATION_ASSETS = was;
  });
  await new Promise(r => server.once('listening', r));
  const get = (name, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/oracle/${name}`, { headers });
  for (const headers of [{}, { Range: 'bytes=0-1' }]) {
    const r = await get('empty.wav', headers);
    assert.equal(r.status, 200);
    assert.equal((await r.arrayBuffer()).byteLength, 0);
  }
  const real = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (name, opt) => (/bad/.test(name)
    ? new Readable({ read() { this.destroy(new Error('disk gone')); } }) : real(name, opt)));
  await assert.rejects(get('bad.wav').then(r => r.arrayBuffer()));
  const r = await get('good.wav', { Range: 'bytes=1-2' });          // still serving
  assert.equal(r.status, 206);
  assert.equal(await r.text(), 'ou');
});

test('the log endpoint says whose fault it is: 400 a bad line, 409 an archived year, 500 the disk', async () => {
  const post = (mocks, body) => request(load('../station/server.js', {}, mocks).handler, 'POST', '/api/log', body);
  const line = JSON.stringify({ file: 'visits_2026.csv', line: 'x' });
  for (const body of ['not json', 'null', '{}', JSON.stringify({ file: '../x.log', line: 'x' })]) assert.equal((await post({}, body)).code, 400);
  const disk = { path, existsSync: () => false, mkdirSync() {}, appendFileSync() { throw new Error('ENOSPC'); } };
  assert.equal((await post({ fs: disk }, line)).code, 500);
  assert.equal((await post({ fs: { ...disk, existsSync: p => /_halloween_2026$/.test(p) } }, line)).code, 409);
});

test('a state file that cannot be read is an error, only a missing one is an empty state', async () => {
  const get = code => request(load('../station/server.js', {}, { fs: { existsSync: () => false, readFile: (f, enc, done) => done(Object.assign(new Error(code), { code })) } }).handler, 'GET', '/api/state');
  assert.equal((await get('EBUSY')).code, 500);
  const missing = await get('ENOENT');
  assert.equal(missing.code, 200);
  assert.equal(String(missing.text), '{}');
});

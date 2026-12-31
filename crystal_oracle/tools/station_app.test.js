// station_app.test.js - the station app's browser modules (station/js) in node, with a pretend page,
// clock and plinth socket. Offline: node --test tools/station_app.test.js
const run = require('node:test');
const assert = require('node:assert/strict');

const test = (name, fn) => run(name, { timeout: 10000 }, fn);

// ---------------------------------------------------------------- a pretend browser
const tick = () => new Promise(r => setImmediate(r));
const realInterval = global.setInterval;
global.setInterval = (...a) => { const t = realInterval(...a); t.unref(); return t; };   // module timers must not keep node alive
let clock = 1000;                                   // performance.now() of the page
performance.now = () => clock;
class Store { constructor() { this.m = new Map(); } getItem(k) { return this.m.has(k) ? this.m.get(k) : null; } setItem(k, v) { this.m.set(k, String(v)); } removeItem(k) { this.m.delete(k); } }
global.localStorage = new Store();
class El {
  constructor(tag = '') { this.tag = tag; this.kids = []; this.on = {}; this.attrs = {}; this.style = {}; this.dataset = {}; this.classList = { add() {}, remove() {} }; }
  append(...k) { this.kids.push(...k); for (const e of k) if (e instanceof El) e.parentElement = this; }
  replaceChildren(...k) { this.kids = []; this.append(...k); }
  addEventListener(type, fn) { this.on[type] = fn; }
  setAttribute(k, v) { this.attrs[k] = v; }
  querySelector(sel) { return this.all().find(e => `#${e.attrs.id}` === sel) || null; }
  querySelectorAll() { return []; }
  get text() { return this.kids.map(k => (k instanceof El ? k.text : String(k))).join(''); }
  all() { return this.kids.filter(k => k instanceof El).flatMap(k => [k, ...k.all()]); }
}
global.document = { body: new El('body'), createElement: tag => new El(tag), querySelector: () => null };
global.window = {};
let server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });   // what fetch() answers
const fetched = [];
global.fetch = async (url, opt = {}) => { fetched.push({ url: String(url), body: opt.body }); return server(String(url), opt); };
const sockets = [];
global.WebSocket = class {
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
  open() { this.readyState = 1; this.onopen(); }
  send(b) { this.sent.push(new Uint8Array(b)); }
  close() { this.readyState = 3; }
  say(bytes) { this.onmessage({ data: Uint8Array.from(bytes).buffer }); }
};

// ---------------------------------------------------------------- plinth packets (crystal_link.h)
const head = type => [0x43, 0x4F, 1, type, 0, 0, 1, 0];
const hello = tagPresent => [...head(0x01), 1, 0, tagPresent ? 1 : 0, 2, 130, 0, 0, 0, 0, 0];
const uidOf = n => [4, n, n, n, n, n, n, 0, 0, 0];
const uidBytes = n => uidOf(n).slice(0, 7).join();
function placed(n, pages = {}) {
  const p = new Uint8Array(37 * 4); p.set([0xE1, 0x10, 0x12, 0], 0); p.set([3, 0, 0xFE, 0], 4);
  for (const [pg, d] of Object.entries(pages)) p.set(d, (pg - 3) * 4);
  return [...head(0x02), ...uidOf(n), 7, 1, 0, 0x44, ...p, 50, 0];
}
const removed = n => [...head(0x03), ...uidOf(n), 7];
const writeReqs = sock => sock.sent.filter(b => b[3] === 0x82);
const result = (req, status = 0) => [...head(0x04), req[19], req[20], status, 0, req[21]];

let S, link, service, sim, sock;
const drain = () => { const out = []; for (let ev; (ev = link.poll());) out.push(ev); return out; };
run.before(async () => {
  S = await import('../station/js/settings.js');
  ({ link } = await import('../station/js/link.js'));
  ({ service, sim } = await import('../station/js/service.js'));
  link.begin('plinth', 1, 'fixture');
  sock = sockets.at(-1); sock.open(); sock.say(hello(false)); drain();
});
run.after(() => link.disconnect());

// ---------------------------------------------------------------- host menu
const menu = () => document.body.kids.at(-1);
const button = label => { const b = menu().all().find(e => e.tag === 'button' && e.text === label); assert.ok(b, `button "${label}"`); return b; };
const click = label => button(label).on.click();
const pump = ms => new Promise(r => setTimeout(r, ms));   // the menu reads the link every 100 ms (a real timer)
const OURS = colour => ({ 16: [0x53, 0x4B, 3, 1], 17: [0, colour, 0, 0], 18: [55, 1, 0x80, 1] });

test('host menu: every part of a Format goes to the crystal it was started on', async () => {
  const open = service.run();
  click('Crystals');
  const full = Object.fromEntries(Array.from({ length: 36 }, (_, i) => [i + 4, [1, 2, 3, 4]]));   // every page used: two parts
  sock.say(placed(1, full)); await pump(150);
  sock.sent.length = 0;
  click('Format'); click('Tap again to confirm');
  const [first] = writeReqs(sock);
  assert.equal(first.slice(8, 15).join(), uidBytes(1));
  sock.say(removed(1)); sock.say(placed(2)); await pump(150);      // swapped between the two parts
  sock.say(result(first)); await pump(150);
  const parts = writeReqs(sock).filter(b => b[19] !== first[19]);
  assert.ok(parts.length >= 1);
  assert.deepEqual([...new Set(parts.map(b => b.slice(8, 15).join()))], [uidBytes(1)]);
  sock.say(result(parts[0], 2)); await pump(150);                  // the plinth: wrong tag
  assert.match(menu().text, /Format failed: wrong_tag/);
  sock.sent.length = 0;
  click('Provision'); await tick();                                // the crystal on the reader now is not "stale"
  assert.equal(writeReqs(sock)[0].slice(8, 15).join(), uidBytes(2));
  sock.say(result(writeReqs(sock)[0])); await pump(150);
  sock.say(removed(2)); await pump(150);
  click('Close'); await open; drain();
});

test('host menu: a Format confirmation is for the crystal it was asked for, never the next one', async () => {
  const open = service.run();
  click('Crystals');
  const confirming = () => /Tap again to confirm/.test(menu().text);
  const swaps = [() => sock.say(placed(2, OURS(1))),                                  // swapped, the lift was never heard
    () => { sock.say(removed(1)); sock.say(placed(2, OURS(1))); }, () => sock.say(removed(1))];
  for (const swap of swaps) {
    sock.say(placed(1)); await pump(150);
    click('Format'); assert.ok(confirming());
    sock.sent.length = 0;
    swap(); await pump(150);
    assert.equal(confirming(), false);
    assert.equal(writeReqs(sock).length, 0);
    sock.say(removed(2)); sock.say(removed(1)); await pump(150);
  }
  click('Format'); sock.say(placed(2, OURS(1))); await pump(150);                     // asked for with nothing on the reader
  assert.equal(confirming(), false);
  click('Format'); click('Tap again to confirm'); await tick();                       // asked again: this crystal
  assert.equal(writeReqs(sock)[0].slice(8, 15).join(), uidBytes(2));
  sock.say(result(writeReqs(sock)[0])); await pump(150);
  for (const b of writeReqs(sock).slice(1)) { sock.say(result(b)); await pump(150); }
  sock.say(removed(2)); await pump(150);
  click('Close'); await open; drain();
});

test('host menu: batch mode does not survive closing the menu or leaving the tab', async () => {
  for (const leave of ['Close', 'Reader']) {
    let open = service.run();
    click('Crystals'); click('Start batch');
    assert.match(menu().text, /BATCH ON/);
    click(leave);
    if (leave === 'Close') { await open; open = service.run(); }
    click('Crystals');
    assert.doesNotMatch(menu().text, /BATCH ON/);
    sock.sent.length = 0;
    sock.say(placed(3)); await pump(150);
    assert.equal(writeReqs(sock).length, 0);                       // set down, not provisioned
    sock.say(removed(3)); await pump(150);
    click('Close'); await open; drain();
  }
});

// ---------------------------------------------------------------- the plinth link
test('a plinth that went silent has no crystal on it: taps bless again', () => {
  sock.say(hello(true)); sock.say(placed(5)); drain();
  assert.equal(link.tagPresent(), true);
  clock += 4000; drain();                                          // power cut, crystal still on the stone
  assert.equal(link.online(), false);
  assert.equal(link.tagPresent(), false);
  sock.say(hello(true));                                           // back, and the crystal never moved
  assert.equal(link.tagPresent(), true);
  sock.say(removed(5)); drain();
  assert.equal(link.tagPresent(), false);
});

test('host menu: a practice crystal left on the reader goes when the menu closes', async () => {
  for (const wait of [150, 0]) {                                   // read by the menu, or closed at once
    const open = service.run();
    click('Crystals'); click('Sim blank');
    if (wait) await pump(wait);
    assert.equal(link.tagPresent(), true);
    click('Close'); await open;
    assert.equal(link.tagPresent(), false);
    assert.deepEqual(drain().filter(ev => ev.type === 'Placed'), []);   // the show never plays it
  }
});

test('a socket the plinth never closed is given up and opened again', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wait = ms => { for (let i = 0; i < ms; i += 500) { clock += 500; t.mock.timers.tick(500); link.poll(); } };
  const n = sockets.length;
  sock.say(hello(false));
  wait(5000);
  assert.equal(sockets.length, n);                                 // a short silence is left alone
  wait(2500);
  assert.equal(sock.readyState, 3);
  assert.equal(sockets.length, n + 1);
  wait(9000);
  assert.equal(sockets.length, n + 1);                             // a connection attempt gets its full time ...
  wait(5000);
  assert.equal(sockets.length, n + 2);                             // ... then the next one, after a pause
  sock.onclose();                                                  // the first socket's late goodbye changes nothing
  sock = sockets.at(-1); sock.open(); sock.say(hello(false));
  wait(1000); sock.say(hello(false));
  assert.equal(link.state(), 'open');
  assert.equal(link.online(), true);
  assert.equal(sockets.length, n + 2);
  drain();
});

// ---------------------------------------------------------------- the show, on a pretend canvas and a fast clock
const anything = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 1 : k === 'width' ? 1 : anything()), set: () => true, apply: () => anything() });
let stone = null;                                                    // what the plinth says is on it (null: say nothing)
async function playShow(during) {
  const { show } = await import('../station/js/show.js');
  El.prototype.getContext = () => anything();
  stone = false;
  global.requestAnimationFrame = fn => setImmediate(() => { clock += 50; if (stone !== null) sock.say(hello(stone)); fn(); });
  const idle = async () => { for (let i = 0; i < 20000; i++) { await tick(); const s = show.state(); if (s.seq === null && s.mode <= 1 && !s.hasNext) return; } assert.fail('the show did not come back to attract'); };
  show.begin(new El('canvas'));
  const running = show.start();
  try { await during({ show, idle }); } finally { show.stop(); await running; stone = null; drain(); }
}

test('a simulated crystal pushed aside by a real one does not keep the tap blessings off', async () => {
  S.loadConfig('[station]\nevent_year = 2027'); await S.loadCounters();
  await playShow(async ({ show, idle }) => {
    await idle();
    show.simulate(sim.blankImage());
    sock.say(placed(6)); stone = true;                               // both in one frame: only the real one plays
    for (let i = 0; i < 20 && !show.state().seq; i++) await tick();
    assert.equal(show.state().seq, 'awaken');
    await idle();
    assert.equal(S.counters.visits, 1);
    sock.say(removed(6)); stone = false; await tick(); await tick();
    assert.equal(link.tagPresent(), false);
    show.simulate(sim.blankImage()); await tick(); await idle();     // one that does play goes as before
    assert.equal(link.tagPresent(), false);
    assert.equal(S.counters.visits, 1);
  });
  localStorage.m.clear();
});

test('simulated crystals neither hurry the next real visitor nor join their group', async () => {
  const oracle = await import('../station/js/oracle.js');
  S.loadConfig('[station]\nevent_year = 2027'); await S.loadCounters();
  await playShow(async ({ show, idle }) => {
    await idle();
    clock += 10 * 60 * 1000;                                         // whoever was here before is long gone
    for (let i = 0; i < 3; i++) { show.simulate(sim.oursImage({ visits: 0, colour: 1 })); await tick(); await idle(); }
    assert.equal(oracle.rush(clock), false, 'three in a row are a rush only for the simulated ones');
    assert.equal(oracle.groupSize(clock), 0);
    sock.say(placed(11)); stone = true;
    for (let i = 0; i < 20 && !show.state().seq; i++) await tick();
    await idle();
    assert.equal(oracle.groupSize(clock), 1, 'the real one starts a group of its own');
    sock.say(removed(11)); stone = false; await tick(); await tick(); await idle();
    show.simulate(sim.oursImage({ visits: 0, colour: 1 })); await tick(); await idle();
    assert.equal(oracle.groupSize(clock), 1, 'and a simulated one after it does not join');
  });
  localStorage.m.clear();
});

test('the bowl icon shows although its line can not be played', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../station/js/show.js'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('function bowlVisible('), code = src.slice(at, src.indexOf('\n}\n', at) + 2);
  const step = { bowlTier: 1, bowlPart: 1, bowlAt: 9000, bowlFallback: 2000 };
  const seen = (t, run) => new Function('s_step', 's_run', 'NO_PART', code + 'return bowlVisible(' + t + ');')(step, run, 0xFF);
  assert.equal(seen(3000, { lastStarted: 0, allDone: true }), true, 'no line: from the time it would have started');
  assert.equal(seen(1000, { lastStarted: 0, allDone: true }), false);
  assert.equal(seen(3000, { lastStarted: 0, allDone: false }), false, 'the line before it is still running');
  assert.equal(seen(1000, { lastStarted: 1, allDone: false }), true, 'with the line, when it starts');
  const from = src.indexOf('function stepFinished('), end = src.slice(from, src.indexOf('\n}\n', from) + 2);
  const done = (t, lastStarted) => new Function('s_step', 's_run', 's_bowlFirstT', 'const NO_PART = 255, VOICE_TAIL_MS = 250, BOWL_ALONE_MS = 1200;' + end + 'return stepFinished(' + t + ');')(
    { maxMs: 9000, minMs: 2000, bowlPart: 1, bowlFallback: 2000 }, { allDone: true, doneAt: 5000, lastStarted }, 5000);
  assert.deepEqual([done(5300, 0), done(6200, 0), done(5300, 1)], [false, true, true], 'and stays long enough to be seen');
});

test('without a year the meter stands still and never plays its finale', async () => {
  const visit = async (ini, uids) => {
    localStorage.m.clear();
    S.loadConfig(ini); await S.loadCounters();
    await playShow(async ({ idle }) => {
      await idle();
      for (const n of uids) {
        sock.say(placed(n)); stone = true; await tick(); await tick(); await idle();
        sock.say(removed(n)); stone = false; await tick(); await tick(); await idle();
      }
    });
    return [S.counters.moonPoints, S.counters.moonFull];
  };
  assert.deepEqual(await visit('[story]\nmoon_goal = 2', [7, 8, 9]), [0, false]);
  assert.equal(S.counters.visits, 3);                                // still known while the page is open: the prize pacing uses it
  assert.deepEqual(await visit('[station]\nevent_year = 2027\n[story]\nmoon_goal = 2', [7, 8, 9]), [3, true]);
  S.loadConfig('[story]\nmoon_goal = 50'); localStorage.m.clear();
});

// ---------------------------------------------------------------- the logs
test('a log line the server refuses for good does not hold back the lines behind it', async () => {
  const { vlog } = await import('../station/js/vlog.js');
  const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
  const saved = [];
  let status = 503;
  server = (url, opt) => {
    if (url !== '/api/log') return { ok: true, status: 200, json: async () => ({}) };
    const { file, line } = JSON.parse(opt.body);
    const code = status !== 200 ? status : /visits_2026/.test(file) ? 409 : 200;
    if (code === 200) saved.push(`${file}: ${line}`);
    return { ok: code === 200, status: code };
  };
  const crystal = { uidLen: 7, anonId: 0xABCD, kind: 3, visits: 1 };
  vlog.begin(2026); vlog.visit('return', crystal, null, 'ok'); vlog.event('after the visit');
  await settle();
  assert.equal(vlog.pending() >= 3, true);                          // a server in trouble: everything waits
  for (status of [401, 200]) { vlog.event(`retry ${status}`); await settle(); }
  assert.equal(vlog.pending(), 0);
  assert.equal(vlog.refused(), 1);
  assert.ok(saved.some(l => /after the visit/.test(l)));
  assert.ok(saved.some(l => /^events\.log: .*visits_2026\.csv refused \(409\).*0000abcd,return/.test(l)));   // not lost
  assert.ok(vlog.recent().some(l => /refused \(409\)/.test(l)));    // and shown in the host menu
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

// ---------------------------------------------------------------- voice lines
test('a voice line still loading when a newer one starts is never played', async () => {
  const { media } = await import('../station/js/media.js');
  const { audio } = await import('../station/js/audio.js');
  const node = () => ({ connect: n => n, gain: { setTargetAtTime() {} } });
  const started = [], waiting = {};
  global.window.AudioContext = class {
    constructor() { this.state = 'running'; this.currentTime = 0; }
    createGain() { return node(); }
    createAnalyser() { return node(); }
    createBufferSource() { return { ...node(), start() { if (this.buffer.name) started.push(this.buffer.name); }, stop() {} }; }
    async decodeAudioData(b) { if (!b.byteLength) throw new Error('not a WAV'); return { duration: 2, name: Buffer.from(b).toString() }; }
  };
  server = url => (url === '/api/index' ? { ok: true, json: async () => ({ assetsOk: true, voice: ['old.wav', 'new.wav', 'late.wav'] }) }
    : { ok: true, status: 200, arrayBuffer: () => new Promise(r => { waiting[url.split('/').pop()] = () => r(Uint8Array.from(Buffer.from(url.split('/').pop())).buffer); }) });
  await media.load();
  assert.equal(audio._build(), true);
  const voice = n => audio.voice(`/oracle/voice/${n}.wav`);
  const old = voice('old'); await tick();
  const newer = voice('new'); await tick();
  waiting['new.wav']();
  assert.equal(await newer, 2000);
  waiting['old.wav']();
  assert.equal(await old, 0);
  assert.equal(audio.voiceBusy(), true);
  const late = voice('late'); await tick();
  audio.voiceStop();                                               // the step was skipped
  waiting['late.wav']();
  assert.equal(await late, 0);
  assert.deepEqual(started, ['new.wav']);
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

// ---------------------------------------------------------------- nightly review 2026-12-31
const showFn = name => { const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../station/js/show.js'), 'utf8').replace(/\r\n/g, '\n'); const at = src.indexOf(`function ${name}(`); assert.ok(at > 0, name); return src.slice(at, src.indexOf('\n}\n', at) + 2); };

test('a chest award that could not be sent is tried again, and else the grown-up is asked', async () => {
  const { vlog } = await import('../station/js/vlog.js'), { media } = await import('../station/js/media.js'), { audio } = await import('../station/js/audio.js'), chime = audio.chime; audio.chime = () => {};
  server = url => (url === '/api/index' ? { ok: true, json: async () => ({ assetsOk: true, voice: ['chest_empty_1.wav'] }) } : { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => Uint8Array.from([1]).buffer });
  await media.load();
  const real = link.chest, visit = async (n, sends) => {
    localStorage.m.clear(); S.loadConfig('[station]\nevent_year = 2027\nchests = yes'); await S.loadCounters();
    let asked = 0, out = 0;
    link.chest = () => { const ok = sends(++asked); if (ok) out++; return ok; };
    const from = vlog.recent().length ? vlog.recent().at(-1) : '';
    try { await playShow(async ({ idle }) => { await idle(); sock.say(placed(n)); stone = true; await tick(); await tick(); await idle(); sock.say(removed(n)); stone = false; await tick(); await tick(); await idle(); }); } finally { link.chest = real; }
    const all = vlog.recent(); return { asked, out, said: all.slice(all.lastIndexOf(from) + 1).filter(l => /award not sent - chest_empty/.test(l)).length };
  };
  const never = await visit(21, () => false), later = await visit(22, k => k > 3), once = await visit(23, () => true);
  assert.deepEqual([never.out, never.said], [0, 1]);
  assert.deepEqual([later.out, later.said], [1, 0]);
  assert.deepEqual(once, { asked: 1, out: 1, said: 0 });
  audio.chime = chime;
  S.loadConfig('[story]\nmoon_goal = 50'); localStorage.m.clear();
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

test('a blessing never promises a chest, whatever recordings are missing', () => {
  const run = (cards, award) => new Function('cards', 'award', `const cfg = { chests: true }, CHEST_NONE = 'chest_none', cue = { BOWL_KEY: ['common'] }, s_seq = {}, s_w = { capChestNone: 'Ask', bowlName: ['Bowl'], chestName: ['Chest'] }, voiceExists = g => cards.includes(g), clampTier = t => t, said = [];
    const addVoice = (st, g) => said.push(g) - 1, st = { bowlTier: -1, maxMs: 9000, caption: 'Blessed' }; ${showFn('addBowlPart')} addBowlPart(st, 0, 0, 500, award); if (st.tick) { st.tick(499); st.was = st.caption; st.tick(500); } return { said, tier: st.bowlTier, was: st.was, caption: st.caption };`)(cards, award);
  assert.deepEqual(run(['chest_common', 'bowl_common'], false), { said: [], tier: -1, was: 'Blessed', caption: 'Ask' });
  assert.deepEqual(run(['chest_common', 'chest_none'], false).said, ['chest_none']);
  assert.deepEqual(run(['chest_common'], true).said, ['chest_common']);
});

test('a card with only the second chapter plays it', () => {
  const avail = (files, on) => new Function('files', 'on', `let s_chapterAvail, s_musicFile, s_musicFullFile; const MUSIC_PATH = '', MUSIC_FULL_PATH = '', cfg = {}, cue = { CHAPTER: 'chapter' }, toffee = { load() {}, on: () => on }, voiceExists = id => files.includes(id), media = { exists: () => false, findVisual: () => ({ kind: 'none' }) };
    ${showFn('chapterPrefix')} ${showFn('refreshMediaFacts')} refreshMediaFacts(); return s_chapterAvail;`)(files, on);
  assert.deepEqual([avail(['chapter2_a'], true), avail(['chapter2_a'], false), avail(['chapter_b'], false), avail([], true)], [true, false, true, false]);
});

test('a line waits for its picture: it starts when the clip is there, not over the scene before', async () => {
  const { media } = await import('../station/js/media.js'), { audio } = await import('../station/js/audio.js');
  let release, asked = false; const at = [], real = [audio.voice, audio.voiceLoad, audio.chime];
  server = url => (url === '/api/index' ? { ok: true, json: async () => ({ assetsOk: true, voice: ['nocrystal_1.wav'], clips: ['nocrystal_1.omj'] }) }
    : /nocrystal_1\.omj/.test(url) ? { ok: true, status: 200, arrayBuffer: () => { asked = true; return new Promise(r => { release = () => r(new ArrayBuffer(4)); }); } } : { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(4) });
  await media.load();
  audio.chime = () => {}; audio.voiceLoad = async () => true; audio.voice = async p => { at.push(p); return 1000; };
  try {
    S.loadConfig('');
    await playShow(async ({ show, idle }) => {
      await idle(); show.simulate(sim.foreignImage());
      for (let i = 0; i < 400 && !asked; i++) await tick();
      if (asked) { assert.deepEqual(at.filter(p => /nocrystal/.test(p)), []); release(); }
      await idle();
    });
  } finally { [audio.voice, audio.voiceLoad, audio.chime] = real; }
  assert.ok(asked, 'the clip was asked for'); assert.equal(at.filter(p => /nocrystal/.test(p)).length, 1);
  S.loadConfig('[story]\nmoon_goal = 50'); localStorage.m.clear();
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

// ---------------------------------------------------------------- the card's index comes at the second try
test('captions are asked for after the index that had to be fetched again', async () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../station/js/main.js'), 'utf8');
  const code = src.slice(src.indexOf('async function fetchText'), src.indexOf('function setStatus')) + src.slice(src.indexOf('async function boot()'), src.indexOf('  S.loadConfig(configTxt);')) + 'return [configTxt, captionsTxt]; }\nreturn boot();';
  let tries = 0;
  const media = { async load() { await null; tries++; }, indexOk: () => tries > 1, hasConfig: () => tries > 1, hasCaptions: () => tries > 1 };
  const got = await new Function('media', 'fetch', 'setStatus', 'setTimeout', code)(media, async p => ({ ok: true, text: async () => 'text of ' + p }), () => {}, f => f());
  assert.deepEqual(got, ['text of /oracle/config.ini', 'text of /oracle/captions.ini']);
});

// ---------------------------------------------------------------- config.ini did not load
test('without a year from config.ini or the menu nothing is written, cleared or counted', async t => {
  const token = await import('../station/js/token.js');
  const { vlog } = await import('../station/js/vlog.js');
  const STATE = { station: { crystals: 58, awakened: 40 }, tonight: { year: 2027, visits: 30, moonPoints: 12 }, savedAt: '2027-10-31T20:00:00.000Z' };
  server = url => ({ ok: true, status: 200, json: async () => (url === '/api/state' ? STATE : {}) });
  const boot = async ini => { localStorage.m.delete('station.state'); S.loadConfig(ini); await S.loadCounters(); };
  const img = { uid: Uint8Array.from([4, 1, 1, 1, 1, 1, 1, 0, 0, 0]), uidLen: 7, readOk: true, sak: 0, pages: Uint8Array.from(placed(1, { ...OURS(1), 19: [77, 2, 0x80, 1] }).slice(22, 22 + 148)) };
  const writes = () => [token.buildClearYearWrites(img, S.visitYear(), 2026).writes.length,
    token.buildVisitWrites(token.parse({ ...img, pages: new Uint8Array(148) }, S.visitYear(), 2026), S.visitYear(), 2026, 50, 1, 0, 1, 'x.y').length];

  for (const ini of ['', '[odds]\nrare_pct = 10', '[station]\nevent_year = 2024', '[station]\nevent_year = soon', '[station]\nevent_year = 2026-2027', '[station]\nevent_year = 2026.5']) {
    await boot(ini);
    assert.equal(S.yearKnown(), false, JSON.stringify(ini));
    assert.deepEqual(writes(), [0, 0]);                              // 2026's visit stays on the crystal
    assert.equal(token.parse(img, S.visitYear(), 2026).history.length, 2);
    assert.equal(S.counters.visits, 0);
    assert.equal(S.counters.stationCrystals, 58);
    S.saveCounters();
    assert.equal(localStorage.getItem('station.state'), null);       // tonight's real numbers are not overwritten
  }
  fetched.length = 0;
  vlog.begin(0); vlog.visit('awaken', { uidLen: 0, kind: 2, visits: 0 }, null, 'nowrite'); await tick();
  assert.equal(fetched.some(f => /visits_/.test(f.body)), false);
  const open = service.run();
  assert.match(menu().text, /year not known/);
  click('Close'); await open;

  await boot('[station]\nevent_year = 2027');
  assert.equal(S.yearKnown(), true);
  assert.equal(S.visitYear(), 2027);
  assert.equal(S.counters.visits, 30);
  assert.ok(writes().every(n => n > 0));
  // 2026-12-28: a garbled year on the card does not confirm the menu's when the server is away
  localStorage.setItem('station.cfgOverrides', '{"station.event_year":"2026"}');
  const online = server; server = () => { throw new Error('offline'); };
  await boot('[station]\nevent_year = 2026-2027');
  assert.deepEqual([S.yearKnown(), S.yearDoubt()], [false, '2026']);
  await boot('[station]\nevent_year = 2026');
  assert.equal(S.yearKnown(), true);
  server = online;
  localStorage.setItem('station.cfgOverrides', '{"station.event_year":"2027"}');   // set in the host menu: known without the file
  await boot('');
  assert.equal(S.visitYear(), 2027);
  assert.equal(S.configLoaded(), false);
  localStorage.m.clear(); drain();
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

test('host menu: a new event year waits for the reload, so crystals and counters change together', async () => {
  S.loadConfig('[station]\nevent_year = 2027'); await S.loadCounters();
  const open = service.run();
  click('Sound & mode');
  const field = () => menu().all().find(e => e.tag === 'input' && e.attrs.min === 2026);
  const set = value => field().on.change({ target: { value } });
  for (const bad of ['', '2025', '2038', '27.5']) { set(bad); assert.match(menu().text, /must be 2026 to 2037/); }
  assert.equal(S.configOverrides()['station.event_year'], undefined);
  set('2028');
  assert.match(menu().text, /2028 saved - RELOAD/);
  assert.equal(field().attrs.value, '2028');
  assert.equal(S.visitYear(), 2027);
  click('Close'); await open;
  S.loadConfig('[station]\nevent_year = 2027');                      // the reload
  assert.equal(S.visitYear(), 2028);
  localStorage.m.clear(); drain();
});

test('a menu year that differs from the card writes nothing while the server cannot say if the season was reset', async () => {
  const saved = { station: { crystals: 58, awakened: 40 }, tonight: { year: 2026, visits: 30 }, resetId: 'season-2026', savedAt: '2026-11-01T02:00:00.000Z' };
  const reset = { station: { crystals: 58, awakened: 40 }, tonight: { year: 2027 }, resetId: 'season-2027', savedAt: '2027-09-01T00:00:00.000Z' };
  const boot = async (ini, answer, menuYear = '2026') => {
    localStorage.m.clear();
    localStorage.setItem('station.state', JSON.stringify(saved));
    if (menuYear) localStorage.setItem('station.cfgOverrides', JSON.stringify({ 'station.event_year': menuYear }));
    server = answer;
    S.loadConfig(ini); await S.loadCounters();
  };
  const CARD = '[station]\nevent_year = 2027';
  const down = [() => { throw new TypeError('Load failed'); }, () => ({ ok: false, status: 503 })];
  for (const answer of down) for (const ini of [CARD, '']) {
    await boot(ini, answer);
    assert.equal(S.yearKnown(), false);
    assert.equal(S.yearDoubt(), '2026');
    assert.equal(S.visitYear(), 2038);                               // no slot on a crystal
    assert.equal(S.counters.visits, 0);
    const before = localStorage.getItem('station.state');
    S.saveCounters();
    assert.equal(localStorage.getItem('station.state'), before);
  }
  const open = service.run();
  assert.match(menu().text, /2026.*not confirmed by config\.ini/);
  click('Close'); await open;
  await boot(CARD, down[0], '2027'); assert.equal(S.visitYear(), 2027);      // they agree: play on without the server
  await boot(CARD, down[0], ''); assert.equal(S.visitYear(), 2027);
  await boot(CARD, () => ({ ok: true, status: 200, json: async () => reset }));   // the reload once it answers
  assert.equal(S.visitYear(), 2027);
  assert.equal(S.yearDoubt(), '');
  await boot(CARD, () => ({ ok: true, status: 200, json: async () => saved }));   // no reset: the host's choice stands
  assert.equal(S.visitYear(), 2026);
  assert.equal(S.counters.visits, 30);
  localStorage.m.clear(); drain();
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

test('a year set in the host menu after a season reset is still there after the reload', async () => {
  const reset = { station: { crystals: 58, awakened: 40 }, tonight: { year: 2027, visits: 3 }, resetId: 'season-2027', savedAt: '2027-09-01T00:00:00.000Z' };
  server = () => ({ ok: true, status: 200, json: async () => reset });
  const reload = async () => { S.loadConfig(''); await S.loadCounters(); };        // config.ini never loads
  const old = JSON.stringify({ ...reset, station: { crystals: 99, awakened: 1 }, resetId: 'season-2026' });
  for (const browser of [null, old]) {                              // cleared, or with last season's numbers
    localStorage.m.clear();
    if (browser) localStorage.setItem('station.state', browser);
    localStorage.setItem('station.cfgOverrides', '{"station.event_year":"2026","odds.rare_pct":"99"}');
    await reload();
    assert.deepEqual(S.configOverrides(), {});                      // last season's choices go, once
    assert.equal(S.yearKnown(), false);
    assert.equal(S.setConfig('station.event_year', '2027'), true);
    for (let i = 0; i < 2; i++) {
      await reload();
      assert.equal(S.visitYear(), 2027);
      assert.equal(S.counters.visits, 3);
      assert.equal(S.counters.stationCrystals, 58);                 // never last season's copy
    }
  }
  localStorage.m.clear();
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

test('host menu: a tab left open since last season saves only the setting that was changed', async () => {
  const reset = { station: { crystals: 58, awakened: 40 }, tonight: { year: 2027 }, resetId: 'season-2027', savedAt: '2027-09-01T00:00:00.000Z' };
  const other = await import('../station/js/settings.js?tab=2');       // another tab of the same browser
  const CARD = '[station]\nevent_year = 2027';
  localStorage.m.clear();
  localStorage.setItem('station.cfgOverrides', '{"station.event_year":"2026","station.volume":"60"}');
  S.loadConfig(CARD); await S.loadCounters();                          // the old tab, before the reset
  assert.equal(S.visitYear(), 2026);
  server = () => ({ ok: true, status: 200, json: async () => reset });
  other.loadConfig(CARD); await other.loadCounters();
  other.setConfig('station.brightness', '40');
  S.setConfig('station.volume', '30');                                 // the old tab again
  other.loadConfig(CARD); await other.loadCounters();                  // the new tab is reloaded
  assert.equal(other.visitYear(), 2027);
  assert.deepEqual(other.configOverrides(), { 'station.volume': '30', 'station.brightness': '40' });
  localStorage.m.clear();
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

test('counters: blessings counted while the server was away survive a reload', async () => {
  const state = (crystals, noCrystal, time, extra) => ({ station: { crystals, awakened: 0 }, tonight: { year: 2027, noCrystal }, savedAt: `2027-10-31T${time}:00.000Z`, ...extra });
  S.loadConfig('[station]\nevent_year = 2027');
  const load = async (local, remote) => {
    localStorage.setItem('station.state', JSON.stringify(local));
    server = () => ({ ok: true, status: 200, json: async () => remote });
    await S.loadCounters();
    return S.counters.noCrystal;
  };
  assert.equal(await load(state(9, 5, '20:10'), state(9, 2, '20:00')), 5);       // offline since 20:00
  assert.equal(await load(state(9, 5, '20:10'), state(9, 0, '20:20')), 0);       // reset from another browser later
  assert.equal(await load(state(9, 5, '20:10'), state(9, 7, '20:10')), 7);       // the same save: the server
  assert.equal(await load(state(9, 5, '20:10'), state(10, 1, '20:00')), 1);      // more crystals still wins
  assert.equal(await load(state(9, 5, '20:10'), state(9, 0, '20:00', { resetId: 'season-2027' })), 0);   // a server wipe too
  localStorage.m.clear();
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

test('the plinth keeps hearing the station while the show waits for a file', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  link.disconnect(); link.connect();
  sock = sockets.at(-1); sock.open(); sock.say(hello(false)); sock.sent.length = 0;
  for (let i = 0; i < 10; i++) { clock += 500; t.mock.timers.tick(500); }        // 5 s, nobody polls
  const pings = () => sock.sent.filter(b => b[3] === 0x84).length;
  assert.ok(pings() >= 4, `${pings()} pings`);
  link.disconnect(); sock.sent.length = 0;
  clock += 5000; t.mock.timers.tick(5000);
  assert.equal(pings(), 0);
});

test('a still or sprite that failed to download is tried again after a while, a broken one is not', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { media } = await import('../station/js/media.js');
  const { ImageBitmap, createImageBitmap } = global, warn = console.warn;
  global.ImageBitmap = class {};
  global.createImageBitmap = async b => { if (!b.size) throw new Error('not an image'); return new global.ImageBitmap(); };
  console.warn = () => {};
  t.after(() => { Object.assign(global, { ImageBitmap, createImageBitmap }); console.warn = warn; server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }); });
  let up = false;
  server = url => { if (!up) throw new TypeError('Load failed'); return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(/broken/.test(url) ? 0 : 8) }; };
  const drawn = p => media.drawStill(p, { drawImage() {} }), later = async () => { for (let i = 0; i < 8; i++) await tick(); };
  const still = '/oracle/clips/late.jpg', sprite = '/oracle/sprites/late.png', broken = '/oracle/clips/broken.jpg';
  drawn(still); media.sprite(sprite); await later();
  assert.ok(media.stillFailed(still));               // the show goes on with its fallback meanwhile
  up = true;
  assert.equal(drawn(still), false); await later(); assert.equal(drawn(still), false);
  t.mock.timers.tick(10000);
  drawn(still); media.sprite(sprite); drawn(broken); await later();
  assert.ok(drawn(still)); assert.ok(media.sprite(sprite));
  t.mock.timers.tick(60000);
  assert.ok(media.stillFailed(broken));
});

test('a sound that failed to download is tried again, a broken one is not', async () => {
  const { media } = await import('../station/js/media.js');
  const { audio } = await import('../station/js/audio.js');
  let asked = 0, up = false;
  server = url => {
    if (url === '/api/index') return { ok: true, json: async () => ({ assetsOk: true, sfx: ['bell.wav', 'broken.wav'] }) };
    asked++;
    if (!up) throw new TypeError('Load failed');
    return { ok: true, status: 200, arrayBuffer: async () => (/broken/.test(url) ? new ArrayBuffer(0) : new ArrayBuffer(8)) };
  };
  await media.load();
  assert.equal(await audio.buffer('/oracle/sfx/bell.wav'), null);
  up = true;
  assert.ok(await audio.buffer('/oracle/sfx/bell.wav'));
  assert.equal(await audio.buffer('/oracle/sfx/broken.wav'), null);
  asked = 0;
  for (const f of ['bell', 'broken']) await audio.buffer(`/oracle/sfx/${f}.wav`);
  assert.equal(asked, 0);
  server = () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
});

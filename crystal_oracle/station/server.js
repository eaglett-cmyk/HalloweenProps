// Crystal Oracle STATION server - serves the station web app (the show, for an iPad or any browser)
// and the TF-card assets it plays, plus a little state/log API. Dependency-free (node >= 18).
//
//   node server.js                      -> http://<this PC>:8460/   (all interfaces, so the iPad can reach it)
//   STATION_PORT=8461 node server.js    -> another port
//   STATION_ASSETS=D:\oracle node ...   -> serve the assets from a TF card instead of ../sd_card/oracle
//   STATION_STATE_DIR / STATION_LOG_DIR -> keep counters / logs somewhere other than ./state and ./logs (tests)
//
// Routes
//   /                      the app (index.html, style.css, js/*)
//   /oracle/<...>          the card: clips/*.omj|.jpg, voice/*.wav, sfx/*.wav, music/*.wav, config.ini, captions.ini
//   /api/index             JSON listing of the card's clips / voice / sfx / music (the app's "name cache")
//   /api/state  GET/PUT    the station's counters (state/state.json), so they survive a cleared browser
//   /api/log    POST       {file, line} appended under logs/ (visits_<year>.csv, events.log)
//   /health                "ok"
//
// The app must be loaded over plain http (not https): Safari refuses a ws:// plinth from an https page.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');

const ROOT = __dirname;
// The card it serves: STATION_ASSETS, else the iPad build (tools/build_assets.py --ipad -> sd_card_ipad:
// full-colour, high-quality clips) when it exists, else the Waveshare TF card build (sd_card).
const IPAD_ASSETS = path.join(ROOT, '..', 'sd_card_ipad', 'oracle');
const ASSETS = path.resolve(process.env.STATION_ASSETS ||
  (fs.existsSync(path.join(IPAD_ASSETS, 'clips')) ? IPAD_ASSETS : path.join(ROOT, '..', 'sd_card', 'oracle')));
// STATION_STATE_DIR / STATION_LOG_DIR: where the counters and visit logs live. The tests point both
// at a temporary folder so a test run can never touch the real station's state or logs.
const STATE_DIR = path.resolve(process.env.STATION_STATE_DIR || path.join(ROOT, 'state'));
const SITE_BEACON = path.resolve(process.env.SITE_BEACON || path.join(ROOT, '..', '..', 'site', 'data', 'beacon.json'));
const WEB_MAX = 100;   // the site's cap on web sparks (site/server.js WEB_MAX)
const LOG_DIR = path.resolve(process.env.STATION_LOG_DIR || path.join(ROOT, 'logs'));
const PORT = Number(process.env.STATION_PORT || 8460);

// A synced station uses HTTP Basic (station / STATION_TOKEN). Keep BEACON_TOKEN server-side.
const { BEACON_URL, BEACON_TOKEN, STATION_TOKEN } = process.env;
const syncEnabled = BEACON_URL?.startsWith('https://') && !!BEACON_TOKEN;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.ini': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav', '.omj': 'application/octet-stream', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function send(res, code, body, type = 'text/plain; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...extra });
  res.end(buf);
}

// A file inside `root` only (no dotfiles, no escaping), with ETag / 304 and byte ranges (Safari asks for them on media).
function serveFile(req, res, root, rel, cache) {
  const file = path.normalize(path.join(root, rel));
  const r = path.relative(root, file);
  if (!r || r.startsWith('..') || path.isAbsolute(r) || r.split(path.sep).some(s => s.startsWith('.'))) { send(res, 404, 'not found'); return; }
  const type = TYPES[path.extname(file).toLowerCase()];
  if (!type) { send(res, 404, 'not found'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { send(res, 404, 'not found'); return; }
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = { 'Content-Type': type, 'ETag': etag, 'Accept-Ranges': 'bytes', 'Cache-Control': cache };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    if (!st.size) { res.writeHead(200, { ...headers, 'Content-Length': 0 }); res.end(); return; }
    let start = 0, end = st.size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : (m[1] ? st.size - 1 : st.size - 1);
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return; }
      code = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(code, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    pipeline(fs.createReadStream(file, { start, end }), res, e => {   // a disk error or a gone browser ends this answer, never the server
      if (e && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.warn(`${rel}: ${e.message}`);
    });
  });
}

function listDir(sub, exts) {
  try {
    return fs.readdirSync(path.join(ASSETS, sub)).filter(f => exts.includes(path.extname(f).toLowerCase())).sort();
  } catch { return []; }
}

function readBody(req, max = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// After rehearsals, reset tonight and set BEACON_LIVE_YEAR to the event year before restarting.
async function pushBeacon({ savedAt, tonight }) {
  if (!syncEnabled || process.env.BEACON_LIVE_YEAR !== String(tonight.year)) return;
  const { year, moonPoints, moonFull } = tonight;
  const zone = { timeZone: 'America/Chicago', year: 'numeric' };
  if (year !== Number(new Intl.DateTimeFormat('en-US', zone).format(new Date()))) return;
  const date = new Intl.DateTimeFormat('en-CA', { ...zone, month: '2-digit', day: '2-digit' });
  if (date.format(new Date(savedAt)) !== year + '-10-31') return;
  const res = await fetch(BEACON_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + BEACON_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ savedAt, tonight: { year, moonPoints, moonFull } }),
  });
  if (!res.ok) console.warn('Beacon update rejected:', res.status);
}

async function handler(req, res) {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { send(res, 400, 'bad url'); return; }
  const p = decodeURIComponent(url.pathname);

  if (p === '/health') { send(res, 200, 'ok'); return; }
  if (syncEnabled && (p === '/' || p === '/index.html' || p === '/api/state' || p === '/api/log')) {
    if (!STATION_TOKEN) { send(res, 503, 'Set STATION_TOKEN before enabling Beacon sync'); return; }
    if (req.headers.authorization !== 'Basic ' + Buffer.from('station:' + STATION_TOKEN).toString('base64')) {
      send(res, 401, 'Station login required', 'text/plain', { 'WWW-Authenticate': 'Basic realm="Station"' });
      return;
    }
  }
  if (p === '/favicon.ico' || p === '/favicon.svg') {
    send(res, 200, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M32 4 52 24 32 60 12 24Z" fill="#a78bfa"/><path d="M32 4 52 24H12Z" fill="#ddd6fe"/></svg>',
         'image/svg+xml', { 'Cache-Control': 'public, max-age=86400' });
    return;
  }

  if (p === '/api/index') {
    const assetsOk = fs.existsSync(ASSETS);
    send(res, 200, JSON.stringify({
      assets: ASSETS, assetsOk,
      clips: listDir('clips', ['.omj', '.jpg', '.jpeg']),
      voice: listDir('voice', ['.wav']), sfx: listDir('sfx', ['.wav']), music: listDir('music', ['.wav']),
      sprites: listDir('sprites', ['.png']),
      hasConfig: fs.existsSync(path.join(ASSETS, 'config.ini')), hasCaptions: fs.existsSync(path.join(ASSETS, 'captions.ini')),
      serverTime: Date.now(),
    }), 'application/json; charset=utf-8');
    return;
  }

  if (p === '/api/state') {
    const file = path.join(STATE_DIR, 'state.json');
    if (req.method === 'GET') {
      // no file yet = an empty state; one that can't be read must not look like it (the page would miss a season reset)
      fs.readFile(file, 'utf8', (err, txt) => send(res, err && err.code !== 'ENOENT' ? 500 : 200, err ? '{}' : txt, 'application/json; charset=utf-8'));
      return;
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      // Browser sign-in is automatic, so reject cross-origin form submissions too.
      if (syncEnabled && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
        send(res, 415, 'expected JSON'); return;
      }
      try {
        const body = await readBody(req);
        const incoming = JSON.parse(body);
        const t = incoming?.tonight;
        if (!t || !Number.isInteger(t.year) || t.year < 1000 || t.year > 9999 ||
            !Number.isInteger(t.moonPoints) || t.moonPoints < 0 || t.moonPoints > 0xFFFF ||
            typeof t.moonFull !== 'boolean' || typeof incoming.savedAt !== 'string' ||
            !Number.isFinite(Date.parse(incoming.savedAt))) throw new Error('invalid station state');
        // A wiped state.json carries a resetId; a page loaded before the wipe still holds the old
        // counters and must not write them back (reload it and it picks up the clean copy).
        let cur = null;
        try { cur = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }   // (a wipe written with a BOM counts too)
        catch (e) {   // no file yet or a damaged one: this save starts it. One that can't be read now may hold a wipe
          if (e.code && e.code !== 'ENOENT') { send(res, 500, JSON.stringify({ error: 'state not readable: ' + e.code }), 'application/json; charset=utf-8'); return; }
        }
        if (cur && cur.resetId && incoming.resetId !== cur.resetId) {
          send(res, 409, JSON.stringify({ error: 'state was reset - reload the page' }), 'application/json; charset=utf-8');
          return;
        }
        fs.mkdirSync(STATE_DIR, { recursive: true });
        fs.writeFileSync(file + '.tmp', body);
        fs.renameSync(file + '.tmp', file);
        pushBeacon(incoming).catch(() => console.warn('Beacon update failed'));
        send(res, 200, '{"ok":true}', 'application/json; charset=utf-8');
      } catch (e) { send(res, 400, JSON.stringify({ error: String(e.message || e) }), 'application/json; charset=utf-8'); }
      return;
    }
    res.writeHead(405, { Allow: 'GET, PUT' }); res.end(); return;
  }

  // [station] web_beacon: the website games' light for the meter. The site (..\..\site, served
  // by the VMS server on this same PC) keeps it in data/beacon.json; only {year, web} leaves here.
  if (p === '/api/web_beacon') {
    let out = { year: 0, web: 0 };
    try {
      const b = JSON.parse(fs.readFileSync(SITE_BEACON, 'utf8'));
      out = { year: b.year | 0, web: Math.max(0, Math.min(WEB_MAX, b.sparks | 0)) };
    } catch { /* no site data: nothing from the web */ }
    send(res, 200, JSON.stringify(out), 'application/json; charset=utf-8');
    return;
  }

  if (p === '/api/log' && req.method === 'POST') {
    // Same rule as /api/state: browser sign-in is automatic, so a cross-origin form must not get through.
    if (syncEnabled && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
      send(res, 415, 'expected JSON'); return;
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
      if (!/^[a-z0-9_]+\.(csv|log)$/i.test(body.file || '') || typeof body.line !== 'string') throw new Error('bad request');
    } catch (e) { send(res, 400, JSON.stringify({ error: String(e.message || e) }), 'application/json; charset=utf-8'); return; }
    try {
      const { file, line } = body;
      // a finished Halloween is archived in logs/_halloween_<year>/: never log to that year again
      const yr = /^visits_(\d{4})\.csv$/i.exec(file);
      if (yr && fs.existsSync(path.join(LOG_DIR, `_halloween_${yr[1]}`))) {
        send(res, 409, JSON.stringify({ error: `${yr[1]} is archived - set event_year to the coming Halloween` }), 'application/json; charset=utf-8');
        return;
      }
      fs.mkdirSync(LOG_DIR, { recursive: true });
      fs.appendFileSync(path.join(LOG_DIR, file), line.replace(/\r?\n?$/, '\n'));
      send(res, 200, '{"ok":true}', 'application/json; charset=utf-8');
    } catch (e) { send(res, 500, JSON.stringify({ error: String(e.message || e) }), 'application/json; charset=utf-8'); }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }

  if (p.startsWith('/oracle/')) {           // the card: big immutable-ish media, cache a day (ETag revalidates)
    serveFile(req, res, ASSETS, p.slice('/oracle/'.length), p.endsWith('.ini') ? 'no-cache' : 'public, max-age=86400');
    return;
  }
  let rel = p === '/' ? 'index.html' : p.slice(1);
  if (rel === 'server.js' || rel === 'fake_plinth.js' || rel.startsWith('state/') || rel.startsWith('logs/')) { send(res, 404, 'not found'); return; }
  serveFile(req, res, ROOT, rel, 'no-cache');
}

module.exports = { handler };

if (require.main === module) {
  http.createServer((req, res) => { handler(req, res).catch(e => { console.error(e); try { send(res, 500, 'error'); } catch {} }); })
    .listen(PORT, '0.0.0.0', () => {
      const os = require('os');
      const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
      console.log(`Crystal Oracle station: http://127.0.0.1:${PORT}/  ${ips.map(ip => `http://${ip}:${PORT}/`).join('  ')}`);
      console.log(`assets: ${ASSETS} ${fs.existsSync(ASSETS) ? '' : '(MISSING - run tools/build_assets.py or set STATION_ASSETS)'}`);
    });
}

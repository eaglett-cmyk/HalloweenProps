#!/usr/bin/env node
// station_batch_test.js - checks the Crystals tab's batch provisioning against fake_plinth.js in
// headless Chrome: start a batch with colour 2, place two blank crystals and one already-ours
// crystal, read the tally. Same plumbing as station_e2e.js.
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const STATION = path.join(__dirname, '..', 'station');
const OUT = path.join(__dirname, '.e2e');
const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
fs.mkdirSync(OUT, { recursive: true });
// ISOLATION (same as station_e2e.js): own ports, a throw-away folder for state/ and logs/, no Beacon
// sync - a run must never write visits or counters into the real station.
const STATION_PORT = Number(process.env.BATCH_STATION_PORT || 8463);
const PLINTH_PORT = Number(process.env.BATCH_PLINTH_PORT || 8183);
const TMP = fs.mkdtempSync(path.join(require('os').tmpdir(), 'station-batch-'));
const ISOLATED_ENV = { STATION_PORT: String(STATION_PORT), STATION_STATE_DIR: path.join(TMP, 'state'), STATION_LOG_DIR: path.join(TMP, 'logs'),
  BEACON_URL: '', BEACON_TOKEN: '', BEACON_LIVE_YEAR: '', STATION_TOKEN: '' };
const cleanTmp = () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} };
const log = (...a) => console.log(`${new Date().toISOString().slice(11, 23)} ${a.join(' ')}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function start(name, args, env) {
  const p = spawn(process.execPath, args, { cwd: STATION, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  p.stdout.on('data', d => String(d).trimEnd().split('\n').forEach(l => log(`[${name}] ${l}`)));
  p.stderr.on('data', d => String(d).trimEnd().split('\n').forEach(l => log(`[${name}!] ${l}`)));
  return p;
}
const getJson = url => new Promise((res, rej) => http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
// The season the station plays: its card's event_year. The fake plinth's crystals get the same one ('' = its default).
const cardYear = async () => { try { const m = /^\s*event_year\s*=\s*(\d+)/m.exec(await (await fetch(`http://127.0.0.1:${STATION_PORT}/oracle/config.ini`)).text()); return m ? m[1] : ''; } catch { return ''; } };
class CDP {
  constructor(u) { this.ws = new WebSocket(u); this.id = 0; this.pending = new Map(); this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
      else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; log('[page.EXCEPTION]', d.text, d.exception ? d.exception.description : ''); errors.push(d.text); }
      else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') { const t = m.params.args.map(a => a.value ?? a.description).join(' '); log('[page.error]', t); errors.push(t); } }; }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => this.pending.set(id, { res, rej })); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description)); return r.result.value; }
  async shot(name) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64')); log(`shot ${name}.png`); }
}
const errors = [];
(async () => {
  let cdp;
  const waitFor = async (expr, ms, what) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cdp.eval(expr).catch(() => false)) return; await sleep(250); } throw new Error(`timed out after ${ms} ms waiting for ${what}`); };
  const server = start('server', ['server.js'], ISOLATED_ENV);
  await sleep(800);
  const plinth = start('plinth', ['fake_plinth.js'], { FAKE_PLINTH_PORT: String(PLINTH_PORT), LINK_TOKEN: 'fixture', FAKE_PLINTH_YEAR: process.env.FAKE_PLINTH_YEAR || await cardYear() });
  const say = cmd => { log(`> plinth: ${cmd}`); plinth.stdin.write(cmd + '\n'); };
  await sleep(1200);
  if (plinth.exitCode !== null || server.exitCode !== null) {   // port taken: never test against whatever else answers there
    log('FAILED: the test server or fake plinth did not start (port in use? set BATCH_STATION_PORT / BATCH_PLINTH_PORT)');
    plinth.kill(); server.kill(); cleanTmp(); process.exit(1);
  }
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=9334', '--window-size=1100,760', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--disable-gpu', '--mute-audio', `--user-data-dir=${path.join(OUT, 'profile2')}`, 'about:blank'], { stdio: 'ignore' });
  try {
    let targets; for (let i = 0; i < 40 && !targets; i++) { try { targets = await getJson('http://127.0.0.1:9334/json'); } catch { await sleep(250); } }
    cdp = new CDP(targets.find(t => t.type === 'page').webSocketDebuggerUrl); await cdp.ready;
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${STATION_PORT}/` });
    for (let i = 0; i < 60; i++) { await sleep(250); if (await cdp.eval(`!document.getElementById('start-btn').disabled`).catch(() => false)) break; }
    if (process.env.AUDIO_MEDIA) await cdp.eval(`localStorage.setItem('station.audioMedia', 'true'); true`);
    await cdp.eval(`document.getElementById('plinth-token').value = 'fixture'; document.getElementById('plinth-addr').value = '127.0.0.1:${PLINTH_PORT}'; document.getElementById('start-btn').click(); true`);
    for (let i = 0; i < 120; i++) { if (await cdp.eval(`document.getElementById('start').classList.contains('hidden')`)) break; await sleep(250); }
    await sleep(2500);
    log('audio engine:', await cdp.eval(`window.station.audio.engine() + ' music=' + window.station.audio.musicPlaying() + ' voiceBusy=' + window.station.audio.voiceBusy()`));
    say('fresh'); await sleep(4000); log('during awaken: voiceBusy=', await cdp.eval(`window.station.audio.voiceBusy() + ' level=' + window.station.audio.voiceLevel() + ' remaining=' + window.station.audio.voiceRemainingMs()`)); say('lift'); await sleep(22000);
    // The first-visit show can run past any fixed wait, and the host menu only opens once the show
    // is back in attract: ask for it, then wait for its tabs to exist.
    await cdp.eval(`window.station.show.requestService(); true`);
    await waitFor(`!!document.querySelector('#service .tab')`, 120000, 'the host menu to open');
    log('host menu open; show state:', await cdp.eval(`JSON.stringify(window.station.show.state())`));
    await cdp.eval(`[...document.querySelectorAll('#service .tab')].find(b => b.textContent === 'Crystals').click(); true`); await sleep(400);
    await cdp.eval(`[...document.querySelectorAll('#service .batch .btn.colour')][1].click(); true`); await sleep(200);   // colour 2
    await cdp.eval(`[...document.querySelectorAll('#service .batch .btn')].find(b => b.textContent === 'Start batch').click(); true`); await sleep(400);
    say('fresh'); await sleep(1500); say('dump'); await sleep(300); say('lift'); await sleep(800);
    say('fresh'); await sleep(1500); say('lift'); await sleep(800);
    say('ours'); await sleep(1500); say('lift'); await sleep(800);
    await cdp.shot('60-batch');
    const tally = await cdp.eval(`document.querySelector('#service .batch .msg').textContent`);
    log('batch tally:', tally);
    if (!/^3 provisioned, 0 skipped, 0 failed/.test(tally)) errors.push(`batch tally: ${tally}`);
    await cdp.eval(`[...document.querySelectorAll('#service .batch .btn')].find(b => b.textContent === 'Stop batch').click(); true`); await sleep(300);
    await cdp.eval(`[...document.querySelectorAll('#service .tab')].find(b => b.textContent === 'Close').click(); true`); await sleep(1000);
  } catch (e) { log('FAILED', e.stack || e); errors.push(String(e)); }
  finally { try { chrome.kill(); } catch {} plinth.kill(); server.kill(); await sleep(300); cleanTmp(); log(`done: ${errors.length} error(s)`); process.exit(errors.length ? 1 : 0); }
})();

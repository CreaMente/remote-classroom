#!/usr/bin/env node
/**
 * Fase 0 — mediciones reproducibles del navegador remoto.
 *
 *   node scripts/phase0-benchmark.mjs [--sessions 3] [--out docs/phase0-results.json]
 *
 * Mide, sin trucos ni evasión de detección:
 *   - Tiempo de arranque del navegador y del primer frame.
 *   - Latencia entrada→imagen en el servidor (clic → primer frame nuevo).
 *   - RAM (RSS del árbol de procesos: agente + Chromium + Xvfb) y CPU por sesión,
 *     en reposo y con actividad (scroll en una página real).
 *   - Ancho de banda de imagen (JPEG) en reposo y con actividad.
 *   - Carga (sin iniciar sesión) de sitios de Google para el informe de compatibilidad.
 *
 * La latencia de red alumno↔servidor NO está incluida: hay que sumarla (ping al servidor).
 * Requiere: npm run build, Chromium/Chrome y (opcional) Xvfb. Solo Linux (/proc).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const SESSIONS = Number(arg('sessions', 3));
const OUT = arg('out', 'docs/phase0-results.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLK_TCK = 100;

/* ------------------------------ página de prueba ------------------------------ */
// Página local que cambia de color con cada clic: permite medir clic → frame.
const testPage = `<!doctype html><html><head><title>Remote Classroom latency</title></head>
<body style="margin:0;height:100vh;background:#fff" onmousedown="document.body.style.background=document.body.style.background==='rgb(0, 0, 0)'?'#fff':'#000'">
</body></html>`;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(testPage);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const testUrl = `http://127.0.0.1:${server.address().port}/`;

/* ------------------------------- /proc helpers ------------------------------- */
function procStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return { ppid: Number(rest[1]), utime: Number(rest[11]), stime: Number(rest[12]) };
  } catch {
    return null;
  }
}
function rssKb(pid) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}
function pssKb(pid) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/Pss:\s+(\d+)/);
    return m ? Number(m[1]) : rssKb(pid);
  } catch {
    return rssKb(pid);
  }
}
function tree(root) {
  const all = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);
  const children = new Map();
  for (const pid of all) {
    const st = procStat(pid);
    if (!st) continue;
    if (!children.has(st.ppid)) children.set(st.ppid, []);
    children.get(st.ppid).push(pid);
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) out.push(...(children.get(out[i]) ?? []));
  return out;
}
function usage(root) {
  const pids = tree(root);
  let cpu = 0;
  let pss = 0;
  for (const p of pids) {
    const st = procStat(p);
    if (st) cpu += st.utime + st.stime;
    pss += pssKb(p);
  }
  return { cpuTicks: cpu, pssMb: pss / 1024, procs: pids.length };
}

/* --------------------------------- agente --------------------------------- */
async function startAgent(i) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `rc-p0-${i}-`));
  const token = `p0-${i}-${Math.random().toString(36).slice(2)}`;
  const t0 = performance.now();
  const child = spawn(process.execPath, ['apps/agent/dist/index.js'], {
    env: { ...process.env, AGENT_TOKEN: token, PROFILE_DIR: profile, AGENT_PORT: '0', ALLOW_PRIVATE_NETWORK: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let mode = '';
  child.stderr.on('data', (d) => {
    const m = d.toString().match(/· (Xvfb|headless) ·/);
    if (m) mode = m[1];
  });
  const port = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/RC_AGENT_LISTENING (\d+)/);
      if (m) resolve(Number(m[1]));
    });
    child.on('exit', (c) => reject(new Error('agent exit ' + c)));
  });
  const ready = performance.now() - t0;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/control`, { headers: { authorization: `Bearer ${token}` }, maxPayload: 32 << 20 });
  const a = { i, child, ws, profile, ready, mode: () => mode, frames: [], bytes: 0, tabs: [], navErrors: [], firstFrame: 0, onFrame: null };
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      a.bytes += data.length;
      a.frames.push({ at: performance.now(), size: data.length });
      if (!a.firstFrame) a.firstFrame = performance.now() - t0;
      a.onFrame?.();
      return;
    }
    const m = JSON.parse(data.toString());
    if (m.t === 'tabs') a.tabs = m.tabs;
    if (m.t === 'navError' || m.t === 'blocked') a.navErrors.push(m);
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ t: 'screencast', on: true }));
  return a;
}
const send = (a, m) => a.ws.send(JSON.stringify(m));
async function stopAgent(a) {
  send(a, { t: 'shutdown' });
  await Promise.race([new Promise((r) => a.child.on('exit', r)), sleep(8000)]);
  a.child.kill('SIGKILL');
  fs.rmSync(a.profile, { recursive: true, force: true });
}
async function waitTitle(a, re, timeout = 25_000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeout) {
    const tab = a.tabs.find((t) => t.active);
    if (tab && !tab.loading && re.test(tab.title + ' ' + tab.url)) return performance.now() - t0;
    await sleep(50);
  }
  return null;
}
const stats = (xs) => {
  const s = [...xs].sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, min: +s[0].toFixed(1), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1) };
};

/* --------------------------------- pruebas --------------------------------- */
const results = {
  date: new Date().toISOString(),
  host: { cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, memGb: +(os.totalmem() / 2 ** 30).toFixed(1), kernel: os.release(), node: process.version },
  sessions: SESSIONS,
};

console.log(`▶ Arrancando ${SESSIONS} navegadores…`);
const agents = [];
for (let i = 0; i < SESSIONS; i++) agents.push(await startAgent(i));
await sleep(1500);
results.startup = {
  mode: agents[0].mode(),
  agentReadyMs: stats(agents.map((a) => a.ready)),
  firstFrameMs: stats(agents.map((a) => a.firstFrame)),
};

// Latencia clic → frame (sesión 0, el resto en reposo con about:blank).
console.log('▶ Latencia entrada → imagen…');
const a0 = agents[0];
send(a0, { t: 'nav', action: 'go', url: testUrl });
await waitTitle(a0, /Remote Classroom latency/);
await sleep(800);
const lat = [];
for (let k = 0; k < 40; k++) {
  const p = new Promise((r) => (a0.onFrame = r));
  const t = performance.now();
  send(a0, { t: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', buttons: 1, clickCount: 1, mods: {} });
  send(a0, { t: 'mouse', action: 'up', x: 0.5, y: 0.5, button: 'left', buttons: 0, clickCount: 1, mods: {} });
  const ok = await Promise.race([p.then(() => true), sleep(2000).then(() => false)]);
  if (ok) lat.push(performance.now() - t);
  a0.onFrame = null;
  await sleep(150);
}
results.inputToFrameMs = lat.length ? stats(lat) : null;

// Recursos en reposo (página real cargada en todas las sesiones).
console.log('▶ Cargando una página real en todas las sesiones…');
const realUrl = 'https://es.wikipedia.org/wiki/Navegador_web';
for (const a of agents) send(a, { t: 'nav', action: 'go', url: realUrl });
results.pageLoadMs = stats((await Promise.all(agents.map((a) => waitTitle(a, /Navegador web/)))).filter((x) => x !== null));
await sleep(3000);

async function measure(label, ms, activity) {
  const before = agents.map((a) => ({ u: usage(a.child.pid), bytes: a.bytes, frames: a.frames.length }));
  const t0 = performance.now();
  let stop = false;
  const loops = activity ? agents.map((a) => (async () => {
    let dir = 1;
    while (!stop) {
      send(a, { t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 240 * dir, mods: {} });
      await sleep(100);
      if (Math.random() < 0.05) dir = -dir;
    }
  })()) : [];
  await sleep(ms);
  stop = true;
  await Promise.all(loops);
  const secs = (performance.now() - t0) / 1000;
  const per = agents.map((a, i) => {
    const u = usage(a.child.pid);
    return {
      cpuPercent: +(((u.cpuTicks - before[i].u.cpuTicks) / CLK_TCK / secs) * 100).toFixed(1),
      pssMb: +u.pssMb.toFixed(0),
      procs: u.procs,
      kbps: +(((a.bytes - before[i].bytes) * 8) / 1000 / secs).toFixed(0),
      fps: +((a.frames.length - before[i].frames) / secs).toFixed(1),
    };
  });
  const avg = (k) => +(per.reduce((s, p) => s + p[k], 0) / per.length).toFixed(1);
  console.log(`  ${label}: CPU ${avg('cpuPercent')}% · PSS ${avg('pssMb')} MB · ${avg('kbps')} kbit/s · ${avg('fps')} fps (media por sesión)`);
  return { perSession: per, avg: { cpuPercent: avg('cpuPercent'), pssMb: avg('pssMb'), kbps: avg('kbps'), fps: avg('fps') } };
}
console.log('▶ Midiendo recursos…');
results.idle = await measure('página real en reposo (puede tener animaciones)', 10_000, false);
results.active = await measure('scroll continuo', 15_000, true);
for (const a of agents) send(a, { t: 'nav', action: 'go', url: testUrl });
await Promise.all(agents.map((a) => waitTitle(a, /Remote Classroom latency/)));
await sleep(2000);
results.idleStatic = await measure('página estática en reposo', 8_000, false);
results.hostMemAvailableGbDuringTest = +(os.freemem() / 2 ** 30).toFixed(2);

// Compatibilidad: solo CARGA de páginas, sin iniciar sesión ni automatizar nada.
console.log('▶ Comprobando carga de sitios de Google (sin iniciar sesión)…');
const sites = [
  { name: 'Google Search', url: 'https://www.google.com/' },
  { name: 'Google Accounts (login)', url: 'https://accounts.google.com/' },
  { name: 'Gmail', url: 'https://mail.google.com/' },
  { name: 'YouTube', url: 'https://www.youtube.com/' },
  { name: 'Google Flow', url: 'https://labs.google/fx/tools/flow' },
];
results.sites = [];
for (const s of sites) {
  a0.navErrors = [];
  send(a0, { t: 'nav', action: 'go', url: s.url });
  await sleep(500);
  const ms = await waitTitle(a0, /./, 25_000);
  await sleep(2500);
  const tab = a0.tabs.find((t) => t.active);
  results.sites.push({
    ...s,
    loaded: ms !== null && !a0.navErrors.length,
    loadMs: ms !== null ? Math.round(ms) : null,
    finalUrl: tab?.url,
    title: tab?.title,
    errors: a0.navErrors.map((e) => e.error ?? e.detail),
  });
  console.log(`  ${s.name}: ${tab?.title} → ${tab?.url}`);
}

for (const a of agents) await stopAgent(a);
server.close();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
console.log(`\n✔ Resultados guardados en ${OUT}`);
console.log(JSON.stringify({ startup: results.startup, inputToFrameMs: results.inputToFrameMs, idle: results.idle.avg, active: results.active.avg }, null, 2));
process.exit(0);

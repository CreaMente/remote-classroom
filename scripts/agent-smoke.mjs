// Prueba rápida del agente (Fase 0): arranca un agente, pide screencast, navega y mide.
// Uso: node scripts/agent-smoke.mjs [url]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const url = process.argv[2] ?? 'https://example.com';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-smoke-'));
const token = 'smoke-' + Math.random().toString(36).slice(2);
const agent = spawn(process.execPath, ['apps/agent/dist/index.js'], {
  env: { ...process.env, AGENT_TOKEN: token, PROFILE_DIR: profile, AGENT_PORT: '0' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const port = await new Promise((resolve, reject) => {
  let out = '';
  agent.stdout.on('data', (d) => {
    out += d;
    const m = out.match(/RC_AGENT_LISTENING (\d+)/);
    if (m) resolve(Number(m[1]));
  });
  agent.on('exit', (c) => reject(new Error('agent exit ' + c)));
});
const ws = new WebSocket(`ws://127.0.0.1:${port}/control`, { headers: { authorization: `Bearer ${token}` } });
let frames = 0;
let firstFrameAt = 0;
let lastTabs = [];
const t0 = Date.now();
ws.on('message', (data, isBinary) => {
  if (isBinary) {
    frames++;
    if (!firstFrameAt) firstFrameAt = Date.now();
    if (frames === 1 || frames % 20 === 0) console.log(`frame #${frames} ${data.readUInt16BE(0)}x${data.readUInt16BE(2)} ${data.length} bytes`);
    return;
  }
  const m = JSON.parse(data.toString());
  if (m.t === 'tabs') lastTabs = m.tabs;
  else console.log('msg', m);
});
await new Promise((r) => ws.on('open', r));
ws.send(JSON.stringify({ t: 'screencast', on: true }));
ws.send(JSON.stringify({ t: 'nav', action: 'go', url }));
await new Promise((r) => setTimeout(r, 4000));
// Scroll y escritura para generar frames
for (let i = 0; i < 10; i++) {
  ws.send(JSON.stringify({ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 120, mods: {} }));
  await new Promise((r) => setTimeout(r, 100));
}
ws.send(JSON.stringify({ t: 'tab', action: 'new', url: 'about:blank' }));
await new Promise((r) => setTimeout(r, 1500));
console.log('tabs', lastTabs.map((t) => `${t.active ? '*' : ' '} ${t.title} ${t.url}`));
console.log(`frames=${frames} firstFrameMs=${firstFrameAt - t0}`);
ws.send(JSON.stringify({ t: 'shutdown' }));
await new Promise((r) => agent.on('exit', r));
console.log('saved tabs:', fs.readFileSync(path.join(profile, 'rc-tabs.json'), 'utf8'));
fs.rmSync(profile, { recursive: true, force: true });

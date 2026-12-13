#!/usr/bin/env node
/**
 * Alumno simulado para demos y pruebas manuales de la vista del profesor.
 * Inicia sesión como alumno, abre su navegador remoto y aprueba automáticamente
 * las solicitudes de acceso (control si se pide). Tras REVOKE_AFTER segundos retira el acceso.
 *
 *   BASE=http://localhost:8080 EMAIL=alumno@example.com PASSWORD=... node scripts/demo-student.mjs
 */
import WebSocket from 'ws';

const BASE = process.env.BASE ?? 'http://localhost:8080';
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD;
const REVOKE_AFTER = Number(process.env.REVOKE_AFTER ?? 0);
const URL_TO_OPEN = process.env.OPEN_URL ?? 'https://es.wikipedia.org/wiki/Aula';
if (!EMAIL || !PASSWORD) {
  console.error('Define EMAIL y PASSWORD');
  process.exit(1);
}

const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
if (!login.ok) throw new Error(`login ${login.status} ${await login.text()}`);
const cookie = login.headers.get('set-cookie').split(';')[0];
const sess = await (await fetch(`${BASE}/api/student/session`, { headers: { cookie } })).json();
const sessionId = sess.session.id;

const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws', { headers: { cookie } });
let opened = false;
ws.on('open', () => ws.send(JSON.stringify({ t: 'join', sessionId })));
ws.on('message', (data, isBinary) => {
  if (isBinary) return;
  const m = JSON.parse(data.toString());
  if (m.t === 'snapshot' && m.s.browser.status === 'running' && !opened) {
    opened = true;
    ws.send(JSON.stringify({ t: 'nav', action: 'go', url: URL_TO_OPEN }));
    console.log(`[alumno] navegador listo; abriendo ${URL_TO_OPEN}`);
  }
  if (m.t === 'accessRequest') {
    console.log(`[alumno] ${m.teacherName} solicita ${m.control ? 'control' : 'observar'} → apruebo`);
    ws.send(JSON.stringify({ t: 'grant', teacherId: m.teacherId, status: 'active', allowControl: true }));
    if (REVOKE_AFTER) {
      setTimeout(() => {
        console.log('[alumno] retiro el acceso');
        ws.send(JSON.stringify({ t: 'revoke', teacherId: m.teacherId }));
      }, REVOKE_AFTER * 1000);
    }
  }
  if (m.t === 'notice') console.log(`[alumno] aviso: ${m.message}`);
});
setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'ping', ts: Date.now() })), 15000);
process.on('SIGINT', () => process.exit(0));

#!/usr/bin/env node
/**
 * Profesor simulado para demos y pruebas manuales de la vista del alumno.
 * Inicia sesión como profesor, se une a la sesión del alumno indicado (o del primero vinculado)
 * y solicita acceso cuando no lo tiene y el alumno está en línea (cada REQUEST_EVERY segundos).
 * Con ACT=1, cuando tiene control desplaza la página remota cada pocos segundos para que el
 * alumno vea que el profesor está actuando.
 *
 *   BASE=http://localhost:8080 EMAIL=profe@example.com PASSWORD=... [STUDENT=alumno@example.com]
 *   [CONTROL=1] [REQUEST_EVERY=20] [ACT=1] node scripts/demo-teacher.mjs
 */
import WebSocket from 'ws';

const BASE = process.env.BASE ?? 'http://localhost:8080';
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD;
const STUDENT = process.env.STUDENT;
const CONTROL = process.env.CONTROL !== '0';
const REQUEST_EVERY = Number(process.env.REQUEST_EVERY ?? 20);
const ACT = process.env.ACT === '1';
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
const { students } = await (await fetch(`${BASE}/api/teacher/students`, { headers: { cookie } })).json();
const student = STUDENT ? students.find((s) => s.email === STUDENT) : students.find((s) => s.sessionId);
if (!student?.sessionId) throw new Error('Alumno no encontrado o sin sesión de navegador');
console.log(`[profesor] alumno: ${student.name} <${student.email}>`);

const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws', { headers: { cookie } });
let snap = null;
let lastAccess = '';
let lastRequest = 0;
ws.on('open', () => ws.send(JSON.stringify({ t: 'join', sessionId: student.sessionId })));
ws.on('message', (data, isBinary) => {
  if (isBinary) return;
  const m = JSON.parse(data.toString());
  if (m.t === 'snapshot') {
    snap = m.s;
    const access = `${snap.you.access}${snap.studentOnline ? '' : ' (alumno desconectado)'}`;
    if (access !== lastAccess) console.log(`[profesor] acceso: ${access}`);
    lastAccess = access;
    if (CONTROL && snap.you.access === 'observe' && snap.grants[0]?.allowControl) {
      ws.send(JSON.stringify({ t: 'setMode', mode: 'control' }));
    }
  }
  if (m.t === 'notice') console.log(`[profesor] aviso: ${m.message}`);
  if (m.t === 'revoked') console.log(`[profesor] acceso retirado: ${m.reason}`);
});

setInterval(() => {
  if (ws.readyState !== 1 || !snap) return;
  if (snap.you.access === 'none' && snap.studentOnline && Date.now() - lastRequest > REQUEST_EVERY * 1000) {
    lastRequest = Date.now();
    console.log(`[profesor] solicito ${CONTROL ? 'control' : 'observar'}`);
    ws.send(JSON.stringify({ t: 'requestAccess', control: CONTROL }));
  }
}, 1000);
if (ACT) {
  let steps = 0;
  setInterval(() => {
    if (ws.readyState !== 1 || !snap || !['control', 'full'].includes(snap.you.access)) {
      steps = 0;
      return;
    }
    const dy = steps < 3 ? 450 : -450;
    steps = (steps + 1) % 6;
    ws.send(JSON.stringify({ t: 'wheel', x: 0.5, y: 0.5, dx: 0, dy, mods: {} }));
    console.log(`[profesor] scroll dy=${dy}`);
  }, 2500);
}
setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'ping', ts: Date.now() })), 15000);
ws.on('close', (code) => {
  console.log(`[profesor] conexión cerrada (${code})`);
  process.exit(0);
});
process.on('SIGINT', () => process.exit(0));

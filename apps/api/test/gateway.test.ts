import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, FakeDriver, PASSWORD, registerUser, sleep, startServer, waitFor, type Socket, type TestServer } from './helpers.js';

/**
 * Pruebas de la capa de autorización en tiempo real.
 * Se usa un agente falso que registra cada mensaje que la API le reenvía,
 * de modo que se puede afirmar que sin permiso NO llega ninguna entrada
 * al navegador y NO sale ninguna imagen hacia el profesor.
 */

let srv: TestServer;
let driver: FakeDriver;

beforeAll(async () => {
  driver = new FakeDriver();
  srv = await startServer({}, driver);
});
afterAll(async () => {
  await srv?.close();
});

const click = { t: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', buttons: 1, clickCount: 1, mods: {} };
const typeText = (text: string) => ({ t: 'text', text });

async function setup() {
  const teacher = await registerUser(srv.base, 'teacher');
  const inv = await teacher.client.post('/api/invites', { maxUses: 1 });
  const token = inv.body.url.split('/invite/')[1];
  const student = await registerUser(srv.base, 'student', { inviteToken: token });
  const sess = await student.client.get('/api/student/session');
  const sessionId: string = sess.body.session.id;
  const profileKey: string = (await srv.app.db.query('SELECT profile_key FROM browser_sessions WHERE id = $1', [sessionId])).rows[0].profile_key;

  const sws = await student.client.ws();
  sws.send({ t: 'join', sessionId });
  await waitFor(() => sws.snapshot()?.browser.status === 'running', 4000, 'navegador en marcha');
  const agent = await waitFor(() => driver.latest(profileKey), 2000, 'agente');
  await waitFor(() => agent.casting, 2000, 'screencast activo');
  return { teacher, student, sessionId, profileKey, sws, agent };
}

async function teacherJoin(t: { client: { ws(): Promise<Socket> } }, sessionId: string) {
  const tws = await t.client.ws();
  tws.send({ t: 'join', sessionId });
  await waitFor(() => tws.snapshot(), 2000, 'snapshot del profesor');
  return tws;
}

/** Envía un frame y espera a que el alumno lo reciba (sirve de “barrera” temporal). */
async function frameRoundTrip(agent: ReturnType<FakeDriver['latest']>, sws: Socket, marker: number) {
  const before = sws.frames.length;
  agent.sendFrame(marker);
  await waitFor(() => sws.frames.length > before, 2000, 'frame del alumno');
  await sleep(40);
}

describe('pasarela: permisos del profesor', () => {
  it('flujo completo: sin acceso → solicitud → observar → controlar → pausar → revocar', async () => {
    const { teacher, student, sessionId, sws, agent } = await setup();

    // El alumno recibe imagen y puede controlar.
    await frameRoundTrip(agent, sws, 1);
    sws.send(click);
    await waitFor(() => agent.inputs().length === 1, 2000, 'entrada del alumno');

    // 1) Profesor vinculado pero SIN autorización: ni imagen, ni pestañas, ni entrada.
    const tws = await teacherJoin(teacher, sessionId);
    expect(tws.snapshot()!.you.access).toBe('none');
    expect(tws.snapshot()!.tabs).toEqual([]);
    agent.send({ t: 'tabs', tabs: [{ id: 'A', url: 'https://mail.example/', title: 'Correo privado', active: true, loading: false, canGoBack: false, canGoForward: false }] });
    await frameRoundTrip(agent, sws, 2);
    tws.send(click);
    tws.send(typeText('hola'));
    tws.send({ t: 'nav', action: 'go', url: 'https://example.com' });
    await sleep(120);
    expect(tws.frames).toHaveLength(0);
    expect(JSON.stringify(tws.messages)).not.toContain('Correo privado');
    expect(agent.inputs()).toHaveLength(1);
    expect(tws.has((m) => m.t === 'notice' && m.code === 'no_control')).toBe(true);

    // Un profesor no puede autoconcederse acceso.
    tws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: true });
    await sleep(80);
    expect(tws.snapshot()!.you.access).toBe('none');

    // 2) Solicita control → el alumno recibe la petición.
    tws.send({ t: 'requestAccess', control: true });
    await waitFor(() => sws.last('accessRequest'), 2000, 'solicitud al alumno');
    expect(sws.last('accessRequest')!.teacherId).toBe(teacher.user.id);
    await waitFor(() => tws.snapshot()!.you.access === 'pending', 2000, 'pendiente');
    await frameRoundTrip(agent, sws, 3);
    expect(tws.frames).toHaveLength(0);

    // 3) El alumno autoriza SOLO observar.
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: false });
    await waitFor(() => tws.snapshot()!.you.access === 'observe', 2000, 'observar');
    await waitFor(() => tws.frames.length > 0, 2000, 'imagen al observar');
    expect(tws.snapshot()!.tabs[0].title).toBe('Correo privado');
    tws.send(click);
    tws.send({ t: 'setMode', mode: 'control' });
    await waitFor(() => tws.has((m) => m.t === 'notice' && m.code === 'control_not_allowed'), 2000, 'aviso control no permitido');
    tws.send(click);
    await sleep(100);
    expect(agent.inputs()).toHaveLength(1);

    // 4) El alumno permite control.
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: true });
    await waitFor(() => tws.snapshot()!.grants[0]?.allowControl, 2000, 'control permitido');
    tws.send({ t: 'setMode', mode: 'control' });
    await waitFor(() => tws.snapshot()!.you.access === 'control', 2000, 'modo control');
    tws.send(typeText('desde el profesor'));
    await waitFor(() => agent.inputs().some((m) => m.text === 'desde el profesor'), 2000, 'entrada del profesor');

    // 5) Pausa: ni imagen ni entrada.
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'paused', allowControl: true });
    await waitFor(() => tws.snapshot()!.you.access === 'paused', 2000, 'pausado');
    const framesAtPause = tws.frames.length;
    const inputsAtPause = agent.inputs().length;
    await frameRoundTrip(agent, sws, 4);
    tws.send(typeText('no debe llegar'));
    await sleep(100);
    expect(tws.frames.length).toBe(framesAtPause);
    expect(agent.inputs().length).toBe(inputsAtPause);
    expect(tws.snapshot()!.tabs).toEqual([]);

    // Reanudar.
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: true });
    await waitFor(() => tws.snapshot()!.you.access === 'control' || tws.snapshot()!.you.access === 'observe', 2000, 'reanudado');

    // 6) Revocación inmediata.
    sws.send({ t: 'revoke', teacherId: teacher.user.id });
    await waitFor(() => tws.last('revoked'), 2000, 'aviso de revocación');
    const framesAtRevoke = tws.frames.length;
    const inputsAtRevoke = agent.inputs().length;
    await frameRoundTrip(agent, sws, 5);
    tws.send(click);
    tws.send(typeText('tampoco'));
    tws.send({ t: 'copy' });
    await sleep(120);
    expect(tws.frames.length).toBe(framesAtRevoke);
    expect(agent.inputs().length).toBe(inputsAtRevoke);
    expect(agent.received.some((m) => m.t === 'copy')).toBe(false);
    expect(tws.snapshot()!.you.access).toBe('none');

    // Queda registrado en la auditoría (sin contenido tecleado).
    await sleep(100);
    const audit = await student.client.get('/api/audit');
    const types = audit.body.events.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['access_requested', 'access_granted', 'control_granted', 'access_paused', 'access_revoked']));
    expect(JSON.stringify(audit.body)).not.toContain('desde el profesor');

    tws.close();
    sws.close();
  });

  it('un profesor NO vinculado no puede unirse a la sesión', async () => {
    const { sessionId, sws, agent } = await setup();
    const stranger = await registerUser(srv.base, 'teacher');
    const ws = await stranger.client.ws();
    ws.send({ t: 'join', sessionId });
    await waitFor(() => ws.last('notice'), 2000, 'aviso');
    expect(ws.last('notice')!.code).toBe('forbidden');
    ws.send({ t: 'requestAccess', control: true });
    ws.send(click);
    await frameRoundTrip(agent, sws, 9);
    expect(ws.frames).toHaveLength(0);
    expect(ws.snapshot()).toBeUndefined();
    expect(sws.last('accessRequest')).toBeUndefined();
    expect(agent.inputs()).toHaveLength(0);
    ws.close();
    sws.close();
  });

  it('otro alumno no puede entrar en una sesión ajena', async () => {
    const { sessionId, sws, agent } = await setup();
    const other = await registerUser(srv.base, 'student');
    const ws = await other.client.ws();
    ws.send({ t: 'join', sessionId });
    await waitFor(() => ws.last('notice'), 2000, 'aviso');
    expect(ws.last('notice')!.code).toBe('forbidden');
    ws.send(click);
    await frameRoundTrip(agent, sws, 10);
    expect(ws.frames).toHaveLength(0);
    expect(agent.inputs()).toHaveLength(0);
    ws.close();
    sws.close();
  });

  it('sin cookie de sesión el WebSocket se cierra', async () => {
    const { default: WebSocket } = await import('ws');
    const ws = new WebSocket(srv.base.replace('http', 'ws') + '/ws');
    const code = await new Promise<number>((r) => ws.on('close', (c) => r(c)));
    expect(code).toBe(4401);
  });

  it('si el alumno se desconecta, el acceso del profesor termina automáticamente', async () => {
    const { teacher, sessionId, sws } = await setup();
    const tws = await teacherJoin(teacher, sessionId);
    tws.send({ t: 'requestAccess', control: false });
    await waitFor(() => sws.last('accessRequest'), 2000, 'solicitud');
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: false });
    await waitFor(() => tws.snapshot()!.you.access === 'observe', 2000, 'observar');
    sws.close();
    await waitFor(() => tws.last('revoked'), 3000, 'revocado por desconexión');
    await waitFor(() => tws.snapshot()!.you.access === 'none', 1000, 'snapshot sin acceso');
    tws.close();
  });

  it('el profesor no puede pedir acceso si el alumno no está conectado', async () => {
    const { teacher, sessionId, sws } = await setup();
    sws.close();
    await sleep(50);
    const tws = await teacherJoin(teacher, sessionId);
    tws.send({ t: 'requestAccess', control: true });
    await waitFor(() => tws.has((m) => m.t === 'notice' && m.code === 'student_offline'), 2000, 'aviso offline');
    tws.close();
  });

  it('al desvincularse, el profesor es expulsado al instante', async () => {
    const { teacher, student, sessionId, sws } = await setup();
    const tws = await teacherJoin(teacher, sessionId);
    tws.send({ t: 'requestAccess', control: false });
    await waitFor(() => sws.last('accessRequest'), 2000, 'solicitud');
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: false });
    await waitFor(() => tws.snapshot()!.you.access === 'observe', 2000, 'observar');
    expect((await student.client.del(`/api/student/teachers/${teacher.user.id}`)).status).toBe(200);
    await waitFor(() => tws.last('left'), 2000, 'expulsado');
    tws.send({ t: 'join', sessionId });
    await waitFor(() => tws.has((m) => m.t === 'notice' && m.code === 'forbidden'), 2000, 'ya no vinculado');
    tws.close();
    sws.close();
  });
});

describe('pasarela: portapapeles y navegador', () => {
  it('respeta la política de portapapeles del profesor (desactivado por defecto)', async () => {
    const { teacher, sessionId, sws, agent } = await setup();
    const tws = await teacherJoin(teacher, sessionId);
    tws.send({ t: 'requestAccess', control: true });
    await waitFor(() => sws.last('accessRequest'), 2000, 'solicitud');
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: true });
    await waitFor(() => tws.snapshot()!.you.access === 'control', 2000, 'control');

    tws.send({ t: 'text', text: 'pegado', paste: true });
    await waitFor(() => tws.has((m) => m.t === 'notice' && m.code === 'clipboard_disabled'), 2000, 'pegar bloqueado');
    expect(agent.inputs().some((m) => m.text === 'pegado')).toBe(false);

    // El alumno lo habilita.
    sws.send({ t: 'settings', settings: { clipboardTeacher: true } });
    await waitFor(() => tws.snapshot()!.settings.clipboardTeacher, 2000, 'ajuste aplicado');
    tws.send({ t: 'text', text: 'pegado', paste: true });
    await waitFor(() => agent.inputs().some((m) => m.text === 'pegado'), 2000, 'pegar permitido');

    // Copiar: la respuesta del agente solo llega a quien la pidió.
    tws.send({ t: 'copy' });
    const req = await waitFor(() => agent.received.find((m) => m.t === 'copy'), 2000, 'petición copiar');
    agent.send({ t: 'clipboard', reqId: req.reqId, text: 'texto copiado' });
    await waitFor(() => tws.last('clipboard'), 2000, 'portapapeles al profesor');
    expect(sws.last('clipboard')).toBeUndefined();

    // Un profesor no puede cambiar los ajustes.
    tws.send({ t: 'settings', settings: { clipboardTeacher: true, clipboardStudent: false } });
    await sleep(80);
    expect(sws.snapshot()!.settings.clipboardStudent).toBe(true);
    tws.close();
    sws.close();
  });

  it('el profesor no puede detener ni reiniciar el navegador del alumno', async () => {
    const { teacher, sessionId, sws, agent } = await setup();
    const tws = await teacherJoin(teacher, sessionId);
    tws.send({ t: 'browser', action: 'stop' });
    await sleep(100);
    expect(agent.stopped).toBe(false);
    sws.send({ t: 'browser', action: 'stop' });
    await waitFor(() => sws.snapshot()!.browser.status === 'stopped', 3000, 'detenido');
    expect(agent.stopped).toBe(true);
    tws.close();
    sws.close();
  });

  it('cada alumno obtiene un agente distinto con su propio perfil', async () => {
    const a = await setup();
    const b = await setup();
    expect(a.agent).not.toBe(b.agent);
    expect(a.profileKey).not.toBe(b.profileKey);
    a.sws.send(typeText('solo A'));
    await waitFor(() => a.agent.inputs().length === 1, 2000, 'entrada A');
    await sleep(50);
    expect(b.agent.inputs()).toHaveLength(0);
    // Los frames de A no llegan a B.
    const bFrames = b.sws.frames.length;
    await frameRoundTrip(a.agent, a.sws, 11);
    expect(b.sws.frames.length).toBe(bFrames);
    a.sws.close();
    b.sws.close();
  });

  it('valida los mensajes: coordenadas fuera de rango o tipos desconocidos se descartan', async () => {
    const { sws, agent } = await setup();
    sws.send({ ...click, x: 5 });
    sws.send({ t: 'evil', payload: 'x' });
    sws.send({ t: 'text', text: 'x'.repeat(30_000) });
    await sleep(120);
    expect(agent.inputs()).toHaveLength(0);
    sws.close();
  });

  it('cerrar sesión solo cierra los sockets de esa sesión; cambiar contraseña cierra los de otras sesiones', async () => {
    const { teacher, sessionId, sws } = await setup();
    // Segunda sesión (otro dispositivo) de la misma profesora.
    const dev2 = new Client(srv.base);
    expect((await dev2.post('/api/auth/login', { email: teacher.email, password: PASSWORD })).status).toBe(200);
    const ws1 = await teacherJoin(teacher, sessionId);
    const ws2 = await dev2.ws();
    ws2.send({ t: 'join', sessionId });
    await waitFor(() => ws2.snapshot(), 2000, 'snapshot dev2');

    // Logout en dev1 cierra ws1 (4401) pero NO ws2.
    expect((await teacher.client.post('/api/auth/logout')).status).toBe(200);
    await waitFor(() => ws1.closed !== null, 2000, 'ws1 cerrado');
    expect(ws1.closed).toBe(4401);
    await sleep(80);
    expect(ws2.closed).toBeNull();

    // Nueva sesión dev3 cambia la contraseña → cierra ws2 (4401) pero mantiene ws3.
    const dev3 = new Client(srv.base);
    expect((await dev3.post('/api/auth/login', { email: teacher.email, password: PASSWORD })).status).toBe(200);
    const ws3 = await dev3.ws();
    ws3.send({ t: 'join', sessionId });
    await waitFor(() => ws3.snapshot(), 2000, 'snapshot dev3');
    expect((await dev3.post('/api/account/password', { current: PASSWORD, next: 'nueva-clave-segura-456' })).status).toBe(200);
    await waitFor(() => ws2.closed !== null, 2000, 'ws2 cerrado tras cambio de clave');
    expect(ws2.closed).toBe(4401);
    await sleep(80);
    expect(ws3.closed).toBeNull();

    ws3.close();
    sws.close();
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, FakeDriver, PASSWORD, registerUser, startServer, type TestServer } from './helpers.js';

let srv: TestServer;
let driver: FakeDriver;

beforeAll(async () => {
  driver = new FakeDriver();
  srv = await startServer({}, driver);
});
afterAll(async () => {
  await srv?.close();
});

async function teacherWithInvite(body: Record<string, unknown> = {}) {
  const t = await registerUser(srv.base, 'teacher');
  const inv = await t.client.post('/api/invites', { maxUses: 1, expiresInHours: 24, ...body });
  expect(inv.status).toBe(200);
  const token = (inv.body.url as string).split('/invite/')[1];
  return { t, token, inviteId: inv.body.id as string };
}

describe('autenticación', () => {
  it('registra, consulta la sesión y cierra sesión', async () => {
    const { client, user } = await registerUser(srv.base, 'teacher');
    expect(user.role).toBe('teacher');
    const me = await client.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.id);
    expect(JSON.stringify(me.body)).not.toMatch(/password|hash|secret/i);
    await client.post('/api/auth/logout');
    expect((await client.get('/api/auth/me')).body.user).toBeNull();
    expect((await client.get('/api/invites')).status).toBe(401);
  });

  it('rechaza contraseña incorrecta y correo duplicado', async () => {
    const { email } = await registerUser(srv.base, 'student');
    const c = new Client(srv.base);
    expect((await c.post('/api/auth/login', { email, password: 'otra-contraseña-mala' })).status).toBe(401);
    expect((await c.post('/api/auth/login', { email, password: PASSWORD })).status).toBe(200);
    const dup = await c.post('/api/auth/register', { email, password: PASSWORD, name: 'Otra', role: 'student' });
    expect(dup.status).toBe(409);
  });

  it('valida la entrada (contraseña corta, correo inválido)', async () => {
    const c = new Client(srv.base);
    expect((await c.post('/api/auth/register', { email: 'x@y.z', password: 'corta', name: 'Ana', role: 'teacher' })).status).toBe(400);
    expect((await c.post('/api/auth/register', { email: 'no-es-correo', password: PASSWORD, name: 'Ana', role: 'teacher' })).status).toBe(400);
  });

  it('bloquea peticiones con un Origin ajeno (CSRF)', async () => {
    const res = await fetch(srv.base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ email: 'a@b.cd', password: 'x' }),
    });
    expect(res.status).toBe(403);
  });
});

describe('roles', () => {
  it('un alumno no puede crear invitaciones ni ver alumnos', async () => {
    const { client } = await registerUser(srv.base, 'student');
    expect((await client.post('/api/invites', {})).status).toBe(403);
    expect((await client.get('/api/teacher/students')).status).toBe(403);
  });
  it('un profesor no tiene navegador de alumno', async () => {
    const { client } = await registerUser(srv.base, 'teacher');
    expect((await client.get('/api/student/session')).status).toBe(403);
  });
  it('sin sesión todo devuelve 401', async () => {
    const c = new Client(srv.base);
    expect((await c.get('/api/student/session')).status).toBe(401);
    expect((await c.get('/api/audit')).status).toBe(401);
  });
});

describe('invitaciones', () => {
  it('el enlace solo es válido un número limitado de usos', async () => {
    const { t, token } = await teacherWithInvite({ maxUses: 1 });
    const anon = new Client(srv.base);
    const look = await anon.get(`/api/invites/lookup/${token}`);
    expect(look.body.valid).toBe(true);
    expect(look.body.teacherName).toBe('Prof. Ana');

    const s1 = await registerUser(srv.base, 'student', { inviteToken: token });
    expect(s1.res.body.invite.teacherName).toBe('Prof. Ana');
    const students = await t.client.get('/api/teacher/students');
    expect(students.body.students.map((s: any) => s.id)).toContain(s1.user.id);

    const s2 = await registerUser(srv.base, 'student');
    const acc = await s2.client.post('/api/invites/accept', { token });
    expect(acc.status).toBe(400);
    expect(acc.body.message).toMatch(/ya se utilizó/);
  });

  it('las invitaciones revocadas o caducadas no sirven', async () => {
    const { t, token, inviteId } = await teacherWithInvite({ maxUses: 5 });
    expect((await t.client.del(`/api/invites/${inviteId}`)).status).toBe(200);
    const s = await registerUser(srv.base, 'student');
    const r = await s.client.post('/api/invites/accept', { token });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/revocada/);

    const other = await teacherWithInvite({ maxUses: 5 });
    await srv.app.db.query(`UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`, [other.inviteId]);
    const r2 = await s.client.post('/api/invites/accept', { token: other.token });
    expect(r2.status).toBe(400);
    expect(r2.body.message).toMatch(/expiró/);
  });

  it('los tokens se guardan solo como hash', async () => {
    const { token, inviteId } = await teacherWithInvite();
    const { rows } = await srv.app.db.query('SELECT * FROM invitations WHERE id = $1', [inviteId]);
    expect(JSON.stringify(rows[0])).not.toContain(token);
  });

  it('una invitación restringida a un correo no la puede usar otra persona', async () => {
    const { token } = await teacherWithInvite({ email: 'solo-esta@example.test' });
    const s = await registerUser(srv.base, 'student');
    const r = await s.client.post('/api/invites/accept', { token });
    expect(r.status).toBe(403);
  });

  it('un profesor no puede revocar invitaciones de otro', async () => {
    const { inviteId } = await teacherWithInvite();
    const other = await registerUser(srv.base, 'teacher');
    expect((await other.client.del(`/api/invites/${inviteId}`)).status).toBe(404);
  });
});

describe('aislamiento y datos', () => {
  it('cada alumno tiene su propio perfil de navegador', async () => {
    const a = await registerUser(srv.base, 'student');
    const b = await registerUser(srv.base, 'student');
    const { rows } = await srv.app.db.query('SELECT student_id, profile_key FROM browser_sessions WHERE student_id = ANY($1)', [[a.user.id, b.user.id]]);
    expect(rows).toHaveLength(2);
    expect(rows[0].profile_key).not.toBe(rows[1].profile_key);
  });

  it('la auditoría y la exportación no contienen contraseñas ni secretos', async () => {
    const { token } = await teacherWithInvite();
    const s = await registerUser(srv.base, 'student', { inviteToken: token });
    const exp = await s.client.get('/api/account/export');
    expect(exp.status).toBe(200);
    const dump = JSON.stringify(exp.body);
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toMatch(/password_hash|mfa_secret|profile_key|token_hash/);
    const audit = await s.client.get('/api/audit');
    expect(audit.body.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit.body)).not.toContain(PASSWORD);
  });

  it('borrar la cuenta del alumno elimina su perfil de navegador', async () => {
    const s = await registerUser(srv.base, 'student');
    const { rows } = await srv.app.db.query('SELECT profile_key FROM browser_sessions WHERE student_id = $1', [s.user.id]);
    expect((await s.client.del('/api/account', { password: 'incorrecta-1234' })).status).toBe(401);
    expect((await s.client.del('/api/account', { password: PASSWORD })).status).toBe(200);
    expect(driver.deleted).toContain(rows[0].profile_key);
    const left = await srv.app.db.query('SELECT 1 FROM users WHERE id = $1', [s.user.id]);
    expect(left.rowCount).toBe(0);
  });

  it('restablecer el navegador cambia la clave del perfil y borra el anterior', async () => {
    const s = await registerUser(srv.base, 'student');
    const before = (await srv.app.db.query('SELECT profile_key FROM browser_sessions WHERE student_id = $1', [s.user.id])).rows[0].profile_key;
    expect((await s.client.post('/api/student/reset-browser', { password: PASSWORD })).status).toBe(200);
    const after = (await srv.app.db.query('SELECT profile_key FROM browser_sessions WHERE student_id = $1', [s.user.id])).rows[0].profile_key;
    expect(after).not.toBe(before);
    expect(driver.deleted).toContain(before);
  });
});

describe('MFA', () => {
  it('activa TOTP y exige el código al iniciar sesión', async () => {
    const { totp } = await import('../src/security.js');
    const t = await registerUser(srv.base, 'teacher');
    const setup = await t.client.post('/api/account/mfa/setup');
    expect(setup.status).toBe(200);
    expect(setup.body.qr).toMatch(/^data:image\/png/);
    expect((await t.client.post('/api/account/mfa/enable', { code: '000000' })).status).toBe(400);
    expect((await t.client.post('/api/account/mfa/enable', { code: totp(setup.body.secret) })).status).toBe(200);

    const c = new Client(srv.base);
    const login = await c.post('/api/auth/login', { email: t.email, password: PASSWORD });
    expect(login.body.mfaRequired).toBe(true);
    // Con MFA pendiente no se accede a nada.
    expect((await c.get('/api/invites')).status).toBe(401);
    expect((await c.post('/api/auth/mfa', { code: '123456' })).status).toBe(401);
    const ok = await c.post('/api/auth/mfa', { code: totp(setup.body.secret) });
    expect(ok.status).toBe(200);
    expect((await c.get('/api/invites')).status).toBe(200);
  });
});

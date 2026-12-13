import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import {
  HttpError,
  SESSION_COOKIE,
  audit,
  createAuthSession,
  me,
  parseBody,
  requireUser,
  toPublicUser,
} from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import type { BrowserDriver } from './drivers.js';
import type { Gateway } from './gateway.js';
import { DUMMY_HASH, generateTotpSecret, hashPassword, randomToken, sha256, verifyPassword, verifyTotp } from './security.js';

interface Deps {
  db: Db;
  config: Config;
  gateway: Gateway;
  driver: BrowserDriver;
}

const email = z.string().trim().toLowerCase().email('correo no válido').max(200);
const password = z.string().min(10, 'mínimo 10 caracteres').max(200);
const name = z.string().trim().min(2, 'mínimo 2 caracteres').max(80);

const authLimit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

async function lookupInvite(db: Db, token: string) {
  const { rows } = await db.query(
    `SELECT i.*, u.name AS teacher_name FROM invitations i JOIN users u ON u.id = i.teacher_id WHERE i.token_hash = $1`,
    [sha256(token)],
  );
  const inv = rows[0];
  if (!inv) return { ok: false as const, reason: 'La invitación no existe.' };
  if (inv.revoked_at) return { ok: false as const, reason: 'La invitación fue revocada por el profesor.' };
  if (new Date(inv.expires_at) < new Date()) return { ok: false as const, reason: 'La invitación expiró.' };
  if (inv.uses >= inv.max_uses) return { ok: false as const, reason: 'La invitación ya se utilizó.' };
  return { ok: true as const, inv };
}

async function acceptInvite(deps: Deps, req: FastifyRequest, studentId: string, studentEmail: string, token: string) {
  const { db } = deps;
  const found = await lookupInvite(db, token);
  if (!found.ok) throw new HttpError(400, found.reason, 'invite_invalid');
  if (found.inv.email && found.inv.email.toLowerCase() !== studentEmail.toLowerCase()) {
    throw new HttpError(403, 'Esta invitación es para otro correo electrónico.', 'invite_email');
  }
  const existing = await db.query('SELECT 1 FROM enrollments WHERE teacher_id = $1 AND student_id = $2', [found.inv.teacher_id, studentId]);
  if (existing.rowCount) return { teacherName: found.inv.teacher_name, already: true };
  const upd = await db.query(
    `UPDATE invitations SET uses = uses + 1
      WHERE id = $1 AND revoked_at IS NULL AND expires_at > now() AND uses < max_uses RETURNING id`,
    [found.inv.id],
  );
  if (!upd.rowCount) throw new HttpError(400, 'La invitación ya no es válida.', 'invite_invalid');
  await db.query(
    'INSERT INTO enrollments (teacher_id, student_id, invitation_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [found.inv.teacher_id, studentId, found.inv.id],
  );
  await audit(db, { actorId: studentId, subjectId: found.inv.teacher_id, type: 'invite_accepted', detail: { invitationId: found.inv.id }, ip: req.ip });
  return { teacherName: found.inv.teacher_name, already: false };
}

async function ensureBrowserSession(db: Db, studentId: string) {
  const existing = await db.query('SELECT * FROM browser_sessions WHERE student_id = $1', [studentId]);
  if (existing.rows[0]) return existing.rows[0];
  const { rows } = await db.query(
    `INSERT INTO browser_sessions (student_id, profile_key) VALUES ($1, $2)
     ON CONFLICT (student_id) DO UPDATE SET student_id = EXCLUDED.student_id RETURNING *`,
    [studentId, crypto.randomBytes(16).toString('hex')],
  );
  return rows[0];
}

function clearSessionCookie(reply: FastifyReply, config: Config) {
  reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure });
}

export function registerRoutes(app: FastifyInstance, deps: Deps) {
  const { db, config, gateway, driver } = deps;

  /* =============================== Salud =============================== */

  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, ...gateway.stats(), driver: driver.name };
  });

  app.get('/api/config', async () => ({
    teacherSignup: config.teacherSignup,
    publicUrl: config.publicUrl,
  }));

  /* ============================ Autenticación ============================ */

  app.post('/api/auth/register', authLimit, async (req, reply) => {
    const body = parseBody(
      z.object({
        email,
        password,
        name,
        role: z.enum(['student', 'teacher']),
        teacherCode: z.string().max(200).optional(),
        inviteToken: z.string().max(200).optional(),
      }),
      req.body,
    );
    if (body.inviteToken) body.role = 'student';
    if (body.role === 'teacher') {
      if (config.teacherSignup === 'closed') throw new HttpError(403, 'El registro de profesores está cerrado.', 'teacher_signup_closed');
      if (config.teacherSignup === 'code') {
        const ok =
          !!config.teacherSignupCode &&
          !!body.teacherCode &&
          crypto.timingSafeEqual(sha256(body.teacherCode), sha256(config.teacherSignupCode));
        if (!ok) throw new HttpError(403, 'El código de registro de profesor no es válido.', 'teacher_code');
      }
    }
    if (body.inviteToken) {
      const found = await lookupInvite(db, body.inviteToken);
      if (!found.ok) throw new HttpError(400, found.reason, 'invite_invalid');
    }
    const hash = await hashPassword(body.password);
    let user;
    try {
      const { rows } = await db.query(
        'INSERT INTO users (email, name, role, password_hash, last_login_at) VALUES ($1, $2, $3, $4, now()) RETURNING *',
        [body.email, body.name, body.role, hash],
      );
      user = rows[0];
    } catch (e: any) {
      if (e.code === '23505') throw new HttpError(409, 'Ya existe una cuenta con ese correo. Inicia sesión.', 'email_taken');
      throw e;
    }
    await audit(db, { actorId: user.id, type: 'account_created', detail: { role: user.role }, ip: req.ip });
    let invite: { teacherName: string } | undefined;
    if (body.inviteToken) invite = await acceptInvite(deps, req, user.id, user.email, body.inviteToken);
    if (user.role === 'student') await ensureBrowserSession(db, user.id);
    await createAuthSession(db, config, reply, req, user.id, false);
    return { user: toPublicUser(user), invite };
  });

  app.post('/api/auth/login', authLimit, async (req, reply) => {
    const body = parseBody(z.object({ email, password: z.string().max(200) }), req.body);
    const { rows } = await db.query('SELECT * FROM users WHERE lower(email) = $1', [body.email]);
    const user = rows[0];
    const ok = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      await audit(db, { actorId: user?.id ?? null, type: 'login_failed', ip: req.ip });
      throw new HttpError(401, 'Correo o contraseña incorrectos.', 'bad_credentials');
    }
    await createAuthSession(db, config, reply, req, user.id, user.mfa_enabled);
    if (user.mfa_enabled) return { mfaRequired: true };
    await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
    await audit(db, { actorId: user.id, type: 'login', ip: req.ip });
    return { user: toPublicUser(user) };
  });

  app.post('/api/auth/mfa', authLimit, async (req) => {
    const body = parseBody(z.object({ code: z.string().max(12) }), req.body);
    const u = req.user;
    if (!u || !u.mfaPending) throw new HttpError(401, 'Vuelve a iniciar sesión.', 'unauthenticated');
    const { rows } = await db.query('SELECT mfa_secret FROM users WHERE id = $1', [u.id]);
    if (!rows[0]?.mfa_secret || !verifyTotp(rows[0].mfa_secret, body.code)) {
      await audit(db, { actorId: u.id, type: 'mfa_failed', ip: req.ip });
      throw new HttpError(401, 'Código incorrecto.', 'bad_mfa');
    }
    await db.query(
      `UPDATE auth_sessions SET mfa_pending = false, expires_at = now() + make_interval(hours => $2) WHERE id = $1`,
      [u.authSessionId, config.sessionTtlHours],
    );
    await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [u.id]);
    await audit(db, { actorId: u.id, type: 'login', detail: { mfa: true }, ip: req.ip });
    const { authSessionId: _a, mfaPending: _m, ...pub } = u;
    return { user: pub };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.user) {
      await db.query('DELETE FROM auth_sessions WHERE id = $1', [req.user.authSessionId]);
      gateway.closeUserSockets(req.user.id, { onlyAuthSessionId: req.user.authSessionId });
      await audit(db, { actorId: req.user.id, type: 'logout', ip: req.ip });
    }
    clearSessionCookie(reply, config);
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => {
    if (!req.user) return { user: null };
    if (req.user.mfaPending) return { mfaRequired: true };
    const { authSessionId: _a, mfaPending: _m, ...pub } = req.user;
    return { user: pub };
  });

  /* ============================== Invitaciones ============================== */

  app.get('/api/invites/lookup/:token', authLimit, async (req) => {
    const { token } = req.params as { token: string };
    const found = await lookupInvite(db, token);
    if (!found.ok) return { valid: false, reason: found.reason };
    return {
      valid: true,
      teacherName: found.inv.teacher_name,
      expiresAt: found.inv.expires_at,
      emailRestricted: !!found.inv.email,
    };
  });

  app.post('/api/invites/accept', { preHandler: requireUser('student'), ...authLimit }, async (req) => {
    const body = parseBody(z.object({ token: z.string().min(10).max(200) }), req.body);
    const u = me(req);
    await ensureBrowserSession(db, u.id);
    return acceptInvite(deps, req, u.id, u.email, body.token);
  });

  app.get('/api/invites', { preHandler: requireUser('teacher') }, async (req) => {
    const { rows } = await db.query(
      `SELECT id, label, email, max_uses, uses, expires_at, revoked_at, created_at FROM invitations
        WHERE teacher_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [me(req).id],
    );
    return {
      invites: rows.map((r) => ({
        id: r.id,
        label: r.label,
        email: r.email,
        maxUses: r.max_uses,
        uses: r.uses,
        expiresAt: r.expires_at,
        revokedAt: r.revoked_at,
        createdAt: r.created_at,
        status: r.revoked_at ? 'revoked' : new Date(r.expires_at) < new Date() ? 'expired' : r.uses >= r.max_uses ? 'used' : 'active',
      })),
    };
  });

  app.post('/api/invites', { preHandler: requireUser('teacher') }, async (req) => {
    const body = parseBody(
      z.object({
        label: z.string().trim().max(80).optional(),
        email: email.optional().or(z.literal('').transform(() => undefined)),
        maxUses: z.number().int().min(1).max(500).default(1),
        expiresInHours: z.number().int().min(1).max(24 * 30).default(72),
      }),
      req.body,
    );
    const u = me(req);
    const count = await db.query(
      `SELECT count(*)::int AS n FROM invitations WHERE teacher_id = $1 AND created_at > now() - interval '1 day'`,
      [u.id],
    );
    if (count.rows[0].n >= 200) throw new HttpError(429, 'Has creado demasiadas invitaciones hoy.', 'too_many');
    const token = randomToken(24);
    const { rows } = await db.query(
      `INSERT INTO invitations (teacher_id, token_hash, label, email, max_uses, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING id, expires_at`,
      [u.id, sha256(token), body.label || null, body.email ?? null, body.maxUses, body.expiresInHours],
    );
    await audit(db, { actorId: u.id, type: 'invite_created', detail: { invitationId: rows[0].id, maxUses: body.maxUses }, ip: req.ip });
    // El enlace solo se muestra una vez: en la base de datos se guarda únicamente su hash.
    return { id: rows[0].id, url: `${config.publicUrl}/invite/${token}`, expiresAt: rows[0].expires_at };
  });

  app.delete('/api/invites/:id', { preHandler: requireUser('teacher') }, async (req) => {
    const { id } = parseBody(z.object({ id: z.string().uuid() }), req.params);
    const u = me(req);
    const r = await db.query('UPDATE invitations SET revoked_at = now() WHERE id = $1 AND teacher_id = $2 AND revoked_at IS NULL', [id, u.id]);
    if (!r.rowCount) throw new HttpError(404, 'Invitación no encontrada.', 'not_found');
    await audit(db, { actorId: u.id, type: 'invite_revoked', detail: { invitationId: id }, ip: req.ip });
    return { ok: true };
  });

  /* ================================ Alumno ================================ */

  app.get('/api/student/session', { preHandler: requireUser('student') }, async (req) => {
    const u = me(req);
    const bs = await ensureBrowserSession(db, u.id);
    const teachers = await db.query(
      `SELECT u.id, u.name, u.email, e.created_at FROM enrollments e JOIN users u ON u.id = e.teacher_id
        WHERE e.student_id = $1 ORDER BY e.created_at`,
      [u.id],
    );
    return {
      session: {
        id: bs.id,
        createdAt: bs.created_at,
        lastActiveAt: bs.last_active_at,
        settings: { clipboardStudent: bs.clipboard_student, clipboardTeacher: bs.clipboard_teacher },
        live: gateway.liveInfo(bs.id),
      },
      teachers: teachers.rows.map((t) => ({ id: t.id, name: t.name, email: t.email, since: t.created_at })),
    };
  });

  app.delete('/api/student/teachers/:id', { preHandler: requireUser('student') }, async (req) => {
    const { id } = parseBody(z.object({ id: z.string().uuid() }), req.params);
    const u = me(req);
    const r = await db.query('DELETE FROM enrollments WHERE student_id = $1 AND teacher_id = $2', [u.id, id]);
    if (!r.rowCount) throw new HttpError(404, 'Profesor no encontrado.', 'not_found');
    gateway.unlink(u.id, id);
    await audit(db, { actorId: u.id, subjectId: id, type: 'unlinked', ip: req.ip });
    return { ok: true };
  });

  /** Borra cookies, cuentas iniciadas y pestañas del navegador remoto (conserva la cuenta de Aula Remota). */
  app.post('/api/student/reset-browser', { preHandler: requireUser('student'), ...authLimit }, async (req) => {
    const body = parseBody(z.object({ password: z.string().max(200) }), req.body);
    const u = me(req);
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [u.id]);
    if (!(await verifyPassword(body.password, rows[0].password_hash))) throw new HttpError(401, 'Contraseña incorrecta.', 'bad_password');
    const bs = await ensureBrowserSession(db, u.id);
    await gateway.terminateStudent(u.id, 'El alumno borró los datos de su navegador remoto.');
    await driver.deleteProfile(bs.profile_key);
    const newKey = crypto.randomBytes(16).toString('hex');
    await db.query('UPDATE browser_sessions SET profile_key = $2, last_active_at = NULL WHERE id = $1', [bs.id, newKey]);
    await audit(db, { actorId: u.id, sessionId: bs.id, type: 'browser_profile_reset', ip: req.ip });
    return { ok: true };
  });

  /* =============================== Profesor =============================== */

  app.get('/api/teacher/students', { preHandler: requireUser('teacher') }, async (req) => {
    const u = me(req);
    const { rows } = await db.query(
      `SELECT s.id, s.name, s.email, e.created_at AS linked_at, bs.id AS session_id, bs.last_active_at
         FROM enrollments e
         JOIN users s ON s.id = e.student_id
         LEFT JOIN browser_sessions bs ON bs.student_id = s.id
        WHERE e.teacher_id = $1
        ORDER BY s.name`,
      [u.id],
    );
    return {
      students: rows.map((r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        linkedAt: r.linked_at,
        sessionId: r.session_id,
        lastActiveAt: r.last_active_at,
        live: r.session_id ? gateway.liveInfo(r.session_id, u.id) : null,
      })),
    };
  });

  app.delete('/api/teacher/students/:id', { preHandler: requireUser('teacher') }, async (req) => {
    const { id } = parseBody(z.object({ id: z.string().uuid() }), req.params);
    const u = me(req);
    const r = await db.query('DELETE FROM enrollments WHERE teacher_id = $1 AND student_id = $2', [u.id, id]);
    if (!r.rowCount) throw new HttpError(404, 'Alumno no encontrado.', 'not_found');
    gateway.unlink(id, u.id);
    await audit(db, { actorId: u.id, subjectId: id, type: 'unlinked', ip: req.ip });
    return { ok: true };
  });

  /* =============================== Auditoría =============================== */

  app.get('/api/audit', { preHandler: requireUser() }, async (req) => {
    const u = me(req);
    const { rows } = await db.query(
      `SELECT a.id, a.at, a.type, a.detail, a.actor_id, a.subject_id,
              ua.name AS actor_name, us.name AS subject_name
         FROM audit_events a
         LEFT JOIN users ua ON ua.id = a.actor_id
         LEFT JOIN users us ON us.id = a.subject_id
         LEFT JOIN browser_sessions bs ON bs.id = a.session_id
        WHERE a.actor_id = $1 OR a.subject_id = $1 OR bs.student_id = $1
        ORDER BY a.at DESC LIMIT 200`,
      [u.id],
    );
    return {
      events: rows.map((r) => ({
        id: String(r.id),
        at: r.at,
        type: r.type,
        detail: r.detail,
        actor: r.actor_id ? { id: r.actor_id, name: r.actor_name } : null,
        subject: r.subject_id ? { id: r.subject_id, name: r.subject_name } : null,
      })),
    };
  });

  /* ================================ Cuenta ================================ */

  app.post('/api/account/mfa/setup', { preHandler: requireUser() }, async (req) => {
    const u = me(req);
    if (u.mfaEnabled) throw new HttpError(400, 'La verificación en dos pasos ya está activada.', 'mfa_enabled');
    const secret = generateTotpSecret();
    await db.query('UPDATE users SET mfa_secret = $2 WHERE id = $1', [u.id, secret]);
    const uri = `otpauth://totp/${encodeURIComponent('Aula Remota')}:${encodeURIComponent(u.email)}?secret=${secret}&issuer=${encodeURIComponent('Aula Remota')}&algorithm=SHA1&digits=6&period=30`;
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
    return { secret, uri, qr };
  });

  app.post('/api/account/mfa/enable', { preHandler: requireUser(), ...authLimit }, async (req) => {
    const body = parseBody(z.object({ code: z.string().max(12) }), req.body);
    const u = me(req);
    const { rows } = await db.query('SELECT mfa_secret FROM users WHERE id = $1', [u.id]);
    if (!rows[0]?.mfa_secret || !verifyTotp(rows[0].mfa_secret, body.code)) throw new HttpError(400, 'Código incorrecto.', 'bad_mfa');
    await db.query('UPDATE users SET mfa_enabled = true WHERE id = $1', [u.id]);
    await audit(db, { actorId: u.id, type: 'mfa_enabled', ip: req.ip });
    return { ok: true };
  });

  app.post('/api/account/mfa/disable', { preHandler: requireUser(), ...authLimit }, async (req) => {
    const body = parseBody(z.object({ code: z.string().max(12), password: z.string().max(200) }), req.body);
    const u = me(req);
    const { rows } = await db.query('SELECT mfa_secret, password_hash FROM users WHERE id = $1', [u.id]);
    if (!(await verifyPassword(body.password, rows[0].password_hash))) throw new HttpError(401, 'Contraseña incorrecta.', 'bad_password');
    if (!rows[0].mfa_secret || !verifyTotp(rows[0].mfa_secret, body.code)) throw new HttpError(400, 'Código incorrecto.', 'bad_mfa');
    await db.query('UPDATE users SET mfa_enabled = false, mfa_secret = NULL WHERE id = $1', [u.id]);
    await audit(db, { actorId: u.id, type: 'mfa_disabled', ip: req.ip });
    return { ok: true };
  });

  app.post('/api/account/password', { preHandler: requireUser(), ...authLimit }, async (req) => {
    const body = parseBody(z.object({ current: z.string().max(200), next: password }), req.body);
    const u = me(req);
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [u.id]);
    if (!(await verifyPassword(body.current, rows[0].password_hash))) throw new HttpError(401, 'Contraseña actual incorrecta.', 'bad_password');
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [u.id, await hashPassword(body.next)]);
    // Cierra el resto de sesiones de Aula Remota (HTTP y WebSocket).
    await db.query('DELETE FROM auth_sessions WHERE user_id = $1 AND id <> $2', [u.id, u.authSessionId]);
    gateway.closeUserSockets(u.id, { exceptAuthSessionId: u.authSessionId });
    await audit(db, { actorId: u.id, type: 'password_changed', ip: req.ip });
    return { ok: true };
  });

  /** Exportación de datos personales (sin contraseñas ni secretos). */
  app.get('/api/account/export', { preHandler: requireUser() }, async (req, reply) => {
    const u = me(req);
    const [user, enrollments, invites, events, session] = await Promise.all([
      db.query('SELECT id, email, name, role, mfa_enabled, created_at, last_login_at FROM users WHERE id = $1', [u.id]),
      db.query(
        `SELECT e.created_at, t.name AS teacher, s.name AS student FROM enrollments e
           JOIN users t ON t.id = e.teacher_id JOIN users s ON s.id = e.student_id
          WHERE e.teacher_id = $1 OR e.student_id = $1`,
        [u.id],
      ),
      db.query('SELECT id, label, email, max_uses, uses, expires_at, revoked_at, created_at FROM invitations WHERE teacher_id = $1', [u.id]),
      db.query('SELECT at, type, detail FROM audit_events WHERE actor_id = $1 OR subject_id = $1 ORDER BY at DESC LIMIT 5000', [u.id]),
      db.query('SELECT id, created_at, last_active_at, clipboard_student, clipboard_teacher FROM browser_sessions WHERE student_id = $1', [u.id]),
    ]);
    reply.header('content-disposition', 'attachment; filename="aula-remota-mis-datos.json"');
    return {
      exportedAt: new Date().toISOString(),
      note: 'Aula Remota no almacena contraseñas de sitios externos, cookies de terceros, pulsaciones de teclas ni capturas de pantalla.',
      user: user.rows[0],
      browserSession: session.rows[0] ?? null,
      links: enrollments.rows,
      invitations: invites.rows,
      auditEvents: events.rows,
    };
  });

  /** Eliminación de la cuenta y de su perfil de navegador. */
  app.delete('/api/account', { preHandler: requireUser(), ...authLimit }, async (req, reply) => {
    const body = parseBody(z.object({ password: z.string().max(200) }), req.body);
    const u = me(req);
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [u.id]);
    if (!(await verifyPassword(body.password, rows[0].password_hash))) throw new HttpError(401, 'Contraseña incorrecta.', 'bad_password');
    if (u.role === 'student') {
      const bs = await db.query('SELECT profile_key FROM browser_sessions WHERE student_id = $1', [u.id]);
      await gateway.terminateStudent(u.id, 'La cuenta del alumno fue eliminada.');
      if (bs.rows[0]) await driver.deleteProfile(bs.rows[0].profile_key);
    } else {
      const students = await db.query('SELECT student_id FROM enrollments WHERE teacher_id = $1', [u.id]);
      for (const s of students.rows) gateway.unlink(s.student_id, u.id);
    }
    gateway.closeUserSockets(u.id);
    await audit(db, { type: 'account_deleted', detail: { role: u.role } });
    await db.query('DELETE FROM users WHERE id = $1', [u.id]);
    clearSessionCookie(reply, config);
    return { ok: true };
  });
}

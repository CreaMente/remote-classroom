import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PublicUser, Role } from '@rc/shared';
import { z, type ZodTypeAny } from 'zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { randomToken, sha256 } from './security.js';

export const SESSION_COOKIE = 'rc_session';

export interface AuthUser extends PublicUser {
  authSessionId: string;
  mfaPending: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
  }
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'error',
  ) {
    super(message);
  }
}

export function parseBody<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const first = r.error.issues[0];
    throw new HttpError(400, first ? `${first.path.join('.') || 'datos'}: ${first.message}` : 'Datos no válidos', 'validation');
  }
  return r.data;
}

export function toPublicUser(row: any): PublicUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    mfaEnabled: !!row.mfa_enabled,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function userFromToken(db: Db, token: string | undefined): Promise<AuthUser | null> {
  if (!token || token.length > 200) return null;
  const { rows } = await db.query(
    `SELECT u.*, s.id AS auth_session_id, s.mfa_pending
       FROM auth_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
  if (!rows[0]) return null;
  return { ...toPublicUser(rows[0]), authSessionId: rows[0].auth_session_id, mfaPending: rows[0].mfa_pending };
}

export async function createAuthSession(
  db: Db,
  config: Config,
  reply: FastifyReply,
  req: FastifyRequest,
  userId: string,
  mfaPending: boolean,
) {
  const token = randomToken(32);
  await db.query(
    `INSERT INTO auth_sessions (user_id, token_hash, mfa_pending, expires_at, user_agent, ip)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4), $5, $6)`,
    [userId, sha256(token), mfaPending, mfaPending ? 1 : config.sessionTtlHours, String(req.headers['user-agent'] ?? '').slice(0, 300), req.ip],
  );
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: (mfaPending ? 1 : config.sessionTtlHours) * 3600,
  });
}

export function registerAuthHooks(app: FastifyInstance, db: Db, config: Config) {
  app.decorateRequest('user', null);

  const allowedOrigin = new URL(config.publicUrl).origin;
  app.addHook('onRequest', async (req) => {
    // Protección CSRF: las peticiones que modifican estado deben venir de nuestro origen.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.url.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin && origin !== allowedOrigin && !isSameHost(origin, req.headers.host)) {
        throw new HttpError(403, 'Origen no permitido', 'bad_origin');
      }
    }
    if (req.url.startsWith('/api/') || req.url.startsWith('/ws')) {
      req.user = await userFromToken(db, req.cookies?.[SESSION_COOKIE]);
    }
  });
}

export function isSameHost(origin: string, host: string | undefined) {
  try {
    return !!host && new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** preHandler: exige sesión completa (MFA verificado) y, opcionalmente, un rol. */
export function requireUser(role?: Role) {
  return async (req: FastifyRequest) => {
    if (!req.user || req.user.mfaPending) throw new HttpError(401, 'Inicia sesión para continuar', 'unauthenticated');
    if (role && req.user.role !== role) throw new HttpError(403, 'No tienes permiso para esta acción', 'forbidden');
  };
}

export function me(req: FastifyRequest): AuthUser {
  if (!req.user) throw new HttpError(401, 'Inicia sesión para continuar', 'unauthenticated');
  return req.user;
}

/* --------------------------------- auditoría --------------------------------- */

export interface AuditEvent {
  actorId?: string | null;
  subjectId?: string | null;
  sessionId?: string | null;
  type: string;
  detail?: Record<string, unknown>;
  ip?: string | null;
}

/** Registra conexiones y cambios de permisos. Nunca contenido, teclas ni URLs visitadas. */
export async function audit(db: Db, e: AuditEvent) {
  try {
    await db.query(
      'INSERT INTO audit_events (actor_id, subject_id, session_id, type, detail, ip) VALUES ($1,$2,$3,$4,$5,$6)',
      [e.actorId ?? null, e.subjectId ?? null, e.sessionId ?? null, e.type, JSON.stringify(e.detail ?? {}), e.ip ?? null],
    );
  } catch (err) {
    console.error('[audit] no se pudo registrar', e.type, (err as Error).message);
  }
}

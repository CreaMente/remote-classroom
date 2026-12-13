import crypto from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';
import type {
  AccessLevel,
  AgentToApiMessage,
  BrowserStatus,
  DialogInfo,
  GrantStatus,
  GrantView,
  InputMessage,
  NoticeLevel,
  ServerMessage,
  SessionSettings,
  SessionSnapshot,
  TabInfo,
  Viewport,
} from '@rc/shared';
import { audit, type AuthUser } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import type { AgentEndpoint, BrowserDriver } from './drivers.js';

/* ============================================================================
 * Pasarela en tiempo real + coordinador de sesiones.
 *
 * Toda la pantalla y toda la entrada pasan por aquí. Esta es la capa de
 * autorización: en CADA mensaje se comprueba el permiso vigente del emisor.
 * Ocultar botones en la interfaz no se considera una medida de seguridad.
 * ========================================================================== */

const mods = z
  .object({ alt: z.boolean().optional(), ctrl: z.boolean().optional(), meta: z.boolean().optional(), shift: z.boolean().optional() })
  .default({});
const coord = z.number().finite().min(0).max(1);

const inputSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('mouse'),
    action: z.enum(['move', 'down', 'up']),
    x: coord,
    y: coord,
    button: z.enum(['none', 'left', 'middle', 'right']),
    buttons: z.number().int().min(0).max(31),
    clickCount: z.number().int().min(0).max(3),
    mods,
  }),
  z.object({ t: z.literal('wheel'), x: coord, y: coord, dx: z.number().finite(), dy: z.number().finite(), mods }),
  z.object({
    t: z.literal('key'),
    action: z.enum(['down', 'up']),
    key: z.string().max(32),
    code: z.string().max(32),
    keyCode: z.number().int().min(0).max(1024),
    text: z.string().max(4).optional(),
    location: z.number().int().min(0).max(3),
    repeat: z.boolean(),
    mods,
  }),
  z.object({ t: z.literal('text'), text: z.string().max(20_000), paste: z.boolean().optional() }),
  z.object({ t: z.literal('nav'), action: z.enum(['go', 'back', 'forward', 'reload', 'stop']), url: z.string().max(4096).optional() }),
  z.object({ t: z.literal('tab'), action: z.enum(['new', 'close', 'activate']), id: z.string().max(64).optional(), url: z.string().max(4096).optional() }),
  z.object({ t: z.literal('dialog'), accept: z.boolean(), promptText: z.string().max(2000).optional() }),
]);

const controlSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('join'), sessionId: z.string().uuid() }),
  z.object({ t: z.literal('leave') }),
  z.object({ t: z.literal('ping'), ts: z.number() }),
  z.object({ t: z.literal('copy') }),
  z.object({ t: z.literal('requestAccess'), control: z.boolean() }),
  z.object({ t: z.literal('setMode'), mode: z.enum(['observe', 'control']) }),
  z.object({ t: z.literal('withdraw') }),
  z.object({ t: z.literal('grant'), teacherId: z.string().uuid(), status: z.enum(['active', 'paused']), allowControl: z.boolean() }),
  z.object({ t: z.literal('revoke'), teacherId: z.string().uuid() }),
  z.object({
    t: z.literal('settings'),
    settings: z.object({ clipboardStudent: z.boolean().optional(), clipboardTeacher: z.boolean().optional() }),
  }),
  z.object({ t: z.literal('browser'), action: z.enum(['restart', 'stop']) }),
]);

const INPUT_TYPES = new Set(['mouse', 'wheel', 'key', 'text', 'nav', 'tab', 'dialog']);

const NET_ERRORS: Record<string, string> = {
  'net::ERR_NAME_NOT_RESOLVED': 'No se encontró el sitio. Revisa la dirección.',
  'net::ERR_INTERNET_DISCONNECTED': 'El navegador remoto no tiene conexión a Internet.',
  'net::ERR_CONNECTION_REFUSED': 'El sitio rechazó la conexión.',
  'net::ERR_CONNECTION_TIMED_OUT': 'El sitio tardó demasiado en responder.',
  'net::ERR_TIMED_OUT': 'El sitio tardó demasiado en responder.',
  'net::ERR_TUNNEL_CONNECTION_FAILED': 'No se pudo conectar: la dirección está bloqueada por seguridad o no es accesible.',
  'net::ERR_PROXY_CONNECTION_FAILED': 'No se pudo conectar con el sitio.',
  'net::ERR_BLOCKED_BY_CLIENT': 'El navegador remoto bloqueó esta dirección.',
  'net::ERR_BLOCKED_BY_RESPONSE': 'Este sitio no permite mostrarse de esta forma.',
  'net::ERR_CERT_AUTHORITY_INVALID': 'El certificado de seguridad del sitio no es válido.',
  'net::ERR_CERT_COMMON_NAME_INVALID': 'El certificado de seguridad no corresponde a este sitio.',
  'net::ERR_SSL_PROTOCOL_ERROR': 'No se pudo establecer una conexión segura con el sitio.',
  'net::ERR_TOO_MANY_REDIRECTS': 'El sitio redirige demasiadas veces.',
};

interface Client {
  id: string;
  ws: WebSocket;
  user: AuthUser;
  ip: string;
  session: LiveSession | null;
  isOwner: boolean;
  needsFrame: boolean;
  lastDenied: number;
  rateWindow: number;
  rateCount: number;
}

interface Grant {
  teacherId: string;
  teacherName: string;
  teacherEmail: string;
  status: GrantStatus;
  allowControl: boolean;
  requestedControl: boolean;
  mode: 'observe' | 'control';
  since: Date;
  disconnectTimer?: NodeJS.Timeout;
}

interface AgentConn {
  endpoint: AgentEndpoint;
  ws: WebSocket;
  intentionalStop: boolean;
  casting: boolean;
}

class LiveSession {
  clients = new Set<Client>();
  grants = new Map<string, Grant>();
  browserStatus: BrowserStatus = 'stopped';
  browserError?: string;
  agent: AgentConn | null = null;
  tabs: TabInfo[] = [];
  viewport: Viewport | null = null;
  lastFrame: Buffer | null = null;
  dialog: DialogInfo | null = null;
  copyRequests = new Map<string, Client>();
  idleTimer?: NodeJS.Timeout;
  offlineTimer?: NodeJS.Timeout;
  snapshotTimer?: NodeJS.Timeout;

  constructor(
    public readonly id: string,
    public readonly studentId: string,
    public studentName: string,
    public readonly profileKey: string,
    public settings: SessionSettings,
  ) {}

  get studentOnline() {
    for (const c of this.clients) if (c.isOwner) return true;
    return false;
  }

  teacherClients(teacherId: string) {
    return [...this.clients].filter((c) => !c.isOwner && c.user.id === teacherId);
  }
}

const MAX_BUFFERED = 1_500_000;
const MAX_MSGS_PER_SEC = 400;

export class Gateway {
  private sessions = new Map<string, LiveSession>();
  private clients = new Set<Client>();
  private frameTimer: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly driver: BrowserDriver,
  ) {
    // Reenvía el último frame a clientes que se saltaron alguno por ir lentos.
    this.frameTimer = setInterval(() => {
      for (const c of this.clients) {
        const s = c.session;
        if (c.needsFrame && s?.lastFrame && c.ws.bufferedAmount < MAX_BUFFERED / 2 && this.canView(c)) {
          c.needsFrame = false;
          c.ws.send(s.lastFrame, { binary: true });
        }
      }
    }, 80);
  }

  /* ------------------------------ consultas REST ------------------------------ */

  activeBrowsers() {
    let n = 0;
    for (const s of this.sessions.values()) if (s.browserStatus === 'running' || s.browserStatus === 'starting') n++;
    return n;
  }

  stats() {
    return { sessions: this.sessions.size, clients: this.clients.size, activeBrowsers: this.activeBrowsers(), maxBrowsers: this.config.browser.maxActive };
  }

  liveInfo(sessionId: string, teacherId?: string) {
    const s = this.sessions.get(sessionId);
    if (!s) return { studentOnline: false, browserStatus: 'stopped' as BrowserStatus, access: 'none' as AccessLevel };
    const g = teacherId ? s.grants.get(teacherId) : undefined;
    return {
      studentOnline: s.studentOnline,
      browserStatus: s.browserStatus,
      access: (g ? (g.status === 'active' ? (g.allowControl && g.mode === 'control' ? 'control' : 'observe') : g.status) : 'none') as AccessLevel,
    };
  }

  /** Al desvincular profesor y alumno: corta cualquier acceso vivo y expulsa al profesor. */
  unlink(studentId: string, teacherId: string) {
    const s = this.findByStudent(studentId);
    if (!s) return;
    this.removeGrant(s, teacherId, 'El vínculo con este alumno se eliminó.');
    for (const c of s.teacherClients(teacherId)) {
      this.send(c, { t: 'left' });
      this.leave(c);
    }
  }

  /** Detiene el navegador y expulsa a todos (borrado de cuenta o de perfil). */
  async terminateStudent(studentId: string, reason: string) {
    const s = this.findByStudent(studentId);
    if (!s) return;
    for (const teacherId of [...s.grants.keys()]) this.removeGrant(s, teacherId, reason);
    for (const c of [...s.clients]) {
      this.notice(c, 'warn', 'session_closed', reason);
      this.send(c, { t: 'left' });
      this.leave(c);
    }
    await this.stopBrowser(s, 'terminated');
    this.sessions.delete(s.id);
  }

  closeUserSockets(userId: string, opts?: { onlyAuthSessionId?: string; exceptAuthSessionId?: string }) {
    for (const c of [...this.clients]) {
      if (c.user.id !== userId) continue;
      if (opts?.onlyAuthSessionId && c.user.authSessionId !== opts.onlyAuthSessionId) continue;
      if (opts?.exceptAuthSessionId && c.user.authSessionId === opts.exceptAuthSessionId) continue;
      c.ws.close(4401, 'logout');
    }
  }

  async shutdown() {
    clearInterval(this.frameTimer);
    for (const c of this.clients) c.ws.close(1001, 'server shutdown');
    await Promise.all([...this.sessions.values()].map((s) => this.stopBrowser(s, 'server_shutdown')));
  }

  private findByStudent(studentId: string) {
    for (const s of this.sessions.values()) if (s.studentId === studentId) return s;
    return undefined;
  }

  /* -------------------------------- conexiones -------------------------------- */

  handleConnection(ws: WebSocket, user: AuthUser, ip: string) {
    const c: Client = {
      id: crypto.randomUUID(),
      ws,
      user,
      ip,
      session: null,
      isOwner: false,
      needsFrame: false,
      lastDenied: 0,
      rateWindow: Date.now(),
      rateCount: 0,
    };
    this.clients.add(c);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const now = Date.now();
      if (now - c.rateWindow > 1000) {
        c.rateWindow = now;
        c.rateCount = 0;
      }
      if (++c.rateCount > MAX_MSGS_PER_SEC) return;
      let raw: unknown;
      try {
        raw = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.onMessage(c, raw).catch((e) => {
        console.error('[gateway] error', e);
        this.notice(c, 'error', 'internal', 'Ocurrió un error inesperado.');
      });
    });
    ws.on('close', () => {
      this.leave(c);
      this.clients.delete(c);
    });
    ws.on('error', () => ws.close());
  }

  private async onMessage(c: Client, raw: unknown) {
    const type = (raw as any)?.t;
    if (INPUT_TYPES.has(type)) {
      const parsed = inputSchema.safeParse(raw);
      if (parsed.success) this.input(c, parsed.data as InputMessage);
      return;
    }
    const parsed = controlSchema.safeParse(raw);
    if (!parsed.success) return;
    const msg = parsed.data;
    switch (msg.t) {
      case 'join':
        return this.join(c, msg.sessionId);
      case 'leave':
        this.leave(c);
        return this.send(c, { t: 'left' });
      case 'ping':
        return this.send(c, { t: 'pong', ts: msg.ts });
      case 'copy':
        return this.copy(c);
      case 'requestAccess':
        return this.requestAccess(c, msg.control);
      case 'setMode':
        return this.setMode(c, msg.mode);
      case 'withdraw':
        return this.withdraw(c);
      case 'grant':
        return this.grant(c, msg.teacherId, msg.status, msg.allowControl);
      case 'revoke':
        return this.revoke(c, msg.teacherId);
      case 'settings':
        return this.updateSettings(c, msg.settings);
      case 'browser':
        return this.browserAction(c, msg.action);
    }
  }

  private async join(c: Client, sessionId: string) {
    if (c.session?.id === sessionId) return this.sendSnapshot(c);
    this.leave(c);
    const { rows } = await this.db.query(
      `SELECT bs.*, u.name AS student_name FROM browser_sessions bs JOIN users u ON u.id = bs.student_id WHERE bs.id = $1`,
      [sessionId],
    );
    const row = rows[0];
    if (!row) return this.notice(c, 'error', 'not_found', 'La sesión no existe.');
    const isOwner = c.user.role === 'student' && row.student_id === c.user.id;
    if (!isOwner) {
      if (c.user.role !== 'teacher') return this.notice(c, 'error', 'forbidden', 'No tienes acceso a esta sesión.');
      const enr = await this.db.query('SELECT 1 FROM enrollments WHERE teacher_id = $1 AND student_id = $2', [c.user.id, row.student_id]);
      if (!enr.rowCount) return this.notice(c, 'error', 'forbidden', 'Este alumno no está vinculado a tu cuenta.');
    }

    let s = this.sessions.get(sessionId);
    if (!s) {
      s = new LiveSession(row.id, row.student_id, row.student_name, row.profile_key, {
        clipboardStudent: row.clipboard_student,
        clipboardTeacher: row.clipboard_teacher,
      });
      this.sessions.set(sessionId, s);
    }
    s.studentName = row.student_name;
    const wasOnline = s.studentOnline;
    c.session = s;
    c.isOwner = isOwner;
    s.clients.add(c);
    clearTimeout(s.idleTimer);

    if (isOwner) {
      clearTimeout(s.offlineTimer);
      if (!wasOnline) void audit(this.db, { actorId: c.user.id, sessionId: s.id, type: 'student_connected', ip: c.ip });
      void this.ensureBrowser(s);
    } else {
      const g = s.grants.get(c.user.id);
      if (g?.disconnectTimer) {
        clearTimeout(g.disconnectTimer);
        g.disconnectTimer = undefined;
      }
      void audit(this.db, { actorId: c.user.id, subjectId: s.studentId, sessionId: s.id, type: 'teacher_joined', ip: c.ip });
    }

    this.broadcast(s);
    this.sendSnapshot(c);
    this.afterAccessChange(s, c);
  }

  private leave(c: Client) {
    const s = c.session;
    if (!s) return;
    s.clients.delete(c);
    c.session = null;
    c.needsFrame = false;
    for (const [id, client] of s.copyRequests) if (client === c) s.copyRequests.delete(id);

    if (c.isOwner) {
      if (!s.studentOnline) {
        void audit(this.db, { actorId: c.user.id, sessionId: s.id, type: 'student_disconnected', ip: c.ip });
        // Si el alumno no está presente, nadie puede seguir observando/controlando sus cuentas.
        clearTimeout(s.offlineTimer);
        s.offlineTimer = setTimeout(() => {
          if (s.studentOnline) return;
          for (const teacherId of [...s.grants.keys()]) {
            this.removeGrant(s, teacherId, 'El alumno salió de la sesión; el acceso terminó.');
            void audit(this.db, { subjectId: teacherId, sessionId: s.id, type: 'access_ended', detail: { reason: 'student_offline' } });
          }
        }, this.config.browser.offlineRevokeSeconds * 1000);
      }
    } else if (!s.teacherClients(c.user.id).length) {
      const g = s.grants.get(c.user.id);
      if (g?.status === 'pending') {
        this.removeGrant(s, c.user.id, 'Solicitud cancelada');
      } else if (g) {
        clearTimeout(g.disconnectTimer);
        g.disconnectTimer = setTimeout(() => {
          if (s.teacherClients(g.teacherId).length) return;
          this.removeGrant(s, g.teacherId, 'Te desconectaste de la sesión.');
          void audit(this.db, { actorId: g.teacherId, subjectId: s.studentId, sessionId: s.id, type: 'access_ended', detail: { reason: 'teacher_disconnected' } });
        }, this.config.browser.teacherReconnectSeconds * 1000);
      }
    }

    if (!s.clients.size) {
      clearTimeout(s.idleTimer);
      s.idleTimer = setTimeout(async () => {
        if (s.clients.size) return;
        await this.stopBrowser(s, 'idle');
        if (!s.clients.size && !s.grants.size) this.sessions.delete(s.id);
      }, this.config.browser.idleStopMinutes * 60_000);
    }
    this.broadcast(s);
    this.updateCast(s);
  }

  /* -------------------------------- permisos ---------------------------------- */

  private access(c: Client): AccessLevel {
    const s = c.session;
    if (!s) return 'none';
    if (c.isOwner) return 'full';
    const g = s.grants.get(c.user.id);
    if (!g) return 'none';
    if (g.status !== 'active') return g.status;
    return g.allowControl && g.mode === 'control' ? 'control' : 'observe';
  }

  private canView(c: Client) {
    const a = this.access(c);
    return a === 'full' || a === 'control' || a === 'observe';
  }

  private canControl(c: Client) {
    const a = this.access(c);
    return a === 'full' || a === 'control';
  }

  private clipboardAllowed(c: Client) {
    const s = c.session;
    if (!s) return false;
    return c.isOwner ? s.settings.clipboardStudent : s.settings.clipboardTeacher;
  }

  private requestAccess(c: Client, control: boolean) {
    const s = c.session;
    if (!s || c.isOwner || c.user.role !== 'teacher') return;
    if (!s.studentOnline) {
      return this.notice(c, 'warn', 'student_offline', 'El alumno no está conectado. Pídele que abra su sesión para poder aprobar tu acceso.');
    }
    let g = s.grants.get(c.user.id);
    if (!g) {
      g = {
        teacherId: c.user.id,
        teacherName: c.user.name,
        teacherEmail: c.user.email,
        status: 'pending',
        allowControl: false,
        requestedControl: control,
        mode: 'observe',
        since: new Date(),
      };
      s.grants.set(c.user.id, g);
      void audit(this.db, { actorId: c.user.id, subjectId: s.studentId, sessionId: s.id, type: 'access_requested', detail: { control }, ip: c.ip });
    } else if (g.status === 'pending') {
      g.requestedControl = g.requestedControl || control;
    } else if (control && !g.allowControl) {
      g.requestedControl = true;
      void audit(this.db, { actorId: c.user.id, subjectId: s.studentId, sessionId: s.id, type: 'control_requested', ip: c.ip });
    } else {
      return;
    }
    for (const o of s.clients) {
      if (o.isOwner) this.send(o, { t: 'accessRequest', teacherId: c.user.id, teacherName: c.user.name, control: g.requestedControl });
    }
    this.broadcast(s);
  }

  private grant(c: Client, teacherId: string, status: 'active' | 'paused', allowControl: boolean) {
    const s = c.session;
    if (!s || !c.isOwner) return;
    const g = s.grants.get(teacherId);
    if (!g) return this.notice(c, 'warn', 'no_request', 'Ese profesor ya no está solicitando acceso.');
    const wasPending = g.status === 'pending';
    const hadControl = g.allowControl;
    g.status = status;
    g.allowControl = allowControl;
    if (!allowControl) g.mode = 'observe';
    else if (g.requestedControl || wasPending) g.mode = g.requestedControl ? 'control' : 'observe';
    g.requestedControl = false;
    const type = wasPending
      ? 'access_granted'
      : status === 'paused'
        ? 'access_paused'
        : hadControl && !allowControl
          ? 'control_revoked'
          : !hadControl && allowControl
            ? 'control_granted'
            : 'access_resumed';
    void audit(this.db, { actorId: c.user.id, subjectId: teacherId, sessionId: s.id, type, detail: { status, control: allowControl }, ip: c.ip });
    this.broadcast(s);
    for (const t of s.teacherClients(teacherId)) this.afterAccessChange(s, t);
    this.updateCast(s);
  }

  private revoke(c: Client, teacherId: string) {
    const s = c.session;
    if (!s || !c.isOwner || !s.grants.has(teacherId)) return;
    const wasPending = s.grants.get(teacherId)!.status === 'pending';
    this.removeGrant(s, teacherId, wasPending ? 'El alumno rechazó tu solicitud.' : 'El alumno retiró tu acceso.');
    void audit(this.db, { actorId: c.user.id, subjectId: teacherId, sessionId: s.id, type: wasPending ? 'access_denied' : 'access_revoked', ip: c.ip });
  }

  private setMode(c: Client, mode: 'observe' | 'control') {
    const s = c.session;
    if (!s || c.isOwner) return;
    const g = s.grants.get(c.user.id);
    if (!g || g.status !== 'active') return;
    if (mode === 'control' && !g.allowControl) {
      return this.notice(c, 'warn', 'control_not_allowed', 'El alumno solo autorizó observación. Solicita control si lo necesitas.');
    }
    if (g.mode === mode) return;
    g.mode = mode;
    void audit(this.db, { actorId: c.user.id, subjectId: s.studentId, sessionId: s.id, type: 'mode_changed', detail: { mode }, ip: c.ip });
    this.broadcast(s);
  }

  private withdraw(c: Client) {
    const s = c.session;
    if (!s || c.isOwner || !s.grants.has(c.user.id)) return;
    this.removeGrant(s, c.user.id, null);
    void audit(this.db, { actorId: c.user.id, subjectId: s.studentId, sessionId: s.id, type: 'access_withdrawn', ip: c.ip });
  }

  /** Revocación inmediata: desde este instante no se reenvía ni imagen ni entrada. */
  private removeGrant(s: LiveSession, teacherId: string, reason: string | null) {
    const g = s.grants.get(teacherId);
    if (!g) return;
    clearTimeout(g.disconnectTimer);
    s.grants.delete(teacherId);
    for (const t of s.teacherClients(teacherId)) {
      t.needsFrame = false;
      for (const [id, client] of s.copyRequests) if (client === t) s.copyRequests.delete(id);
      if (reason) this.send(t, { t: 'revoked', reason });
    }
    this.broadcast(s);
    this.updateCast(s);
  }

  private async updateSettings(c: Client, patch: Partial<SessionSettings>) {
    const s = c.session;
    if (!s || !c.isOwner) return;
    s.settings = { ...s.settings, ...patch };
    await this.db.query('UPDATE browser_sessions SET clipboard_student = $2, clipboard_teacher = $3 WHERE id = $1', [
      s.id,
      s.settings.clipboardStudent,
      s.settings.clipboardTeacher,
    ]);
    void audit(this.db, { actorId: c.user.id, sessionId: s.id, type: 'settings_changed', detail: { ...s.settings }, ip: c.ip });
    this.broadcast(s);
  }

  private async browserAction(c: Client, action: 'restart' | 'stop') {
    const s = c.session;
    if (!s || !c.isOwner) return;
    await this.stopBrowser(s, action === 'restart' ? 'restart' : 'user_stop');
    if (action === 'restart') await this.ensureBrowser(s);
  }

  /* -------------------------------- entrada ----------------------------------- */

  private input(c: Client, msg: InputMessage) {
    const s = c.session;
    if (!s) return;
    if (!this.canControl(c)) {
      const now = Date.now();
      if (now - c.lastDenied > 3000 && msg.t !== 'mouse') {
        c.lastDenied = now;
        this.notice(c, 'warn', 'no_control', 'No tienes permiso de control en este momento.');
      }
      return;
    }
    if (msg.t === 'text' && msg.paste && !this.clipboardAllowed(c)) {
      return this.notice(c, 'warn', 'clipboard_disabled', 'Pegar desde tu equipo está desactivado para esta sesión.');
    }
    if ((msg.t === 'tab' && msg.action !== 'new' && !msg.id) || (msg.t === 'nav' && msg.action === 'go' && !msg.url)) return;
    const agent = s.agent;
    if (!agent || agent.ws.readyState !== WebSocket.OPEN) return;
    agent.ws.send(JSON.stringify(msg));
  }

  private copy(c: Client) {
    const s = c.session;
    if (!s?.agent || !this.canControl(c)) return;
    if (!this.clipboardAllowed(c)) return this.notice(c, 'warn', 'clipboard_disabled', 'Copiar hacia tu equipo está desactivado para esta sesión.');
    const reqId = crypto.randomUUID();
    s.copyRequests.set(reqId, c);
    setTimeout(() => s.copyRequests.delete(reqId), 5000);
    s.agent.ws.send(JSON.stringify({ t: 'copy', reqId }));
  }

  /* --------------------------- navegador / agente ----------------------------- */

  private async ensureBrowser(s: LiveSession) {
    if (s.browserStatus === 'running' || s.browserStatus === 'starting') return;
    if (this.activeBrowsers() >= this.config.browser.maxActive) {
      s.browserStatus = 'error';
      s.browserError = 'Se alcanzó la capacidad máxima de navegadores activos. Inténtalo de nuevo en unos minutos.';
      this.broadcast(s);
      return;
    }
    s.browserStatus = 'starting';
    s.browserError = undefined;
    this.broadcast(s);
    let endpoint: AgentEndpoint | undefined;
    try {
      endpoint = await this.driver.start(s.profileKey);
      const ws = new WebSocket(endpoint.url, { headers: { authorization: `Bearer ${endpoint.token}` }, maxPayload: 16 * 1024 * 1024 });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout conectando con el agente')), 10_000);
        ws.once('open', () => {
          clearTimeout(timer);
          resolve();
        });
        ws.once('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      const conn: AgentConn = { endpoint, ws, intentionalStop: false, casting: false };
      s.agent = conn;
      s.browserStatus = 'running';
      ws.on('message', (data, isBinary) => this.onAgentMessage(s, conn, data as Buffer, isBinary));
      ws.on('close', () => this.onAgentClosed(s, conn));
      ws.on('error', () => {});
      void endpoint.exited.then(() => this.onAgentClosed(s, conn));
      void this.db.query('UPDATE browser_sessions SET last_active_at = now() WHERE id = $1', [s.id]);
      void audit(this.db, { actorId: s.studentId, sessionId: s.id, type: 'browser_started', detail: { driver: this.driver.name } });
      this.updateCast(s);
      this.broadcast(s);
      if (!s.clients.size) {
        clearTimeout(s.idleTimer);
        s.idleTimer = setTimeout(() => void this.stopBrowser(s, 'idle'), this.config.browser.idleStopMinutes * 60_000);
      }
    } catch (e) {
      console.error('[gateway] no se pudo iniciar el navegador', e);
      await endpoint?.stop().catch(() => {});
      s.agent = null;
      s.browserStatus = 'error';
      s.browserError = 'No se pudo iniciar el navegador remoto. Pulsa «Reiniciar navegador» para intentarlo de nuevo.';
      this.broadcast(s);
    }
  }

  private onAgentClosed(s: LiveSession, conn: AgentConn) {
    if (s.agent !== conn) return;
    s.agent = null;
    s.lastFrame = null;
    s.tabs = [];
    s.dialog = null;
    if (conn.intentionalStop) {
      s.browserStatus = 'stopped';
    } else {
      s.browserStatus = 'error';
      s.browserError = 'El navegador remoto se cerró inesperadamente. Pulsa «Reiniciar navegador».';
      void conn.endpoint.stop().catch(() => {});
      void audit(this.db, { sessionId: s.id, type: 'browser_crashed' });
    }
    this.broadcast(s);
  }

  private async stopBrowser(s: LiveSession, reason: string) {
    const conn = s.agent;
    if (!conn) {
      if (s.browserStatus === 'error') {
        s.browserStatus = 'stopped';
        this.broadcast(s);
      }
      return;
    }
    conn.intentionalStop = true;
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify({ t: 'shutdown' }));
    await Promise.race([conn.endpoint.exited, new Promise((r) => setTimeout(r, 10_000))]);
    await conn.endpoint.stop().catch(() => {});
    conn.ws.terminate();
    if (s.agent === conn) {
      s.agent = null;
      s.lastFrame = null;
      s.tabs = [];
      s.dialog = null;
      s.browserStatus = 'stopped';
    }
    void audit(this.db, { actorId: s.studentId, sessionId: s.id, type: 'browser_stopped', detail: { reason } });
    this.broadcast(s);
  }

  private updateCast(s: LiveSession) {
    const agent = s.agent;
    if (!agent || agent.ws.readyState !== WebSocket.OPEN) return;
    const want = [...s.clients].some((c) => this.canView(c));
    if (agent.casting !== want) {
      agent.casting = want;
      agent.ws.send(JSON.stringify({ t: 'screencast', on: want }));
    }
  }

  private onAgentMessage(s: LiveSession, conn: AgentConn, data: Buffer, isBinary: boolean) {
    if (s.agent !== conn) return;
    if (isBinary) {
      if (data.length < 8) return;
      const w = data.readUInt16BE(0);
      const h = data.readUInt16BE(2);
      s.lastFrame = data;
      if (!s.viewport || s.viewport.width !== w || s.viewport.height !== h) {
        s.viewport = { width: w, height: h };
        this.broadcast(s);
      }
      for (const c of s.clients) {
        if (!this.canView(c)) continue;
        if (c.ws.bufferedAmount > MAX_BUFFERED) c.needsFrame = true;
        else {
          c.needsFrame = false;
          c.ws.send(data, { binary: true });
        }
      }
      return;
    }
    let msg: AgentToApiMessage;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (msg.t) {
      case 'tabs':
        s.tabs = msg.tabs;
        this.broadcast(s);
        return;
      case 'navError': {
        const friendly = NET_ERRORS[msg.error] ?? (msg.error.startsWith('net::') ? `No se pudo abrir la página (${msg.error.replace('net::', '')}).` : msg.error);
        let host = '';
        try {
          host = new URL(msg.url).host;
        } catch {
          /* noop */
        }
        this.noticeViewers(s, 'error', 'nav_error', host ? `${host}: ${friendly}` : friendly);
        return;
      }
      case 'blocked': {
        const text =
          msg.what === 'download'
            ? 'Las descargas están desactivadas en el navegador remoto.'
            : msg.what === 'upload'
              ? 'La subida de archivos está desactivada en el navegador remoto.'
              : msg.what === 'permission'
                ? 'El sitio pidió un permiso (cámara, micrófono, ubicación…) y fue denegado.'
                : msg.detail?.startsWith('Red interna')
                  ? 'Por seguridad, el navegador remoto no puede acceder a direcciones de red internas.'
                  : `Dirección no permitida${msg.detail ? `: ${msg.detail}` : ''}.`;
        this.noticeViewers(s, 'warn', `blocked_${msg.what}`, text);
        return;
      }
      case 'dialog':
        s.dialog = msg.dialog;
        for (const c of s.clients) if (this.canView(c)) this.send(c, { t: 'dialog', dialog: msg.dialog });
        return;
      case 'clipboard': {
        const c = s.copyRequests.get(msg.reqId);
        s.copyRequests.delete(msg.reqId);
        if (c && c.session === s && this.canControl(c) && this.clipboardAllowed(c)) this.send(c, { t: 'clipboard', text: msg.text });
        return;
      }
      case 'crashed':
        s.browserError = 'El navegador remoto se cerró inesperadamente. Pulsa «Reiniciar navegador».';
        return;
    }
  }

  /* --------------------------------- envío ------------------------------------ */

  /** Tras un cambio de permisos: entrega imagen/diálogo actual a quien acaba de obtener acceso. */
  private afterAccessChange(s: LiveSession, c: Client) {
    if (!this.canView(c)) return;
    if (s.lastFrame) c.ws.send(s.lastFrame, { binary: true });
    if (s.dialog) this.send(c, { t: 'dialog', dialog: s.dialog });
  }

  private snapshot(c: Client): SessionSnapshot | null {
    const s = c.session;
    if (!s) return null;
    const view = this.canView(c);
    const grants: GrantView[] = [...s.grants.values()]
      .filter((g) => c.isOwner || g.teacherId === c.user.id)
      .map((g) => ({
        teacherId: g.teacherId,
        teacherName: g.teacherName,
        teacherEmail: g.teacherEmail,
        status: g.status,
        allowControl: g.allowControl,
        requestedControl: g.requestedControl,
        mode: g.mode,
        connected: s.teacherClients(g.teacherId).length > 0,
        since: g.since.toISOString(),
      }));
    return {
      sessionId: s.id,
      student: { id: s.studentId, name: s.studentName },
      studentOnline: s.studentOnline,
      browser: { status: s.browserStatus, error: s.browserError },
      tabs: view ? s.tabs : [],
      viewport: view ? s.viewport : null,
      grants,
      settings: s.settings,
      you: { role: c.isOwner ? 'owner' : 'teacher', access: this.access(c) },
    };
  }

  private sendSnapshot(c: Client) {
    const snap = this.snapshot(c);
    if (snap) this.send(c, { t: 'snapshot', s: snap });
  }

  private broadcast(s: LiveSession) {
    if (s.snapshotTimer) return;
    s.snapshotTimer = setTimeout(() => {
      s.snapshotTimer = undefined;
      for (const c of s.clients) this.sendSnapshot(c);
    }, 20);
  }

  private send(c: Client, msg: ServerMessage) {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
  }

  private notice(c: Client, level: NoticeLevel, code: string, message: string) {
    this.send(c, { t: 'notice', level, code, message });
  }

  private noticeViewers(s: LiveSession, level: NoticeLevel, code: string, message: string) {
    for (const c of s.clients) if (this.canView(c)) this.notice(c, level, code, message);
  }
}

import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import WebSocket, { WebSocketServer } from 'ws';
import type { ServerMessage } from '@rc/shared';
import { buildApp, type App } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import type { AgentEndpoint, BrowserDriver } from '../src/drivers.js';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgres://classroom:classroom@localhost:5432/classroom_test';

/** Crea la base de datos de pruebas si no existe. */
export async function ensureTestDatabase() {
  const url = new URL(TEST_DB_URL);
  const dbName = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (!rowCount) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '')}"`);
  await admin.end();
}

/* --------------------------------------------------------------------------
 * Agente falso: implementa el protocolo del agente real (WS + token) y
 * registra todo lo que la API le reenvía. Así se verifica, sin Chromium,
 * que la pasarela NUNCA reenvía entrada ni imagen sin permiso.
 * ------------------------------------------------------------------------ */

export class FakeAgent {
  readonly token = crypto.randomBytes(16).toString('hex');
  received: any[] = [];
  casting = false;
  sock?: WebSocket;
  private wss!: WebSocketServer;
  private resolveExit!: (r: string) => void;
  readonly exited = new Promise<string>((r) => (this.resolveExit = r));
  stopped = false;

  constructor(readonly profileKey: string) {}

  async listen(): Promise<AgentEndpoint> {
    this.wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: (info: { req: { headers: Record<string, string | string[] | undefined> } }) =>
        info.req.headers.authorization === `Bearer ${this.token}`,
    });
    await new Promise<void>((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => {
      this.sock = ws;
      ws.send(JSON.stringify({ t: 'ready', version: 'fake' }));
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.t === 'screencast') this.casting = msg.on;
        if (msg.t === 'shutdown') void this.stop();
        else this.received.push(msg);
      });
    });
    const port = (this.wss.address() as AddressInfo).port;
    return { url: `ws://127.0.0.1:${port}/control`, token: this.token, exited: this.exited, stop: () => this.stop() };
  }

  inputs() {
    return this.received.filter((m) => ['mouse', 'wheel', 'key', 'text', 'nav', 'tab', 'dialog'].includes(m.t));
  }

  sendFrame(marker = 0) {
    const buf = Buffer.alloc(12);
    buf.writeUInt16BE(1280, 0);
    buf.writeUInt16BE(800, 2);
    buf.write('FAKEJPG', 4);
    buf.writeUInt8(marker, 11);
    this.sock?.send(buf, { binary: true });
  }

  send(msg: unknown) {
    this.sock?.send(JSON.stringify(msg));
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const c of this.wss.clients) c.terminate();
    await new Promise((r) => this.wss.close(() => r(null)));
    this.resolveExit('stopped');
  }
}

export class FakeDriver implements BrowserDriver {
  readonly name = 'fake';
  agents: FakeAgent[] = [];
  deleted: string[] = [];
  async start(profileKey: string) {
    const a = new FakeAgent(profileKey);
    this.agents.push(a);
    return a.listen();
  }
  async deleteProfile(profileKey: string) {
    this.deleted.push(profileKey);
  }
  latest(profileKey?: string) {
    const list = profileKey ? this.agents.filter((a) => a.profileKey === profileKey) : this.agents;
    return list[list.length - 1];
  }
}

/* ------------------------------ Servidor de prueba ------------------------------ */

export interface TestServer {
  app: App;
  base: string;
  config: Config;
  driver: BrowserDriver;
  close: () => Promise<void>;
}

export async function startServer(env: Record<string, string> = {}, driver: BrowserDriver = new FakeDriver()): Promise<TestServer> {
  await ensureTestDatabase();
  const config = loadConfig({
    DATABASE_URL: TEST_DB_URL,
    PUBLIC_URL: 'http://127.0.0.1:1',
    OFFLINE_REVOKE_SECONDS: '1',
    TEACHER_RECONNECT_SECONDS: '1',
    MAX_ACTIVE_BROWSERS: '100',
    WEB_DIST: 'does-not-exist',
    ...env,
  });
  const app = await buildApp(config, { driver, logger: false, rateLimit: false });
  await app.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.app.server.address() as AddressInfo).port;
  return { app, base: `http://127.0.0.1:${port}`, config, driver, close: () => app.close() };
}

/* ------------------------------- Cliente HTTP/WS ------------------------------- */

export class Client {
  cookie = '';
  constructor(readonly base: string) {}

  async req(method: string, path: string, body?: unknown) {
    const res = await fetch(this.base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) {
      const m = set.match(/rc_session=([^;]*)/);
      if (m) this.cookie = m[1] ? `rc_session=${m[1]}` : '';
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }
  get(path: string) {
    return this.req('GET', path);
  }
  post(path: string, body: unknown = {}) {
    return this.req('POST', path, body);
  }
  del(path: string, body?: unknown) {
    return this.req('DELETE', path, body);
  }

  async ws(): Promise<Socket> {
    const url = this.base.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(url, { headers: this.cookie ? { cookie: this.cookie } : {} });
    const sock = new Socket(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
      ws.once('close', (code) => reject(new Error(`closed ${code}`)));
    });
    return sock;
  }
}

let counter = 0;
export function uniqueEmail(prefix: string) {
  return `${prefix}.${Date.now().toString(36)}.${counter++}.${crypto.randomBytes(3).toString('hex')}@example.test`;
}

export const PASSWORD = 'contraseña-segura-123';

export async function registerUser(base: string, role: 'student' | 'teacher', extra: Record<string, unknown> = {}) {
  const c = new Client(base);
  const email = uniqueEmail(role);
  const r = await c.post('/api/auth/register', { email, password: PASSWORD, name: role === 'teacher' ? 'Prof. Ana' : 'Alumno Luis', role, ...extra });
  if (r.status !== 200) throw new Error(`register failed ${r.status} ${JSON.stringify(r.body)}`);
  return { client: c, user: r.body.user as { id: string; email: string; role: string }, email, res: r };
}

export class Socket {
  messages: ServerMessage[] = [];
  frames: Buffer[] = [];
  closed: number | null = null;
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) this.frames.push(data as Buffer);
      else this.messages.push(JSON.parse(data.toString()));
    });
    ws.on('close', (code) => (this.closed = code));
  }
  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }
  last<T extends ServerMessage['t']>(t: T): Extract<ServerMessage, { t: T }> | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i].t === t) return this.messages[i] as any;
    return undefined;
  }
  snapshot() {
    return this.last('snapshot')?.s;
  }
  has(pred: (m: ServerMessage) => boolean) {
    return this.messages.some(pred);
  }
  close() {
    this.ws.close();
  }
}

export async function waitFor<T>(fn: () => T | undefined | null | false, timeout = 3000, label = 'condición'): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - start > timeout) throw new Error(`Timeout esperando: ${label}`);
    await sleep(15);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

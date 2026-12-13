import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentToApiMessage, ApiToAgentMessage } from '@rc/shared';
import { RemoteBrowser } from './browser.js';
import { startEgressProxy } from './egress-proxy.js';

/**
 * Agente de navegador. Un proceso (o contenedor) = un alumno = un perfil Chromium.
 *
 * Expone un único canal WebSocket interno, autenticado con AGENT_TOKEN, al que solo
 * se conecta la API. La API es quien decide qué usuario puede ver o controlar:
 * el agente nunca habla directamente con los navegadores de alumnos o profesores.
 */

const VERSION = '1.0.0';
const env = process.env;

function required(name: string): string {
  const v = env[name];
  if (!v) {
    console.error(`[agent] Falta la variable ${name}`);
    process.exit(2);
  }
  return v;
}

function findChrome(): string {
  const candidates = [
    env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ].filter(Boolean) as string[];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  console.error('[agent] No se encontró Chromium. Define CHROME_PATH.');
  process.exit(2);
}

function hasXvfb(): boolean {
  return ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].some((p) => fs.existsSync(p));
}

const token = required('AGENT_TOKEN');
const profileDir = required('PROFILE_DIR');
const host = env.AGENT_HOST ?? '127.0.0.1';
const port = Number(env.AGENT_PORT ?? 0);
const headlessEnv = (env.BROWSER_HEADLESS ?? 'auto').toLowerCase();
const headless = headlessEnv === 'true' || (headlessEnv === 'auto' && !hasXvfb());
const debug = env.AGENT_DEBUG === '1';

const tokenHash = crypto.createHash('sha256').update(token).digest();
function tokenOk(header: string | undefined): boolean {
  const m = header?.match(/^Bearer (.+)$/);
  if (!m) return false;
  const h = crypto.createHash('sha256').update(m[1]).digest();
  return crypto.timingSafeEqual(h, tokenHash);
}

let api: WebSocket | null = null;

function sendJson(msg: AgentToApiMessage) {
  if (api && api.readyState === api.OPEN) api.send(JSON.stringify(msg));
}

const maxFps = Math.min(60, Math.max(1, Number(env.MAX_FPS ?? 15) || 15));
const minFrameInterval = Math.floor(1000 / maxFps);

async function main() {
  const proxy = await startEgressProxy({
    allowPrivateNetwork: env.ALLOW_PRIVATE_NETWORK === 'true',
    onBlocked: (h) => sendJson({ t: 'blocked', what: 'url', detail: `Red interna bloqueada: ${h}` }),
  });

  const browser = new RemoteBrowser({
    chromePath: findChrome(),
    profileDir,
    width: Number(env.VIEWPORT_WIDTH ?? 1280),
    height: Number(env.VIEWPORT_HEIGHT ?? 800),
    jpegQuality: Number(env.JPEG_QUALITY ?? 60),
    refineQuality: Number(env.REFINE_QUALITY ?? 85),
    headless,
    noSandbox: env.CHROME_NO_SANDBOX === 'true',
    proxyPort: proxy.port,
    searchUrl: env.SEARCH_URL ?? 'https://www.google.com/search?q=',
    lang: env.BROWSER_LANG ?? 'es-ES',
    debug,
  });

  // Límite estricto de fps: si llega un frame antes de tiempo se guarda como «pendiente»
  // (gana el más reciente) y se envía al cumplirse el intervalo, para no perder el estado final.
  let lastSentAt = 0;
  let pending: { jpeg: Buffer; w: number; h: number; ack: () => void } | null = null;
  let flushTimer: NodeJS.Timeout | null = null;

  const sendFrame = (jpeg: Buffer, w: number, h: number, ack: () => void) => {
    const ws = api;
    if (!ws || ws.readyState !== ws.OPEN) return ack();
    const header = Buffer.alloc(4);
    header.writeUInt16BE(Math.min(65535, w), 0);
    header.writeUInt16BE(Math.min(65535, h), 2);
    ws.send(Buffer.concat([header, jpeg]), { binary: true });
    lastSentAt = Date.now();
    // Control de flujo: solo pedimos el siguiente frame cuando el canal se ha vaciado.
    const started = Date.now();
    const waitDrain = () => {
      if (!api || api.bufferedAmount < 512 * 1024 || Date.now() - started > 1500) ack();
      else setTimeout(waitDrain, 10);
    };
    waitDrain();
  };

  const flush = () => {
    flushTimer = null;
    if (!pending) return;
    const p = pending;
    pending = null;
    sendFrame(p.jpeg, p.w, p.h, p.ack);
  };

  browser.on('frame', (jpeg: Buffer, w: number, h: number, ack: () => void) => {
    const wait = lastSentAt + minFrameInterval - Date.now();
    if (wait <= 0 && !pending) return sendFrame(jpeg, w, h, ack);
    if (pending) pending.ack(); // se descarta el pendiente anterior
    pending = { jpeg, w, h, ack };
    if (!flushTimer) flushTimer = setTimeout(flush, Math.max(0, wait));
  });
  browser.on('tabs', (tabs) => sendJson({ t: 'tabs', tabs }));
  browser.on('message', (m: AgentToApiMessage) => sendJson(m));
  browser.on('exit', (detail: string) => {
    console.error(`[agent] ${detail}`);
    sendJson({ t: 'crashed', detail });
    setTimeout(() => process.exit(1), 200);
  });

  await browser.start();

  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, version: VERSION }));
      return;
    }
    res.writeHead(404).end();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/control' || !tokenOk(req.headers.authorization)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (ws: WebSocket) => {
    // Solo una API conectada a la vez.
    if (api && api !== ws) api.close(4000, 'replaced');
    api = ws;
    ws.send(JSON.stringify({ t: 'ready', version: VERSION } satisfies AgentToApiMessage));
    ws.send(JSON.stringify({ t: 'tabs', tabs: browser.getTabs() } satisfies AgentToApiMessage));
    const dialog = browser.activeDialog;
    if (dialog) ws.send(JSON.stringify({ t: 'dialog', dialog } satisfies AgentToApiMessage));

    ws.on('message', async (data, isBinary) => {
      if (isBinary) return;
      let msg: ApiToAgentMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      try {
        switch (msg.t) {
          case 'screencast':
            await browser.setScreencast(!!msg.on);
            if (msg.on) setTimeout(() => void browser.forceFrame(), 50);
            break;
          case 'copy':
            sendJson({ t: 'clipboard', reqId: msg.reqId, text: await browser.copySelection() });
            break;
          case 'shutdown':
            await shutdown(0);
            break;
          default:
            await browser.input(msg);
        }
      } catch (e) {
        if (debug) console.error('[agent] error procesando mensaje', e);
      }
    });
    ws.on('close', () => {
      if (api === ws) {
        api = null;
        void browser.setScreencast(false);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  // La API (driver "process") lee esta línea para saber a qué puerto conectarse.
  console.log(`RC_AGENT_LISTENING ${actualPort}`);
  console.error(`[agent] listo · perfil=${profileDir} · ${headless ? 'headless' : 'Xvfb'} · puerto ${actualPort}`);

  let shuttingDown = false;
  async function shutdown(code: number) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await browser.stop();
    } finally {
      proxy.close();
      server.close();
      process.exit(code);
    }
  }
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));
}

main().catch((e) => {
  console.error('[agent] fallo al iniciar:', e);
  process.exit(1);
});

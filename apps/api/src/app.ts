import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { Redis } from 'ioredis';
import { HttpError, isSameHost, registerAuthHooks } from './auth.js';
import type { Config } from './config.js';
import { createPool, migrate, type Db } from './db.js';
import { createDriver, type BrowserDriver } from './drivers.js';
import { Gateway } from './gateway.js';
import { registerRoutes } from './routes.js';

export interface App {
  app: FastifyInstance;
  db: Db;
  gateway: Gateway;
  close: () => Promise<void>;
}

export async function buildApp(
  config: Config,
  opts: { driver?: BrowserDriver; logger?: boolean; rateLimit?: boolean } = {},
): Promise<App> {
  const db = createPool(config.databaseUrl);
  await migrate(db, () => {});
  const driver = opts.driver ?? createDriver(config);
  const gateway = new Gateway(db, config, driver);

  const app = Fastify({
    logger: opts.logger === false ? false : { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.cookie', 'req.headers.authorization'] },
    trustProxy: config.trustProxy,
    bodyLimit: 256 * 1024,
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: config.cookieSecure ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: config.cookieSecure ? { maxAge: 15552000, includeSubDomains: true } : false,
  });
  await app.register(cookie);
  const redis = config.redisUrl ? new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 1 }) : undefined;
  if (opts.rateLimit !== false) {
    await app.register(rateLimit, {
      global: true,
      max: 600,
      timeWindow: '1 minute',
      redis,
      nameSpace: 'rc-rl-',
      allowList: (req) => req.url.startsWith('/assets/'),
    });
  }
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  registerAuthHooks(app, db, config);

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.status).send({ error: err.code, message: err.message });
    }
    if (err.statusCode === 429) {
      return reply.status(429).send({ error: 'rate_limited', message: 'Demasiadas solicitudes. Espera un momento e inténtalo de nuevo.' });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: err.code ?? 'bad_request', message: 'Solicitud no válida.' });
    }
    req.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Error interno del servidor.' });
  });

  registerRoutes(app, { db, config, gateway, driver });

  const allowedOrigin = new URL(config.publicUrl).origin;
  app.get('/ws', { websocket: true }, (socket, req) => {
    const origin = req.headers.origin;
    if (origin && origin !== allowedOrigin && !isSameHost(origin, req.headers.host)) {
      socket.close(4403, 'origin');
      return;
    }
    if (!req.user || req.user.mfaPending) {
      socket.close(4401, 'unauthenticated');
      return;
    }
    gateway.handleConnection(socket, req.user, req.ip);
  });

  // Métricas básicas en formato Prometheus (sin datos personales).
  app.get('/metrics', async (req, reply) => {
    const token = process.env.METRICS_TOKEN;
    if (!token || req.headers.authorization !== `Bearer ${token}`) return reply.status(404).send();
    const s = gateway.stats();
    reply.type('text/plain; version=0.0.4');
    return [
      `rc_live_sessions ${s.sessions}`,
      `rc_ws_clients ${s.clients}`,
      `rc_active_browsers ${s.activeBrowsers}`,
      `rc_max_browsers ${s.maxBrowsers}`,
      `process_resident_memory_bytes ${process.memoryUsage().rss}`,
    ].join('\n');
  });

  // Interfaz web compilada (SPA).
  if (fs.existsSync(config.webDist)) {
    // wildcard: true → los archivos se buscan en disco en cada petición (sirve bundles nuevos tras
    // recompilar). index.html nunca se cachea; los assets llevan hash en el nombre → inmutables.
    await app.register(fastifyStatic, {
      root: config.webDist,
      wildcard: true,
      cacheControl: false,
      setHeaders: (res, filePath) => {
        const isAsset = filePath.includes(`${path.sep}assets${path.sep}`);
        res.setHeader('cache-control', isAsset ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/ws')) {
        return reply.header('cache-control', 'no-cache').sendFile('index.html');
      }
      return reply.status(404).send({ error: 'not_found', message: 'No encontrado' });
    });
  }

  // Limpieza periódica de sesiones de login caducadas.
  const cleanup = setInterval(() => void db.query('DELETE FROM auth_sessions WHERE expires_at < now()').catch(() => {}), 3600_000);

  return {
    app,
    db,
    gateway,
    close: async () => {
      clearInterval(cleanup);
      await gateway.shutdown();
      await app.close();
      await db.end();
      redis?.disconnect();
    },
  };
}

export { migrate };

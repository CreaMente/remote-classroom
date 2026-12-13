import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Raíz del monorepo (apps/api/{src|dist}/ → ../../..). */
export const REPO_ROOT = path.resolve(here, '..', '..', '..');

function bool(v: string | undefined, def: boolean) {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}
function num(v: string | undefined, def: number) {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : def;
}

export type BrowserDriverName = 'process' | 'docker';

export interface Config {
  host: string;
  port: number;
  publicUrl: string;
  databaseUrl: string;
  redisUrl?: string;
  cookieSecure: boolean;
  sessionTtlHours: number;
  trustProxy: boolean;
  teacherSignup: 'open' | 'code' | 'closed';
  teacherSignupCode?: string;
  webDist: string;
  browser: {
    driver: BrowserDriverName;
    maxActive: number;
    idleStopMinutes: number;
    offlineRevokeSeconds: number;
    teacherReconnectSeconds: number;
    viewportWidth: number;
    viewportHeight: number;
    jpegQuality: number;
    maxFps: number;
    refineQuality: number;
    allowPrivateNetwork: boolean;
    searchUrl: string;
    lang: string;
    headless: 'auto' | 'true' | 'false';
    // driver "process"
    profilesDir: string;
    agentEntry: string;
    // driver "docker"
    dockerImage: string;
    dockerNetwork: string;
    memoryMb: number;
    cpus: number;
    pidsLimit: number;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8080}`).replace(/\/$/, '');
  const signup = (env.TEACHER_SIGNUP ?? 'open') as Config['teacherSignup'];
  return {
    host: env.HOST ?? '0.0.0.0',
    port: num(env.PORT, 8080),
    publicUrl,
    databaseUrl: env.DATABASE_URL ?? 'postgres://classroom:classroom@localhost:5432/classroom',
    redisUrl: env.REDIS_URL || undefined,
    cookieSecure: env.COOKIE_SECURE ? bool(env.COOKIE_SECURE, false) : publicUrl.startsWith('https://'),
    sessionTtlHours: num(env.SESSION_TTL_HOURS, 24 * 7),
    trustProxy: bool(env.TRUST_PROXY, false),
    teacherSignup: ['open', 'code', 'closed'].includes(signup) ? signup : 'open',
    teacherSignupCode: env.TEACHER_SIGNUP_CODE || undefined,
    webDist: path.resolve(REPO_ROOT, env.WEB_DIST ?? 'apps/web/dist'),
    browser: {
      driver: env.BROWSER_DRIVER === 'docker' ? 'docker' : 'process',
      maxActive: num(env.MAX_ACTIVE_BROWSERS, 10),
      idleStopMinutes: num(env.IDLE_STOP_MINUTES, 15),
      offlineRevokeSeconds: num(env.OFFLINE_REVOKE_SECONDS, 60),
      teacherReconnectSeconds: num(env.TEACHER_RECONNECT_SECONDS, 30),
      viewportWidth: num(env.VIEWPORT_WIDTH, 1280),
      viewportHeight: num(env.VIEWPORT_HEIGHT, 800),
      jpegQuality: num(env.JPEG_QUALITY, 60),
      maxFps: num(env.MAX_FPS, 15),
      refineQuality: num(env.REFINE_QUALITY, 85),
      allowPrivateNetwork: bool(env.ALLOW_PRIVATE_NETWORK, false),
      searchUrl: env.SEARCH_URL ?? 'https://www.google.com/search?q=',
      lang: env.BROWSER_LANG ?? 'es-ES',
      headless: (['auto', 'true', 'false'].includes(env.BROWSER_HEADLESS ?? '') ? env.BROWSER_HEADLESS : 'auto') as 'auto',
      profilesDir: path.resolve(REPO_ROOT, env.PROFILES_DIR ?? 'data/profiles'),
      agentEntry: path.resolve(REPO_ROOT, env.AGENT_ENTRY ?? 'apps/agent/dist/index.js'),
      dockerImage: env.AGENT_IMAGE ?? 'rc-browser-agent:latest',
      dockerNetwork: env.DOCKER_NETWORK ?? 'rc-browsers',
      memoryMb: num(env.AGENT_MEMORY_MB, 1536),
      cpus: num(env.AGENT_CPUS, 1),
      pidsLimit: num(env.AGENT_PIDS_LIMIT, 512),
    },
  };
}

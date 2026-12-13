import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Docker from 'dockerode';
import type { Config } from './config.js';
import { randomToken } from './security.js';

/**
 * Drivers que arrancan un agente de navegador aislado por alumno.
 *
 *  - process: un proceso Node + Chromium por alumno, con perfil en PROFILES_DIR.
 *             Pensado para desarrollo y pruebas en una sola máquina.
 *  - docker:  un contenedor por alumno, con volumen propio, límites de CPU/RAM/PIDs,
 *             sin capacidades, sin nuevos privilegios y en una red dedicada.
 *             Es el modo recomendado para producción.
 */

export interface AgentEndpoint {
  url: string;
  token: string;
  stop: () => Promise<void>;
  /** Se resuelve cuando el proceso/contenedor termina. */
  exited: Promise<string>;
}

export interface BrowserDriver {
  readonly name: string;
  start(profileKey: string): Promise<AgentEndpoint>;
  deleteProfile(profileKey: string): Promise<void>;
}

function agentEnv(config: Config, token: string): Record<string, string> {
  const b = config.browser;
  return {
    AGENT_TOKEN: token,
    VIEWPORT_WIDTH: String(b.viewportWidth),
    VIEWPORT_HEIGHT: String(b.viewportHeight),
    JPEG_QUALITY: String(b.jpegQuality),
    MAX_FPS: String(b.maxFps),
    REFINE_QUALITY: String(b.refineQuality),
    ALLOW_PRIVATE_NETWORK: String(b.allowPrivateNetwork),
    SEARCH_URL: b.searchUrl,
    BROWSER_LANG: b.lang,
    BROWSER_HEADLESS: b.headless,
  };
}

const SAFE_KEY = /^[a-f0-9]{16,64}$/;
function assertKey(profileKey: string) {
  if (!SAFE_KEY.test(profileKey)) throw new Error('profile_key no válido');
}

export class ProcessDriver implements BrowserDriver {
  readonly name = 'process';
  constructor(private readonly config: Config) {}

  async start(profileKey: string): Promise<AgentEndpoint> {
    assertKey(profileKey);
    const { profilesDir, agentEntry } = this.config.browser;
    if (!fs.existsSync(agentEntry)) throw new Error(`No existe el agente compilado (${agentEntry}). Ejecuta npm run build.`);
    const profileDir = path.join(profilesDir, profileKey);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const token = randomToken(32);
    const child = spawn(process.execPath, [agentEntry], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        CHROME_PATH: process.env.CHROME_PATH ?? '',
        CHROME_NO_SANDBOX: process.env.CHROME_NO_SANDBOX ?? '',
        AGENT_DEBUG: process.env.AGENT_DEBUG ?? '',
        ...agentEnv(this.config, token),
        PROFILE_DIR: profileDir,
        AGENT_HOST: '127.0.0.1',
        AGENT_PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (d) => process.stderr.write(d));
    const exited = new Promise<string>((resolve) => child.on('exit', (code, sig) => resolve(`code=${code} signal=${sig}`)));
    const port = await new Promise<number>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('El navegador tardó demasiado en arrancar')), 30_000);
      child.stdout.on('data', (d) => {
        out += d.toString();
        const m = out.match(/RC_AGENT_LISTENING (\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      void exited.then((r) => {
        clearTimeout(timer);
        reject(new Error(`El agente terminó al arrancar (${r})`));
      });
    });
    child.stdout.resume();
    return {
      url: `ws://127.0.0.1:${port}/control`,
      token,
      exited,
      stop: async () => {
        if (child.exitCode !== null) return;
        child.kill('SIGTERM');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      },
    };
  }

  async deleteProfile(profileKey: string) {
    assertKey(profileKey);
    fs.rmSync(path.join(this.config.browser.profilesDir, profileKey), { recursive: true, force: true });
  }
}

export class DockerDriver implements BrowserDriver {
  readonly name = 'docker';
  private docker = new Docker({ socketPath: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock' });
  constructor(private readonly config: Config) {}

  private names(profileKey: string) {
    return { container: `rc-agent-${profileKey}`, volume: `rc-profile-${profileKey}` };
  }

  private async ensureNetwork() {
    const net = this.config.browser.dockerNetwork;
    const list = await this.docker.listNetworks({ filters: { name: [net] } });
    if (!list.some((n) => n.Name === net)) {
      await this.docker.createNetwork({ Name: net, Driver: 'bridge', Labels: { 'rc.role': 'browsers' } });
    }
  }

  async start(profileKey: string): Promise<AgentEndpoint> {
    assertKey(profileKey);
    const b = this.config.browser;
    const { container: name, volume } = this.names(profileKey);
    await this.ensureNetwork();
    // Elimina restos de una ejecución anterior (el volumen del perfil se conserva).
    try {
      await this.docker.getContainer(name).remove({ force: true });
    } catch {
      /* no existía */
    }
    const token = randomToken(32);
    const env = { ...agentEnv(this.config, token), PROFILE_DIR: '/data/profile', AGENT_HOST: '0.0.0.0', AGENT_PORT: '9300', CHROME_NO_SANDBOX: 'true' };
    const container = await this.docker.createContainer({
      name,
      Image: b.dockerImage,
      Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
      Labels: { 'rc.role': 'browser-agent', 'rc.profile': profileKey },
      HostConfig: {
        AutoRemove: true,
        NetworkMode: b.dockerNetwork,
        Memory: b.memoryMb * 1024 * 1024,
        MemorySwap: b.memoryMb * 1024 * 1024,
        NanoCpus: Math.round(b.cpus * 1e9),
        PidsLimit: b.pidsLimit,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'rw,nosuid,size=512m', '/home/agent': 'rw,nosuid,uid=10001,gid=10001,mode=0700,size=64m' },
        ShmSize: 256 * 1024 * 1024,
        Mounts: [{ Type: 'volume', Source: volume, Target: '/data/profile' }],
      },
    });
    await container.start();
    const info = await container.inspect();
    const ip = info.NetworkSettings.Networks[b.dockerNetwork]?.IPAddress;
    if (!ip) throw new Error('No se pudo obtener la IP del contenedor del navegador');
    const exited = container.wait().then((r: any) => `status=${r?.StatusCode}`).catch(() => 'gone');
    // Esperar a que el agente responda.
    const deadline = Date.now() + 45_000;
    for (;;) {
      try {
        const res = await fetch(`http://${ip}:9300/healthz`);
        if (res.ok) break;
      } catch {
        /* aún arrancando */
      }
      if (Date.now() > deadline) {
        await container.remove({ force: true }).catch(() => {});
        throw new Error('El navegador tardó demasiado en arrancar');
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return {
      url: `ws://${ip}:9300/control`,
      token,
      exited,
      stop: async () => {
        await container.stop({ t: 8 }).catch(() => {});
        await container.remove({ force: true }).catch(() => {});
      },
    };
  }

  async deleteProfile(profileKey: string) {
    assertKey(profileKey);
    const { container, volume } = this.names(profileKey);
    await this.docker.getContainer(container).remove({ force: true }).catch(() => {});
    await this.docker.getVolume(volume).remove().catch(() => {});
  }
}

export function createDriver(config: Config): BrowserDriver {
  return config.browser.driver === 'docker' ? new DockerDriver(config) : new ProcessDriver(config);
}

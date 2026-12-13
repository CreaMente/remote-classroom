import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { AgentToApiMessage, DialogInfo, InputMessage, Modifiers, TabInfo } from '@rc/shared';
import { CdpClient, type CdpEvent } from './cdp.js';

export interface BrowserOptions {
  chromePath: string;
  profileDir: string;
  width: number;
  height: number;
  jpegQuality: number;
  /** Calidad de la captura nítida cuando la pantalla se queda quieta (0 = desactivado). */
  refineQuality: number;
  headless: boolean;
  noSandbox: boolean;
  proxyPort: number;
  searchUrl: string;
  lang: string;
  debug: boolean;
}

interface Tab {
  id: string;
  sessionId?: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  dialog?: DialogInfo;
}

const TABS_FILE = 'rc-tabs.json';
const ALLOWED_SCHEMES = /^(https?:|about:blank|data:|blob:|chrome-error:)/i;
const MAX_TABS = 20;

export function normalizeUrl(input: string, searchUrl: string): { url: string } | { error: string } {
  const s = input.trim();
  if (!s) return { error: 'Escribe una dirección web.' };
  if (s.toLowerCase() === 'about:blank') return { url: 'about:blank' };
  if (/^https?:\/\//i.test(s)) {
    try {
      return { url: new URL(s).href };
    } catch {
      return { error: 'La dirección no es válida.' };
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|file|chrome|view-source|devtools):/i.test(s)) {
    return { error: 'Solo se permiten direcciones http:// y https://.' };
  }
  if (!/\s/.test(s) && /^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(s)) return { url: 'https://' + s };
  if (!/\s/.test(s) && /^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i.test(s)) return { url: 'http://' + s };
  return { url: searchUrl + encodeURIComponent(s) };
}

function modifierMask(m: Modifiers | undefined): number {
  if (!m) return 0;
  return (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0);
}

function editingCommands(key: string, m: Modifiers): string[] | undefined {
  if (!m.ctrl || m.alt) return undefined;
  switch (key.toLowerCase()) {
    case 'a':
      return ['selectAll'];
    case 'c':
      return ['copy'];
    case 'x':
      return ['cut'];
    case 'v':
      return ['paste'];
    case 'z':
      return [m.shift ? 'redo' : 'undo'];
    case 'y':
      return ['redo'];
    default:
      return undefined;
  }
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const clampDelta = (n: number) => (Number.isFinite(n) ? Math.max(-5000, Math.min(5000, n)) : 0);

function deepMerge(target: any, src: any): any {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      target[k] = deepMerge(typeof target[k] === 'object' && target[k] ? target[k] : {}, v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

/**
 * Un Chromium real, con perfil persistente y aislado, controlado por CDP.
 *
 * Eventos:
 *  - 'frame'   (jpeg: Buffer, width: number, height: number, ack: () => void)
 *  - 'tabs'    (TabInfo[])
 *  - 'message' (AgentToApiMessage)  avisos, errores de navegación, diálogos…
 *  - 'exit'    (detalle: string)
 */
export class RemoteBrowser extends EventEmitter {
  private proc?: ChildProcess;
  private xvfb?: ChildProcess;
  private cdp?: CdpClient;
  private tabs = new Map<string, Tab>();
  private order: string[] = [];
  private activeId: string | null = null;
  private screencasting = false;
  private castingSession: string | null = null;
  private lastMeta = { width: 0, height: 0 };
  private gotFrameSinceCast = false;
  private refineTimer?: NodeJS.Timeout;
  private refining = false;
  private refineAgain = false;
  private tabsTimer?: NodeJS.Timeout;
  private saveTimer?: NodeJS.Timeout;
  private docRequests = new Map<string, string>();
  private stopping = false;
  private restored = false;

  constructor(private readonly opts: BrowserOptions) {
    super();
    this.lastMeta = { width: opts.width, height: opts.height };
  }

  /* ----------------------------- ciclo de vida ----------------------------- */

  async start(): Promise<void> {
    const { profileDir } = this.opts;
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    // El coordinador garantiza una sola instancia por perfil: limpiar bloqueos huérfanos
    // (p. ej. tras reiniciar un contenedor con otro hostname).
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      try {
        fs.rmSync(path.join(profileDir, f), { force: true });
      } catch {
        /* noop */
      }
    }
    this.writePreferences();

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (!this.opts.headless) env.DISPLAY = await this.startXvfb();

    const { width, height } = this.opts;
    const args = [
      '--remote-debugging-pipe',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-search-engine-choice-screen',
      '--hide-crash-restore-bubble',
      '--password-store=basic',
      '--deny-permission-prompts',
      '--disable-dev-shm-usage',
      '--force-device-scale-factor=1',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-features=Translate,MediaRouter,DialMediaRouteProvider,PasswordManagerOnboarding,AutofillServerCommunication',
      `--proxy-server=http://127.0.0.1:${this.opts.proxyPort}`,
      // Sin esto Chromium salta el proxy para localhost/127.0.0.1.
      '--proxy-bypass-list=<-loopback>',
      `--lang=${this.opts.lang}`,
      `--window-size=${width},${height}`,
      '--window-position=0,0',
    ];
    if (this.opts.headless) args.push('--headless=new');
    else args.push('--kiosk');
    if (this.opts.noSandbox) args.push('--no-sandbox');
    args.push('about:blank');

    this.proc = spawn(this.opts.chromePath, args, {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      env,
    });
    const stderr = this.proc.stderr!;
    stderr.on('data', (d) => {
      if (this.opts.debug) process.stderr.write(`[chromium] ${d}`);
    });
    this.proc.stdout!.resume();
    this.proc.on('exit', (code, signal) => {
      this.xvfb?.kill('SIGTERM');
      if (!this.stopping) this.emit('exit', `Chromium terminó inesperadamente (code=${code}, signal=${signal})`);
    });

    this.cdp = new CdpClient(this.proc.stdio[3] as Writable, this.proc.stdio[4] as Readable);
    this.cdp.on('event', (e: CdpEvent) => this.onEvent(e));

    const cdp = this.cdp;
    await cdp.send('Browser.getVersion');
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.trySend('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'page', exclude: false }, { exclude: true }],
    });

    // Esperar a que exista la primera pestaña y restaurar las anteriores.
    const deadline = Date.now() + 10_000;
    while (!this.order.length && Date.now() < deadline) await sleep(50);
    if (!this.order.length) await cdp.send('Target.createTarget', { url: 'about:blank' });
    while (!this.order.length && Date.now() < deadline) await sleep(50);
    await this.restoreTabs();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.saveTabsNow();
    this.stopping = true;
    const proc = this.proc;
    if (this.cdp && !this.cdp.isClosed) await this.cdp.trySend('Browser.close');
    if (proc && proc.exitCode === null) {
      await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(5000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    this.xvfb?.kill('SIGTERM');
  }

  private startXvfb(): Promise<string> {
    const { width, height } = this.opts;
    return new Promise((resolve, reject) => {
      const p = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.xvfb = p;
      let out = '';
      const timer = setTimeout(() => reject(new Error('Xvfb no arrancó a tiempo')), 10_000);
      p.stdout!.on('data', (d) => {
        out += d.toString();
        const m = out.match(/^(\d+)\s*$/m);
        if (m) {
          clearTimeout(timer);
          resolve(`:${m[1]}`);
        }
      });
      p.stderr!.resume();
      p.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      p.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Xvfb terminó (code=${code})`));
      });
    });
  }

  /** Preferencias del perfil: sin gestor de contraseñas ni autocompletado (no guardamos credenciales). */
  private writePreferences() {
    const dir = path.join(this.opts.profileDir, 'Default');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'Preferences');
    let prefs: any = {};
    try {
      prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* perfil nuevo */
    }
    deepMerge(prefs, {
      credentials_enable_service: false,
      credentials_enable_autosignin: false,
      profile: {
        password_manager_enabled: false,
        exit_type: 'Normal',
        exited_cleanly: true,
        default_content_setting_values: {
          notifications: 2,
          geolocation: 2,
          media_stream_camera: 2,
          media_stream_mic: 2,
        },
      },
      autofill: { profile_enabled: false, credit_card_enabled: false },
      translate: { enabled: false },
      download: { prompt_for_download: false },
      intl: { accept_languages: acceptLanguages(this.opts.lang) },
    });
    fs.writeFileSync(file, JSON.stringify(prefs));
  }

  /* ------------------------------- pestañas -------------------------------- */

  getTabs(): TabInfo[] {
    return this.order
      .map((id) => this.tabs.get(id))
      .filter((t): t is Tab => !!t)
      .map((t) => ({
        id: t.id,
        url: t.url.startsWith('chrome-error://') ? '' : t.url,
        title: t.title,
        active: t.id === this.activeId,
        loading: t.loading,
        canGoBack: t.canGoBack,
        canGoForward: t.canGoForward,
      }));
  }

  get viewport() {
    return { ...this.lastMeta };
  }

  get activeDialog(): DialogInfo | null {
    return (this.activeId && this.tabs.get(this.activeId)?.dialog) || null;
  }

  private emitTabs() {
    clearTimeout(this.tabsTimer);
    this.tabsTimer = setTimeout(() => this.emit('tabs', this.getTabs()), 30);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveTabsNow(), 1000);
  }

  private saveTabsNow() {
    if (this.stopping || !this.restored) return;
    const tabs = this.getTabs().filter((t) => /^https?:/i.test(t.url));
    const active = Math.max(0, tabs.findIndex((t) => t.active));
    try {
      fs.writeFileSync(
        path.join(this.opts.profileDir, TABS_FILE),
        JSON.stringify({ urls: tabs.map((t) => t.url), active }),
        { mode: 0o600 },
      );
    } catch {
      /* noop */
    }
  }

  private async restoreTabs() {
    let saved: { urls: string[]; active: number } | null = null;
    try {
      saved = JSON.parse(fs.readFileSync(path.join(this.opts.profileDir, TABS_FILE), 'utf8'));
    } catch {
      /* sin pestañas guardadas */
    }
    const first = this.order[0];
    if (first) await this.activate(first);
    const urls = (saved?.urls ?? []).filter((u) => /^https?:/i.test(u)).slice(0, MAX_TABS);
    if (urls.length && first) {
      const firstTab = this.tabs.get(first);
      if (firstTab?.sessionId) await this.cdp!.trySend('Page.navigate', { url: urls[0] }, firstTab.sessionId);
      for (const url of urls.slice(1)) {
        await this.cdp!.trySend('Target.createTarget', { url, background: true });
      }
      await sleep(100);
      const target = this.order[Math.min(saved!.active, this.order.length - 1)];
      if (target) await this.activate(target);
    }
    this.restored = true;
  }

  async activate(id: string) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const changed = this.activeId !== id;
    this.activeId = id;
    await this.cdp!.trySend('Target.activateTarget', { targetId: id });
    if (tab.sessionId) await this.cdp!.trySend('Page.bringToFront', {}, tab.sessionId);
    if (changed || this.castingSession !== tab.sessionId) await this.syncScreencast();
    this.emitTabs();
    this.emit('message', { t: 'dialog', dialog: tab.dialog ?? null } satisfies AgentToApiMessage);
  }

  /* ------------------------------ screencast ------------------------------- */

  async setScreencast(on: boolean) {
    this.screencasting = on;
    await this.syncScreencast();
  }

  private async syncScreencast() {
    const cdp = this.cdp;
    if (!cdp) return;
    const active = this.activeId ? this.tabs.get(this.activeId) : undefined;
    const want = this.screencasting && active?.sessionId ? active.sessionId : null;
    if (this.castingSession && this.castingSession !== want) {
      await cdp.trySend('Page.stopScreencast', {}, this.castingSession);
      this.castingSession = null;
    }
    if (want && this.castingSession !== want) {
      this.castingSession = want;
      this.gotFrameSinceCast = false;
      await cdp.trySend(
        'Page.startScreencast',
        { format: 'jpeg', quality: this.opts.jpegQuality, maxWidth: this.opts.width, maxHeight: this.opts.height, everyNthFrame: 1 },
        want,
      );
      // Si la página está quieta, el screencast puede no emitir nada: forzar un primer frame.
      setTimeout(() => void this.forceFrame(want), 400);
    }
  }

  async forceFrame(sessionId = this.castingSession) {
    if (!sessionId || sessionId !== this.castingSession || this.gotFrameSinceCast) return;
    await this.captureFrame(sessionId, this.opts.refineQuality || this.opts.jpegQuality);
  }

  private async captureFrame(sessionId: string, quality: number) {
    const metrics = await this.cdp!.trySend('Page.getLayoutMetrics', {}, sessionId);
    const shot = await this.cdp!.trySend('Page.captureScreenshot', { format: 'jpeg', quality }, sessionId);
    if (!shot?.data || sessionId !== this.castingSession) return;
    const vw = Math.round(metrics?.cssVisualViewport?.clientWidth ?? this.lastMeta.width);
    const vh = Math.round(metrics?.cssVisualViewport?.clientHeight ?? this.lastMeta.height);
    this.lastMeta = { width: vw, height: vh };
    this.emit('frame', Buffer.from(shot.data, 'base64'), vw, vh, () => {});
  }

  /**
   * Calidad adaptativa: mientras la pantalla cambia se envían frames del screencast
   * (calidad media, menos ancho de banda); cuando se queda quieta, una captura nítida.
   */
  private scheduleRefine(sessionId: string) {
    if (!this.opts.refineQuality || this.opts.refineQuality <= this.opts.jpegQuality) return;
    clearTimeout(this.refineTimer);
    this.refineTimer = setTimeout(() => void this.refine(sessionId, 1), 300);
  }

  private async refine(sessionId: string, retries: number) {
    if (sessionId !== this.castingSession) return;
    this.refining = true;
    this.refineAgain = false;
    await this.captureFrame(sessionId, this.opts.refineQuality).catch(() => {});
    await sleep(120);
    this.refining = false;
    // Si llegó un frame durante la captura (pudo ser un cambio real), capturar una vez más.
    if (this.refineAgain && retries > 0) await this.refine(sessionId, retries - 1);
  }

  /* ------------------------------ eventos CDP ------------------------------ */

  private tabBySession(sessionId?: string): Tab | undefined {
    if (!sessionId) return undefined;
    for (const t of this.tabs.values()) if (t.sessionId === sessionId) return t;
    return undefined;
  }

  private onEvent(e: CdpEvent) {
    const cdp = this.cdp!;
    const p = e.params;
    switch (e.method) {
      case 'Target.targetCreated': {
        const info = p.targetInfo;
        if (info.type !== 'page' || this.tabs.has(info.targetId)) return;
        this.tabs.set(info.targetId, {
          id: info.targetId,
          url: info.url,
          title: info.title,
          loading: false,
          canGoBack: false,
          canGoForward: false,
        });
        this.order.push(info.targetId);
        if (this.order.length > MAX_TABS) {
          void cdp.trySend('Target.closeTarget', { targetId: info.targetId });
          this.emit('message', { t: 'blocked', what: 'url', detail: `Máximo ${MAX_TABS} pestañas.` });
          return;
        }
        // Ventanas emergentes (window.open / target=_blank) pasan a primer plano.
        if (info.openerId && info.openerId === this.activeId && this.restored) {
          setTimeout(() => void this.activate(info.targetId), 50);
        }
        this.emitTabs();
        return;
      }
      case 'Target.targetInfoChanged': {
        const info = p.targetInfo;
        const tab = this.tabs.get(info.targetId);
        if (!tab) return;
        if (!info.url.startsWith('chrome-error://') || !/^https?:/i.test(tab.url)) tab.url = info.url;
        tab.title = info.title;
        this.guardUrl(tab);
        this.emitTabs();
        return;
      }
      case 'Target.targetDestroyed': {
        const id = p.targetId;
        if (!this.tabs.has(id)) return;
        const idx = this.order.indexOf(id);
        this.tabs.delete(id);
        this.order = this.order.filter((x) => x !== id);
        if (this.activeId === id) {
          this.activeId = null;
          this.castingSession = null;
          const next = this.order[Math.min(idx, this.order.length - 1)];
          if (next) void this.activate(next);
          else if (!this.stopping) void cdp.trySend('Target.createTarget', { url: 'about:blank' });
        }
        this.emitTabs();
        return;
      }
      case 'Target.attachedToTarget': {
        const info = p.targetInfo;
        if (info.type !== 'page') {
          void cdp.trySend('Runtime.runIfWaitingForDebugger', {}, p.sessionId);
          void cdp.trySend('Target.detachFromTarget', { sessionId: p.sessionId });
          return;
        }
        let tab = this.tabs.get(info.targetId);
        if (!tab) {
          tab = { id: info.targetId, url: info.url, title: info.title, loading: false, canGoBack: false, canGoForward: false };
          this.tabs.set(tab.id, tab);
          this.order.push(tab.id);
        }
        tab.sessionId = p.sessionId;
        void this.setupSession(tab);
        return;
      }
      case 'Target.detachedFromTarget': {
        const tab = this.tabBySession(p.sessionId);
        if (tab) tab.sessionId = undefined;
        if (this.castingSession === p.sessionId) this.castingSession = null;
        return;
      }
      case 'Browser.downloadWillBegin':
        this.emit('message', { t: 'blocked', what: 'download', detail: p.suggestedFilename });
        return;
    }

    // Eventos por pestaña
    const tab = this.tabBySession(e.sessionId);
    if (!tab) return;
    switch (e.method) {
      case 'Page.screencastFrame': {
        const ack = () => void cdp.trySend('Page.screencastFrameAck', { sessionId: p.sessionId }, e.sessionId);
        if (e.sessionId !== this.castingSession) {
          ack();
          return;
        }
        this.gotFrameSinceCast = true;
        const w = Math.round(p.metadata?.deviceWidth ?? this.lastMeta.width);
        const h = Math.round(p.metadata?.deviceHeight ?? this.lastMeta.height);
        this.lastMeta = { width: w, height: h };
        if (this.refining) {
          // Probablemente provocado por la captura nítida: no se reenvía, pero se vuelve a
          // capturar por si hubo un cambio real en ese instante.
          ack();
          this.refineAgain = true;
          return;
        }
        this.emit('frame', Buffer.from(p.data, 'base64'), w, h, ack);
        this.scheduleRefine(e.sessionId!);
        return;
      }
      case 'Page.frameStartedLoading':
        if (p.frameId === tab.id) {
          tab.loading = true;
          this.emitTabs();
        }
        return;
      case 'Page.frameStoppedLoading':
        if (p.frameId === tab.id) {
          tab.loading = false;
          void this.refreshHistory(tab);
        }
        return;
      case 'Page.frameNavigated':
        if (!p.frame.parentId) {
          const nextUrl = p.frame.url + (p.frame.urlFragment ?? '');
          if (!nextUrl.startsWith('chrome-error://') || !/^https?:/i.test(tab.url)) tab.url = nextUrl;
          this.guardUrl(tab);
          void this.refreshHistory(tab);
        }
        return;
      case 'Page.navigatedWithinDocument':
        if (p.frameId === tab.id) {
          tab.url = p.url;
          void this.refreshHistory(tab);
        }
        return;
      case 'Page.javascriptDialogOpening':
        tab.dialog = { type: p.type, message: String(p.message ?? '').slice(0, 2000), defaultPrompt: p.defaultPrompt };
        if (tab.id === this.activeId) this.emit('message', { t: 'dialog', dialog: tab.dialog });
        return;
      case 'Page.javascriptDialogClosed':
        tab.dialog = undefined;
        if (tab.id === this.activeId) this.emit('message', { t: 'dialog', dialog: null });
        return;
      case 'Page.fileChooserOpened':
        this.emit('message', { t: 'blocked', what: 'upload' });
        return;
      case 'Network.requestWillBeSent':
        if (p.type === 'Document' && p.frameId === tab.id) this.docRequests.set(p.requestId, p.request.url);
        return;
      case 'Network.loadingFinished':
        this.docRequests.delete(p.requestId);
        return;
      case 'Network.loadingFailed': {
        const url = this.docRequests.get(p.requestId);
        this.docRequests.delete(p.requestId);
        if (url && !p.canceled && p.errorText && p.errorText !== 'net::ERR_ABORTED') {
          this.emit('message', { t: 'navError', url, error: p.errorText });
        }
        return;
      }
      case 'Inspector.targetCrashed':
        this.emit('message', { t: 'navError', url: tab.url, error: 'La pestaña dejó de responder (se quedó sin memoria o falló). Recárgala.' });
        return;
    }
  }

  private async setupSession(tab: Tab) {
    const cdp = this.cdp!;
    const sid = tab.sessionId!;
    await Promise.all([
      cdp.trySend('Page.enable', {}, sid),
      cdp.trySend('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, sid),
      cdp.trySend('Inspector.enable', {}, sid),
      // La subida de archivos está desactivada por defecto (decisión de privacidad del plan).
      cdp.trySend('Page.setInterceptFileChooserDialog', { enabled: true }, sid),
    ]);
    await this.refreshHistory(tab);
    if (tab.id === this.activeId) await this.syncScreencast();
  }

  private async refreshHistory(tab: Tab) {
    if (!tab.sessionId) return;
    const h = await this.cdp!.trySend('Page.getNavigationHistory', {}, tab.sessionId);
    if (h) {
      tab.canGoBack = h.currentIndex > 0;
      tab.canGoForward = h.currentIndex < h.entries.length - 1;
      const entry = h.entries[h.currentIndex];
      if (entry?.title) tab.title = entry.title;
      if (tab.url.startsWith('chrome-error://') && entry?.url && /^https?:/i.test(entry.url)) {
        tab.url = entry.url;
      }
    }
    this.emitTabs();
  }

  /** Defensa en profundidad: nunca mostrar file://, chrome://, etc. */
  private guardUrl(tab: Tab) {
    if (!tab.url || ALLOWED_SCHEMES.test(tab.url)) return;
    const bad = tab.url;
    if (tab.sessionId) void this.cdp!.trySend('Page.navigate', { url: 'about:blank' }, tab.sessionId);
    this.emit('message', { t: 'blocked', what: 'url', detail: bad.split(/[?#]/)[0].slice(0, 120) });
  }

  /* ------------------------------- entrada --------------------------------- */

  async copySelection(): Promise<string> {
    const tab = this.activeId ? this.tabs.get(this.activeId) : undefined;
    if (!tab?.sessionId) return '';
    // Nunca devuelve el contenido de campos de contraseña.
    const expression = `(() => {
      const a = document.activeElement;
      if (a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && /^(text|search|url|tel|email|number)$/i.test(a.type)))) {
        try { return a.value.substring(a.selectionStart, a.selectionEnd); } catch { return ''; }
      }
      return String(window.getSelection() || '');
    })()`;
    const r = await this.cdp!.trySend('Runtime.evaluate', { expression, returnByValue: true }, tab.sessionId);
    return String(r?.result?.value ?? '').slice(0, 100_000);
  }

  async input(msg: InputMessage): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    const tab = this.activeId ? this.tabs.get(this.activeId) : undefined;
    const sid = tab?.sessionId;

    switch (msg.t) {
      case 'mouse': {
        if (!sid) return;
        const type = msg.action === 'move' ? 'mouseMoved' : msg.action === 'down' ? 'mousePressed' : 'mouseReleased';
        void cdp.trySend(
          'Input.dispatchMouseEvent',
          {
            type,
            x: clamp01(msg.x) * this.lastMeta.width,
            y: clamp01(msg.y) * this.lastMeta.height,
            button: ['none', 'left', 'middle', 'right'].includes(msg.button) ? msg.button : 'none',
            buttons: msg.buttons | 0,
            clickCount: Math.min(3, Math.max(0, msg.clickCount | 0)),
            modifiers: modifierMask(msg.mods),
          },
          sid,
        );
        return;
      }
      case 'wheel': {
        if (!sid) return;
        void cdp.trySend(
          'Input.dispatchMouseEvent',
          {
            type: 'mouseWheel',
            x: clamp01(msg.x) * this.lastMeta.width,
            y: clamp01(msg.y) * this.lastMeta.height,
            deltaX: clampDelta(msg.dx),
            deltaY: clampDelta(msg.dy),
            modifiers: modifierMask(msg.mods),
          },
          sid,
        );
        return;
      }
      case 'key': {
        if (!sid) return;
        const mods = msg.mods ?? {};
        const text = typeof msg.text === 'string' ? msg.text.slice(0, 4) : undefined;
        const params: Record<string, unknown> = {
          type: msg.action === 'up' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
          key: String(msg.key).slice(0, 32),
          code: String(msg.code).slice(0, 32),
          windowsVirtualKeyCode: msg.keyCode | 0,
          nativeVirtualKeyCode: msg.keyCode | 0,
          location: msg.location | 0,
          autoRepeat: !!msg.repeat,
          modifiers: modifierMask(mods),
        };
        if (msg.action === 'down' && text) {
          params.text = text;
          params.unmodifiedText = text;
        }
        if (msg.action === 'down') {
          const commands = editingCommands(String(msg.key), mods);
          if (commands) params.commands = commands;
        }
        void cdp.trySend('Input.dispatchKeyEvent', params, sid);
        return;
      }
      case 'text': {
        if (!sid) return;
        void cdp.trySend('Input.insertText', { text: String(msg.text).slice(0, 20_000) }, sid);
        return;
      }
      case 'nav': {
        if (!sid) return;
        if (msg.action === 'go') {
          const n = normalizeUrl(String(msg.url), this.opts.searchUrl);
          if ('error' in n) {
            this.emit('message', { t: 'blocked', what: 'url', detail: n.error });
            return;
          }
          const r = await cdp.trySend('Page.navigate', { url: n.url }, sid);
          if (r?.errorText && r.errorText !== 'net::ERR_ABORTED') {
            this.emit('message', { t: 'navError', url: n.url, error: r.errorText });
          }
        } else if (msg.action === 'reload') {
          await cdp.trySend('Page.reload', {}, sid);
        } else if (msg.action === 'stop') {
          await cdp.trySend('Page.stopLoading', {}, sid);
        } else {
          const h = await cdp.trySend('Page.getNavigationHistory', {}, sid);
          if (!h) return;
          const idx = h.currentIndex + (msg.action === 'back' ? -1 : 1);
          const entry = h.entries[idx];
          if (entry) await cdp.trySend('Page.navigateToHistoryEntry', { entryId: entry.id }, sid);
        }
        return;
      }
      case 'tab': {
        if (msg.action === 'new') {
          if (this.order.length >= MAX_TABS) {
            this.emit('message', { t: 'blocked', what: 'url', detail: `Máximo ${MAX_TABS} pestañas.` });
            return;
          }
          let url = 'about:blank';
          if (msg.url) {
            const n = normalizeUrl(msg.url, this.opts.searchUrl);
            if ('url' in n) url = n.url;
          }
          const r = await cdp.trySend('Target.createTarget', { url });
          if (r?.targetId) {
            const deadline = Date.now() + 3000;
            while (!this.tabs.get(r.targetId)?.sessionId && Date.now() < deadline) await sleep(20);
            await this.activate(r.targetId);
          }
        } else if (msg.action === 'close') {
          if (this.tabs.has(msg.id)) await cdp.trySend('Target.closeTarget', { targetId: msg.id });
        } else if (msg.action === 'activate') {
          await this.activate(msg.id);
        }
        return;
      }
      case 'dialog': {
        if (!sid || !tab?.dialog) return;
        await cdp.trySend(
          'Page.handleJavaScriptDialog',
          { accept: !!msg.accept, promptText: typeof msg.promptText === 'string' ? msg.promptText.slice(0, 2000) : undefined },
          sid,
        );
        return;
      }
    }
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 'es-ES' → 'es-ES,es,en' */
function acceptLanguages(lang: string) {
  const base = lang.split('-')[0];
  return [...new Set([lang, base, 'en'])].join(',');
}

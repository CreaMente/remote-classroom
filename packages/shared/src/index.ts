/**
 * Protocolo compartido entre web ⇄ API ⇄ agente de navegador.
 *
 * IMPORTANTE: este módulo solo exporta TIPOS. Impórtalo siempre con `import type`
 * para que no exista dependencia en tiempo de ejecución entre paquetes.
 */

export type Role = 'student' | 'teacher';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  mfaEnabled: boolean;
  createdAt: string;
}

export interface Modifiers {
  alt?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export interface TabInfo {
  id: string;
  url: string;
  title: string;
  active: boolean;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface Viewport {
  width: number;
  height: number;
}

export interface DialogInfo {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  defaultPrompt?: string;
}

export type BrowserStatus = 'stopped' | 'starting' | 'running' | 'error';

/** Estado de autorización de un profesor sobre la sesión de un alumno. */
export type GrantStatus = 'pending' | 'active' | 'paused';

export interface GrantView {
  teacherId: string;
  teacherName: string;
  teacherEmail: string;
  status: GrantStatus;
  /** El alumno permite que el profesor controle (además de observar). */
  allowControl: boolean;
  /** El profesor solicitó control al pedir acceso. */
  requestedControl: boolean;
  /** Modo activo del profesor. Solo puede ser 'control' si allowControl. */
  mode: 'observe' | 'control';
  connected: boolean;
  since: string;
}

export interface SessionSettings {
  /** Permite pegar/copiar entre el equipo local del alumno y el navegador remoto. */
  clipboardStudent: boolean;
  /** Permite pegar/copiar entre el equipo local del profesor y el navegador remoto. */
  clipboardTeacher: boolean;
}

export type AccessLevel = 'full' | 'control' | 'observe' | 'paused' | 'pending' | 'none';

export interface SessionSnapshot {
  sessionId: string;
  student: { id: string; name: string };
  studentOnline: boolean;
  browser: { status: BrowserStatus; error?: string };
  /** Vacío si quien recibe no está autorizado a ver. */
  tabs: TabInfo[];
  viewport: Viewport | null;
  /** El alumno ve todas; el profesor solo la suya. */
  grants: GrantView[];
  settings: SessionSettings;
  you: { role: 'owner' | 'teacher'; access: AccessLevel };
}

/* ------------------------------------------------------------------ */
/* Mensajes de entrada (los envía un cliente y la API los reenvía al   */
/* agente SOLO si el emisor tiene permiso de control).                 */
/* ------------------------------------------------------------------ */

export type MouseButton = 'none' | 'left' | 'middle' | 'right';

export type InputMessage =
  | {
      t: 'mouse';
      action: 'move' | 'down' | 'up';
      /** Coordenadas normalizadas 0..1 respecto al frame mostrado. */
      x: number;
      y: number;
      button: MouseButton;
      buttons: number;
      clickCount: number;
      mods: Modifiers;
    }
  | { t: 'wheel'; x: number; y: number; dx: number; dy: number; mods: Modifiers }
  | {
      t: 'key';
      action: 'down' | 'up';
      key: string;
      code: string;
      keyCode: number;
      text?: string;
      location: number;
      repeat: boolean;
      mods: Modifiers;
    }
  /** paste=true: viene del portapapeles local (sujeto a la política de portapapeles). */
  | { t: 'text'; text: string; paste?: boolean }
  | { t: 'nav'; action: 'go'; url: string }
  | { t: 'nav'; action: 'back' | 'forward' | 'reload' | 'stop' }
  | { t: 'tab'; action: 'new'; url?: string }
  | { t: 'tab'; action: 'close' | 'activate'; id: string }
  | { t: 'dialog'; accept: boolean; promptText?: string };

/* ------------------------------------------------------------------ */
/* Cliente → API                                                        */
/* ------------------------------------------------------------------ */

export type ClientMessage =
  | InputMessage
  | { t: 'join'; sessionId: string }
  | { t: 'leave' }
  | { t: 'ping'; ts: number }
  | { t: 'copy' }
  // Profesor
  | { t: 'requestAccess'; control: boolean }
  | { t: 'setMode'; mode: 'observe' | 'control' }
  | { t: 'withdraw' }
  // Alumno
  | { t: 'grant'; teacherId: string; status: 'active' | 'paused'; allowControl: boolean }
  | { t: 'revoke'; teacherId: string }
  | { t: 'settings'; settings: Partial<SessionSettings> }
  | { t: 'browser'; action: 'restart' | 'stop' };

/* ------------------------------------------------------------------ */
/* API → Cliente  (además: frames binarios [u16 ancho][u16 alto][jpeg]) */
/* ------------------------------------------------------------------ */

export type NoticeLevel = 'info' | 'warn' | 'error';

export type ServerMessage =
  | { t: 'snapshot'; s: SessionSnapshot }
  | { t: 'accessRequest'; teacherId: string; teacherName: string; control: boolean }
  | { t: 'notice'; level: NoticeLevel; code: string; message: string }
  | { t: 'clipboard'; text: string }
  | { t: 'dialog'; dialog: DialogInfo | null }
  | { t: 'pong'; ts: number }
  | { t: 'revoked'; reason: string }
  | { t: 'left' };

/* ------------------------------------------------------------------ */
/* Canal interno API ⇄ agente de navegador                             */
/* ------------------------------------------------------------------ */

export type ApiToAgentMessage =
  | InputMessage
  | { t: 'copy'; reqId: string }
  | { t: 'screencast'; on: boolean }
  | { t: 'shutdown' };

export type AgentToApiMessage =
  | { t: 'ready'; version: string }
  | { t: 'tabs'; tabs: TabInfo[] }
  | { t: 'navError'; url: string; error: string; status?: number }
  | { t: 'clipboard'; reqId: string; text: string }
  | { t: 'dialog'; dialog: DialogInfo | null }
  | { t: 'blocked'; what: 'download' | 'upload' | 'permission' | 'url'; detail?: string }
  | { t: 'crashed'; detail: string };

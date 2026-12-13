import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';

/**
 * Cliente mínimo del Chrome DevTools Protocol sobre `--remote-debugging-pipe`.
 *
 * Usar el pipe (fd 3/4) en lugar de un puerto TCP evita que cualquier otro
 * proceso de la máquina pueda conectarse al navegador del alumno.
 * Los mensajes son JSON terminados en '\0'. Se usa el modo "flatten": cada
 * pestaña tiene un `sessionId` y todos los comandos viajan por el mismo pipe.
 */
export interface CdpEvent {
  method: string;
  params: any;
  sessionId?: string;
}

export class CdpClient extends EventEmitter {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();
  private buffer: Buffer[] = [];
  private closed = false;

  constructor(private readonly out: Writable, input: Readable) {
    super();
    input.on('data', (chunk: Buffer) => this.onData(chunk));
    input.on('close', () => this.onClose());
    input.on('error', () => this.onClose());
    out.on('error', () => this.onClose());
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`CDP cerrado (${method})`));
    const id = this.nextId++;
    const msg: Record<string, unknown> = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.out.write(JSON.stringify(msg) + '\0');
    });
  }

  /** Igual que send() pero ignora errores (pestañas que se cierran, etc.). */
  async trySend<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T | undefined> {
    try {
      return await this.send<T>(method, params, sessionId);
    } catch {
      return undefined;
    }
  }

  get isClosed() {
    return this.closed;
  }

  private onData(chunk: Buffer) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0) continue;
      this.buffer.push(chunk.subarray(start, i));
      const raw = Buffer.concat(this.buffer).toString('utf8');
      this.buffer = [];
      start = i + 1;
      this.dispatch(raw);
    }
    if (start < chunk.length) this.buffer.push(chunk.subarray(start));
  }

  private dispatch(raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) {
      const ev: CdpEvent = { method: msg.method, params: msg.params ?? {}, sessionId: msg.sessionId };
      this.emit('event', ev);
    }
  }

  private onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error(`CDP cerrado (${p.method})`));
    this.pending.clear();
    this.emit('close');
  }
}

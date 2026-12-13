import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientMessage, DialogInfo, NoticeLevel, ServerMessage, SessionSnapshot } from '@rc/shared';

export type ConnState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface Frame {
  bitmap: ImageBitmap;
  width: number;
  height: number;
}

export interface SessionHandlers {
  onNotice?: (level: NoticeLevel, message: string, code: string) => void;
  onClipboard?: (text: string) => void;
  onAccessRequest?: (teacherName: string, control: boolean, teacherId: string) => void;
  onRevoked?: (reason: string) => void;
  onLeft?: () => void;
}

/**
 * Conexión en tiempo real con una sesión de navegador remoto.
 * Los frames no pasan por el estado de React (se entregan a suscriptores) para
 * poder pintar a 30+ fps sin re-renderizar la interfaz.
 */
export function useSession(sessionId: string | null | undefined, handlers: SessionHandlers = {}) {
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [conn, setConn] = useState<ConnState>('connecting');
  const [latency, setLatency] = useState<number | null>(null);
  const [fps, setFps] = useState(0);
  const [dialog, setDialog] = useState<DialogInfo | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const frameSubs = useRef(new Set<(f: Frame) => void>());
  const lastFrame = useRef<Frame | null>(null);
  const frameCount = useRef(0);

  useEffect(() => {
    if (!sessionId) return;
    let stopped = false;
    let retry = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let decoding = false;
    let pending: ArrayBuffer | null = null;

    const decode = async (buf: ArrayBuffer) => {
      decoding = true;
      try {
        const view = new DataView(buf);
        const width = view.getUint16(0);
        const height = view.getUint16(2);
        const bitmap = await createImageBitmap(new Blob([buf.slice(4)], { type: 'image/jpeg' }));
        const frame = { bitmap, width, height };
        const prev = lastFrame.current;
        lastFrame.current = frame;
        frameCount.current++;
        frameSubs.current.forEach((cb) => cb(frame));
        prev?.bitmap.close();
      } catch {
        /* frame corrupto: se ignora */
      } finally {
        decoding = false;
        if (pending) {
          const next = pending;
          pending = null;
          void decode(next);
        }
      }
    };

    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      setConn(retry ? 'reconnecting' : 'connecting');

      ws.onopen = () => {
        retry = 0;
        setConn('open');
        ws.send(JSON.stringify({ t: 'join', sessionId } satisfies ClientMessage));
        ws.send(JSON.stringify({ t: 'ping', ts: performance.now() }));
        clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'ping', ts: performance.now() }));
        }, 3000);
      };
      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          if (decoding) pending = ev.data;
          else void decode(ev.data);
          return;
        }
        let msg: ServerMessage;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        const h = handlersRef.current;
        switch (msg.t) {
          case 'snapshot':
            setSnapshot(msg.s);
            if (msg.s.you.access === 'none' || msg.s.you.access === 'pending' || msg.s.you.access === 'paused') {
              lastFrame.current?.bitmap.close();
              lastFrame.current = null;
              setDialog(null);
            }
            break;
          case 'pong':
            setLatency(Math.round(performance.now() - msg.ts));
            break;
          case 'notice':
            h.onNotice?.(msg.level, msg.message, msg.code);
            break;
          case 'clipboard':
            h.onClipboard?.(msg.text);
            break;
          case 'dialog':
            setDialog(msg.dialog);
            break;
          case 'accessRequest':
            h.onAccessRequest?.(msg.teacherName, msg.control, msg.teacherId);
            break;
          case 'revoked':
            lastFrame.current?.bitmap.close();
            lastFrame.current = null;
            h.onRevoked?.(msg.reason);
            break;
          case 'left':
            h.onLeft?.();
            break;
        }
      };
      ws.onclose = (ev) => {
        clearInterval(pingTimer);
        if (wsRef.current === ws) wsRef.current = null;
        if (stopped) return;
        if (ev.code === 4401 || ev.code === 4403) {
          setConn('closed');
          return;
        }
        retry++;
        setConn('reconnecting');
        retryTimer = setTimeout(connect, Math.min(8000, 400 * 2 ** Math.min(retry, 5)));
      };
    };

    connect();
    const fpsTimer = setInterval(() => {
      setFps(frameCount.current);
      frameCount.current = 0;
    }, 1000);

    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      clearInterval(fpsTimer);
      lastFrame.current?.bitmap.close();
      lastFrame.current = null;
      wsRef.current?.close(1000);
      wsRef.current = null;
      setSnapshot(null);
    };
  }, [sessionId]);

  const send = useCallback((msg: ClientMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  const subscribeFrames = useCallback((cb: (f: Frame) => void) => {
    frameSubs.current.add(cb);
    if (lastFrame.current) cb(lastFrame.current);
    return () => {
      frameSubs.current.delete(cb);
    };
  }, []);

  return { snapshot, conn, latency, fps, dialog, send, subscribeFrames };
}

export type SessionHandle = ReturnType<typeof useSession>;

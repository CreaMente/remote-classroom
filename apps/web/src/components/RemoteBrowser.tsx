import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { InputMessage, Modifiers, TabInfo } from '@rc/shared';
import type { SessionHandle } from '../lib/useSession';
import { Icon } from './Icon';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

interface Props {
  session: SessionHandle;
  canView: boolean;
  canControl: boolean;
  clipboardAllowed: boolean;
  /** Contenido sobre la pantalla cuando no se puede ver (o el navegador no está listo). */
  overlay?: ReactNode;
  /** Barra superior (p. ej. aviso de presencia del profesor). */
  banner?: ReactNode;
  accessLabel: string;
}

function displayUrl(url: string) {
  if (!url || url === 'about:blank') return '';
  return url;
}

function tabTitle(t: TabInfo) {
  if (t.title && t.title !== 'about:blank') return t.title;
  if (!t.url || t.url === 'about:blank') return 'Nueva pestaña';
  try {
    return new URL(t.url).host;
  } catch {
    return t.url;
  }
}

export async function deliverClipboard(text: string, toast: (m: string, l?: any, a?: { label: string; run: () => void }) => void) {
  if (!text) return toast('No hay texto seleccionado en el navegador remoto.', 'info');
  try {
    await navigator.clipboard.writeText(text);
    toast('Texto copiado del navegador remoto a tu portapapeles.');
  } catch {
    toast('Texto listo para copiar desde el navegador remoto.', 'info', {
      label: 'Copiar',
      run: () => void navigator.clipboard.writeText(text),
    });
  }
}

export function RemoteBrowser({ session, canView, canControl, clipboardAllowed, overlay, banner, accessLabel }: Props) {
  const { snapshot, send, subscribeFrames, conn, latency, fps, dialog } = session;
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const keysRef = useRef<HTMLTextAreaElement>(null);
  const controlRef = useRef(canControl);
  controlRef.current = canControl;
  const clipRef = useRef(clipboardAllowed);
  clipRef.current = clipboardAllowed;

  const [hasFrame, setHasFrame] = useState(false);
  const [focused, setFocused] = useState(false);
  const [editingUrl, setEditingUrl] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [typeOpen, setTypeOpen] = useState(false);
  const [typeText, setTypeText] = useState('');
  const [promptText, setPromptText] = useState('');

  useEffect(() => {
    setPromptText(dialog?.defaultPrompt ?? '');
  }, [dialog]);

  const tabs = snapshot?.tabs ?? [];
  const active = tabs.find((t) => t.active);
  const browserStatus = snapshot?.browser.status ?? 'stopped';

  /* ------------------------------- pintado ------------------------------- */

  const fit = useCallback(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage || !canvas.width || !canvas.height) return;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    const scale = Math.min(sw / canvas.width, sh / canvas.height);
    canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
    canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
  }, []);

  useEffect(() => {
    if (!canView) {
      setHasFrame(false);
      const c = canvasRef.current;
      c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
      return;
    }
    return subscribeFrames(({ bitmap }) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        fit();
      }
      canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
      setHasFrame(true);
    });
  }, [subscribeFrames, canView, fit]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const ro = new ResizeObserver(fit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [fit]);

  useEffect(() => {
    const onFs = () => setFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  /* -------------------------------- ratón -------------------------------- */

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let pendingMove: InputMessage | null = null;
    let raf = 0;
    let lastDown = { t: 0, x: 0, y: 0, count: 0 };
    const touch = new Map<number, { x: number; y: number; sx: number; sy: number; moved: boolean }>();

    const pos = (e: { clientX: number; clientY: number }) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
        y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
      };
    };
    const mods = (e: MouseEvent | WheelEvent): Modifiers => ({
      alt: e.altKey,
      ctrl: e.ctrlKey || (isMac && e.metaKey),
      meta: isMac ? false : e.metaKey,
      shift: e.shiftKey,
    });
    const btn = (b: number) => (b === 0 ? 'left' : b === 1 ? 'middle' : b === 2 ? 'right' : 'none') as 'left';

    const flush = () => {
      raf = 0;
      if (pendingMove) send(pendingMove as any);
      pendingMove = null;
    };

    const onDown = (e: PointerEvent) => {
      keysRef.current?.focus({ preventScroll: true });
      if (!controlRef.current) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const p = pos(e);
      if (e.pointerType === 'touch') {
        touch.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: false });
        return;
      }
      const now = performance.now();
      const near = Math.abs(e.clientX - lastDown.x) < 5 && Math.abs(e.clientY - lastDown.y) < 5;
      const count = now - lastDown.t < 450 && near ? Math.min(3, lastDown.count + 1) : 1;
      lastDown = { t: now, x: e.clientX, y: e.clientY, count };
      send({ t: 'mouse', action: 'down', ...p, button: btn(e.button), buttons: e.buttons, clickCount: count, mods: mods(e) });
    };
    const onMove = (e: PointerEvent) => {
      if (!controlRef.current) return;
      if (e.pointerType === 'touch') {
        const t = touch.get(e.pointerId);
        if (!t) return;
        const dx = t.x - e.clientX;
        const dy = t.y - e.clientY;
        if (Math.abs(e.clientX - t.sx) + Math.abs(e.clientY - t.sy) > 8) t.moved = true;
        t.x = e.clientX;
        t.y = e.clientY;
        if (t.moved) send({ t: 'wheel', ...pos(e), dx: dx * 1.5, dy: dy * 1.5, mods: {} });
        return;
      }
      pendingMove = { t: 'mouse', action: 'move', ...pos(e), button: 'none', buttons: e.buttons, clickCount: 0, mods: mods(e) };
      if (!raf) raf = requestAnimationFrame(flush);
    };
    const onUp = (e: PointerEvent) => {
      if (!controlRef.current) return;
      if (e.pointerType === 'touch') {
        const t = touch.get(e.pointerId);
        touch.delete(e.pointerId);
        if (t && !t.moved) {
          const p = pos(e);
          send({ t: 'mouse', action: 'down', ...p, button: 'left', buttons: 1, clickCount: 1, mods: {} });
          send({ t: 'mouse', action: 'up', ...p, button: 'left', buttons: 0, clickCount: 1, mods: {} });
        }
        return;
      }
      if (pendingMove) flush();
      send({ t: 'mouse', action: 'up', ...pos(e), button: btn(e.button), buttons: e.buttons, clickCount: lastDown.count, mods: mods(e) });
    };
    const onWheel = (e: WheelEvent) => {
      if (!controlRef.current) return;
      e.preventDefault();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      send({ t: 'wheel', ...pos(e), dx: e.deltaX * k, dy: e.deltaY * k, mods: mods(e) });
    };
    const noMenu = (e: Event) => e.preventDefault();

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', noMenu);
    return () => {
      cancelAnimationFrame(raf);
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', noMenu);
    };
  }, [send]);

  /* ------------------------------- teclado ------------------------------- */

  const keyMods = (e: React.KeyboardEvent): Modifiers => ({
    alt: e.altKey,
    ctrl: e.ctrlKey || (isMac && e.metaKey),
    meta: isMac ? false : e.metaKey,
    shift: e.shiftKey,
  });
  const isPasteCombo = (e: React.KeyboardEvent) => (e.ctrlKey || (isMac && e.metaKey)) && e.key.toLowerCase() === 'v' && clipRef.current;

  // Texto enviado con el último keydown: si a continuación llega un evento `input` con el mismo
  // texto (teclados virtuales, accesibilidad o automatización que generan un `char` aparte), no se
  // reenvía, para no duplicar caracteres en la página remota.
  const lastKeyText = useRef<{ text: string; at: number } | null>(null);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!controlRef.current) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (isPasteCombo(e)) return; // el evento 'paste' trae el texto del portapapeles local
    e.preventDefault();
    const m = keyMods(e);
    const text = e.key === 'Enter' ? '\r' : e.key.length === 1 && !m.ctrl && !m.meta ? e.key : undefined;
    lastKeyText.current = text && text !== '\r' ? { text, at: performance.now() } : null;
    send({ t: 'key', action: 'down', key: e.key, code: e.code, keyCode: e.keyCode, text, location: e.location, repeat: e.repeat, mods: m });
    if (m.ctrl && ['c', 'x'].includes(e.key.toLowerCase()) && clipRef.current) setTimeout(() => send({ t: 'copy' }), 150);
  };
  const onKeyUp = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!controlRef.current || e.keyCode === 229 || isPasteCombo(e)) return;
    e.preventDefault();
    send({ t: 'key', action: 'up', key: e.key, code: e.code, keyCode: e.keyCode, location: e.location, repeat: false, mods: keyMods(e) });
  };
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    if (!controlRef.current) return;
    const text = e.clipboardData.getData('text/plain');
    if (text) send({ t: 'text', text, paste: true });
  };
  const flushTyped = (ta: HTMLTextAreaElement) => {
    const value = ta.value;
    ta.value = '';
    const last = lastKeyText.current;
    lastKeyText.current = null;
    if (last && value === last.text && performance.now() - last.at < 500) return; // ya enviado con keydown
    if (value && controlRef.current) send({ t: 'text', text: value });
  };

  /* ------------------------------- acciones ------------------------------ */

  const go = (e: FormEvent) => {
    e.preventDefault();
    const url = (editingUrl ?? displayUrl(active?.url ?? '')).trim();
    setEditingUrl(null);
    (document.activeElement as HTMLElement | null)?.blur();
    if (!url) return;
    send({ t: 'nav', action: 'go', url });
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void rootRef.current?.requestFullscreen?.();
  };

  const submitTyped = (e: FormEvent) => {
    e.preventDefault();
    if (typeText) send({ t: 'text', text: typeText });
    setTypeText('');
    setTypeOpen(false);
    keysRef.current?.focus({ preventScroll: true });
  };

  const showOverlay = !!overlay;
  const connLabel = conn === 'open' ? 'conectado' : conn === 'closed' ? 'desconectado' : 'reconectando…';

  return (
    <div ref={rootRef} className={`rb${fullscreen ? ' fullscreen' : ''}`}>
      {banner}
      <div className="rb-tabs" role="tablist" aria-label="Pestañas del navegador remoto">
        {tabs.map((t) => (
          <div
            key={t.id}
            role="tab"
            aria-selected={t.active}
            tabIndex={0}
            className={`rb-tab${t.active ? ' active' : ''}`}
            onClick={() => canControl && !t.active && send({ t: 'tab', action: 'activate', id: t.id })}
            onKeyDown={(e) => e.key === 'Enter' && canControl && send({ t: 'tab', action: 'activate', id: t.id })}
            title={t.url}
          >
            <span className="fav">{t.loading ? <span className="spinner" style={{ width: 12, height: 12, borderWidth: 2 }} /> : <Icon name="globe" size={14} />}</span>
            <span className="t">{tabTitle(t)}</span>
            {canControl && (
              <span
                className="x"
                role="button"
                aria-label="Cerrar pestaña"
                onClick={(e) => {
                  e.stopPropagation();
                  send({ t: 'tab', action: 'close', id: t.id });
                }}
              >
                <Icon name="x" size={13} />
              </span>
            )}
          </div>
        ))}
        {canControl && browserStatus === 'running' && (
          <button id="rb-new-tab" className="icon-btn rb-newtab" aria-label="Nueva pestaña" title="Nueva pestaña" onClick={() => send({ t: 'tab', action: 'new' })}>
            <Icon name="plus" size={17} />
          </button>
        )}
      </div>

      <form className="rb-toolbar" onSubmit={go}>
        <button type="button" id="rb-back" className="icon-btn" aria-label="Atrás" title="Atrás" disabled={!canControl || !active?.canGoBack} onClick={() => send({ t: 'nav', action: 'back' })}>
          <Icon name="back" />
        </button>
        <button type="button" id="rb-forward" className="icon-btn" aria-label="Adelante" title="Adelante" disabled={!canControl || !active?.canGoForward} onClick={() => send({ t: 'nav', action: 'forward' })}>
          <Icon name="forward" />
        </button>
        <button
          type="button"
          id="rb-reload"
          className="icon-btn"
          aria-label={active?.loading ? 'Detener' : 'Recargar'}
          title={active?.loading ? 'Detener' : 'Recargar'}
          disabled={!canControl || !active}
          onClick={() => send({ t: 'nav', action: active?.loading ? 'stop' : 'reload' })}
        >
          <Icon name={active?.loading ? 'stop' : 'reload'} />
        </button>
        <label className="rb-url">
          <Icon name={active?.url?.startsWith('https://') ? 'lock' : 'globe'} size={15} />
          <span className="sr-only">Dirección web</span>
          <input
            id="rb-address"
            value={editingUrl ?? displayUrl(active?.url ?? '')}
            onChange={(e) => setEditingUrl(e.target.value)}
            onFocus={(e) => {
              requestAnimationFrame(() => e.target.select());
            }}
            onBlur={() => setEditingUrl(null)}
            placeholder={canControl ? 'Busca en Google o escribe una dirección' : 'Solo observación'}
            disabled={!canControl || browserStatus !== 'running'}
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
          />
        </label>
      </form>

      <div className="rb-stage" ref={stageRef}>
        <canvas
          ref={canvasRef}
          className={`${canControl ? 'control' : ''} ${focused && canControl ? 'focused' : ''}`}
          aria-label="Pantalla del navegador remoto"
          style={{ visibility: hasFrame && canView ? 'visible' : 'hidden' }}
        />
        <textarea
          ref={keysRef}
          className="rb-keys"
          aria-label="Entrada de teclado del navegador remoto"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onPaste={onPaste}
          onInput={(e) => {
            if (!(e.nativeEvent as InputEvent).isComposing) flushTyped(e.currentTarget);
          }}
          onCompositionEnd={(e) => flushTyped(e.currentTarget)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        {!showOverlay && canView && !hasFrame && browserStatus === 'running' && (
          <div className="rb-overlay">
            <div className="box">
              <span className="spinner" />
              <p>Recibiendo imagen del navegador remoto…</p>
            </div>
          </div>
        )}
        {showOverlay && <div className="rb-overlay">{overlay}</div>}
        {!showOverlay && canView && dialog && (
          <div className="rb-overlay">
            <div className="box" style={{ background: 'var(--surface)', color: 'var(--ink)', padding: 22, borderRadius: 18, width: 'min(420px, 100%)' }}>
              <strong style={{ fontSize: 15 }}>
                {dialog.type === 'beforeunload' ? '¿Salir de esta página?' : 'La página dice:'}
              </strong>
              <p style={{ color: 'var(--ink-2)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{dialog.message}</p>
              {dialog.type === 'prompt' && canControl && (
                <input className="input" value={promptText} onChange={(e) => setPromptText(e.target.value)} autoFocus />
              )}
              {canControl ? (
                <div className="row" style={{ justifyContent: 'flex-end', width: '100%' }}>
                  {dialog.type !== 'alert' && (
                    <button className="btn" onClick={() => send({ t: 'dialog', accept: false })}>
                      Cancelar
                    </button>
                  )}
                  <button className="btn btn-primary" onClick={() => send({ t: 'dialog', accept: true, promptText: dialog.type === 'prompt' ? promptText : undefined })}>
                    Aceptar
                  </button>
                </div>
              ) : (
                <p className="muted">Esperando a que responda quien tiene el control.</p>
              )}
            </div>
          </div>
        )}
        {typeOpen && (
          <div className="rb-overlay" onClick={() => setTypeOpen(false)}>
            <form
              className="box"
              onClick={(e) => e.stopPropagation()}
              onSubmit={submitTyped}
              style={{ background: 'var(--surface)', color: 'var(--ink)', padding: 22, borderRadius: 18, width: 'min(440px, 100%)' }}
            >
              <strong>Escribir texto en la página</strong>
              <p className="muted" style={{ fontSize: 13 }}>
                Se escribirá donde esté el cursor en el navegador remoto. Útil en móviles y tabletas.
              </p>
              <textarea className="input" rows={3} value={typeText} onChange={(e) => setTypeText(e.target.value)} autoFocus />
              <div className="row" style={{ justifyContent: 'flex-end', width: '100%' }}>
                <button type="button" className="btn" onClick={() => setTypeOpen(false)}>
                  Cancelar
                </button>
                <button className="btn btn-primary" type="submit">
                  Escribir
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      <div className="rb-status">
        <span>
          <i className={`s-dot ${conn === 'open' ? 'ok' : 'warn'}`} />
          {connLabel}
        </span>
        {latency !== null && <span className="hide-sm">{latency} ms</span>}
        {canView && <span className="hide-sm">{fps} fps</span>}
        {snapshot?.viewport && canView && (
          <span className="hide-sm">
            {snapshot.viewport.width}×{snapshot.viewport.height}
          </span>
        )}
        <span>{accessLabel}</span>
        {canControl && focused && <span className="hide-sm" style={{ color: 'var(--brand-bright)' }}>⌨ teclado activo</span>}
        <span className="spacer" />
        {canControl && (
          <button type="button" onClick={() => setTypeOpen(true)} title="Escribir texto">
            <Icon name="type" size={13} /> Escribir
          </button>
        )}
        {canControl && clipboardAllowed && (
          <button type="button" onClick={() => send({ t: 'copy' })} title="Copiar la selección del navegador remoto a tu equipo">
            <Icon name="copy" size={13} /> Copiar selección
          </button>
        )}
        <button type="button" onClick={toggleFullscreen} title="Pantalla completa">
          <Icon name={fullscreen ? 'minimize' : 'maximize'} size={13} />
        </button>
      </div>
    </div>
  );
}

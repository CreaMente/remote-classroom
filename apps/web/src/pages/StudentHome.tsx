import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { GrantView } from '@rc/shared';
import { AppShell, Modal, usePageTitle } from '../components/Shell';
import { Icon } from '../components/Icon';
import { RemoteBrowser, deliverClipboard } from '../components/RemoteBrowser';
import { api, errorMessage, initials, timeAgo } from '../lib/api';
import { useSession } from '../lib/useSession';
import { useToast } from '../lib/toast';

interface StudentInfo {
  session: { id: string; settings: { clipboardStudent: boolean; clipboardTeacher: boolean } };
  teachers: { id: string; name: string; email: string; since: string }[];
}

function grantLabel(g: GrantView) {
  if (g.status === 'pending') return { text: g.requestedControl ? 'Solicita controlar' : 'Solicita observar', cls: 'chip-amber' };
  if (g.status === 'paused') return { text: 'En pausa', cls: '' };
  if (!g.connected) return { text: 'Reconectando…', cls: '' };
  if (g.allowControl && g.mode === 'control') return { text: 'Controlando', cls: 'chip-amber chip-live' };
  return { text: 'Observando', cls: 'chip-blue chip-live' };
}

export function StudentHome() {
  usePageTitle('Mi navegador');
  const toast = useToast();
  const [info, setInfo] = useState<StudentInfo | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [request, setRequest] = useState<{ teacherId: string; teacherName: string; control: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      setInfo(await api<StudentInfo>('/api/student/session'));
    } catch (e) {
      setLoadErr(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const session = useSession(info?.session.id, {
    onNotice: (level, message) => toast(message, level),
    onClipboard: (text) => void deliverClipboard(text, toast),
    onAccessRequest: (teacherName, control, teacherId) => {
      setRequest({ teacherId, teacherName, control });
      if (document.hidden) document.title = `🔔 ${teacherName} solicita acceso · Aula Remota`;
    },
  });
  const { snapshot, send } = session;
  const grants = snapshot?.grants ?? [];
  const pending = grants.filter((g) => g.status === 'pending');
  const live = grants.filter((g) => g.status !== 'pending');
  const watching = live.filter((g) => g.status === 'active' && g.connected);
  const controlling = watching.filter((g) => g.allowControl && g.mode === 'control');
  const settings = snapshot?.settings ?? info?.session.settings;
  const browser = snapshot?.browser;

  // Cerrar el modal solo si la solicitud (inicial o de subida a control) ya fue atendida o cancelada.
  useEffect(() => {
    if (!request) return;
    const stillWaiting = grants.some(
      (g) => g.teacherId === request.teacherId && (g.status === 'pending' || (!g.allowControl && g.requestedControl)),
    );
    if (!stillWaiting) setRequest(null);
  }, [grants, request]);

  // Restaurar el título de la pestaña al volver a ella o al desaparecer solicitudes pendientes.
  useEffect(() => {
    const restore = () => {
      if (!document.hidden || (!pending.length && !request)) {
        document.title = 'Mi navegador · Aula Remota';
      }
    };
    restore();
    document.addEventListener('visibilitychange', restore);
    return () => document.removeEventListener('visibilitychange', restore);
  }, [pending.length, request]);

  const disconnectAll = () => {
    for (const g of grants) send({ t: 'revoke', teacherId: g.teacherId });
    toast('Profesores desconectados. Ya nadie puede ver ni controlar tu navegador.');
  };

  const removeTeacher = async (id: string, name: string) => {
    if (!confirm(`¿Desvincular a ${name}? Ya no podrá solicitarte acceso hasta que te envíe una nueva invitación.`)) return;
    try {
      await api(`/api/student/teachers/${id}`, { method: 'DELETE' });
      toast(`${name} fue desvinculado.`);
      void load();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  if (loadErr) {
    return (
      <AppShell>
        <div className="page">
          <div className="form-error">{loadErr}</div>
        </div>
      </AppShell>
    );
  }

  const banner =
    watching.length > 0 ? (
      <div className={`presence ${controlling.length ? 'control' : 'observe'}`} role="status">
        <span className="pulse" />
        <span className="grow">
          {controlling.length
            ? `${controlling.map((g) => g.teacherName).join(', ')} puede ver y controlar tu navegador`
            : `${watching.map((g) => g.teacherName).join(', ')} está viendo tu navegador`}
        </span>
        {controlling.length > 0 && (
          <button className="btn btn-sm" onClick={() => controlling.forEach((g) => send({ t: 'grant', teacherId: g.teacherId, status: 'active', allowControl: false }))}>
            <Icon name="eye" size={15} /> Quitar control
          </button>
        )}
        <button id="banner-disconnect" className="btn btn-danger btn-sm" onClick={disconnectAll}>
          <Icon name="unplug" size={15} /> Desconectar
        </button>
      </div>
    ) : pending.length > 0 ? (
      <div className="presence control" role="status">
        <span className="pulse" />
        <span className="grow">
          {pending[0]!.teacherName} {pending[0]!.requestedControl ? 'solicita ver y controlar tu navegador' : 'solicita ver tu navegador'}
        </span>
        <button className="btn btn-sm" onClick={() => send({ t: 'grant', teacherId: pending[0]!.teacherId, status: 'active', allowControl: false })}>
          <Icon name="eye" size={14} /> Observar
        </button>
        <button className="btn btn-primary btn-sm" onClick={() => send({ t: 'grant', teacherId: pending[0]!.teacherId, status: 'active', allowControl: true })}>
          <Icon name="hand" size={14} /> Controlar
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => send({ t: 'revoke', teacherId: pending[0]!.teacherId })}>
          Rechazar
        </button>
      </div>
    ) : null;

  let overlay = null;
  if (session.conn === 'closed') {
    overlay = (
      <div className="box">
        <Icon name="wifi" size={28} />
        <h3>Sesión cerrada</h3>
        <p>Vuelve a iniciar sesión para continuar.</p>
        <Link className="btn btn-primary" to="/entrar">
          Entrar
        </Link>
      </div>
    );
  } else if (!snapshot || browser?.status === 'starting') {
    overlay = (
      <div className="box">
        <span className="spinner" style={{ width: 26, height: 26 }} />
        <h3>Preparando tu navegador privado…</h3>
        <p>Se recuperan tus pestañas y las cuentas que dejaste iniciadas.</p>
      </div>
    );
  } else if (browser?.status === 'error') {
    overlay = (
      <div className="box">
        <Icon name="alert" size={28} />
        <h3>El navegador no está disponible</h3>
        <p>{browser.error}</p>
        <button className="btn btn-primary" onClick={() => send({ t: 'browser', action: 'restart' })}>
          <Icon name="reload" size={16} /> Reiniciar navegador
        </button>
      </div>
    );
  } else if (browser?.status === 'stopped') {
    overlay = (
      <div className="box">
        <Icon name="power" size={28} />
        <h3>Navegador detenido</h3>
        <p>Tu perfil (pestañas y cuentas iniciadas) está guardado.</p>
        <button id="browser-start" className="btn btn-primary" onClick={() => send({ t: 'browser', action: 'restart' })}>
          <Icon name="play" size={16} /> Iniciar navegador
        </button>
      </div>
    );
  }

  return (
    <AppShell
      right={
        live.length > 0 ? (
          <button id="top-disconnect" className="btn btn-danger btn-sm" onClick={disconnectAll} title="Corta la imagen y el control de todos los profesores">
            <Icon name="unplug" size={15} /> Quitar control / Desconectar profesor
          </button>
        ) : (
          <span className="chip chip-green">
            <span className="dot" /> Solo tú
          </span>
        )
      }
    >
      <div className="workspace">
        <RemoteBrowser
          session={session}
          canView
          canControl={browser?.status === 'running'}
          clipboardAllowed={!!settings?.clipboardStudent}
          overlay={overlay}
          banner={banner}
          accessLabel="tú tienes el control"
        />

        <aside className="side" aria-label="Panel de la sesión">
          <section className="card" aria-labelledby="acceso-h">
            <div className="card-head">
              <div>
                <h3 id="acceso-h">Acceso del profesor</h3>
                <p>Tú decides quién ve o controla tu navegador.</p>
              </div>
            </div>
            <div className="card-body">
              {pending.map((g) => (
                <div key={g.teacherId} className="grant pending">
                  <div className="grant-head">
                    <span className="avatar teacher">{initials(g.teacherName)}</span>
                    <div className="grow">
                      <div className="name">{g.teacherName}</div>
                      <div className="mail">{g.requestedControl ? 'Quiere ver y controlar tu navegador' : 'Quiere ver tu navegador'}</div>
                    </div>
                  </div>
                  <div className="grant-actions">
                    <button className="btn btn-sm" onClick={() => send({ t: 'grant', teacherId: g.teacherId, status: 'active', allowControl: false })}>
                      <Icon name="eye" size={15} /> Solo observar
                    </button>
                    <button className="btn btn-primary btn-sm" onClick={() => send({ t: 'grant', teacherId: g.teacherId, status: 'active', allowControl: true })}>
                      <Icon name="hand" size={15} /> Observar y controlar
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={() => send({ t: 'revoke', teacherId: g.teacherId })}>
                      Rechazar
                    </button>
                  </div>
                </div>
              ))}

              {live.map((g) => {
                const l = grantLabel(g);
                return (
                  <div key={g.teacherId} className="grant">
                    <div className="grant-head">
                      <span className="avatar teacher">{initials(g.teacherName)}</span>
                      <div className="grow">
                        <div className="name">{g.teacherName}</div>
                        <div className="mail">Desde {timeAgo(g.since)}</div>
                      </div>
                      <span className={`chip ${l.cls}`}>
                        <span className="dot" />
                        {l.text}
                      </span>
                    </div>
                    {g.requestedControl && !g.allowControl && (
                      <div className="notice-box warn" style={{ padding: '10px 12px', alignItems: 'center' }}>
                        <Icon name="hand" size={16} />
                        <span className="grow">Solicita permiso para controlar.</span>
                        <button
                          className="btn btn-primary btn-sm"
                          onClick={() => send({ t: 'grant', teacherId: g.teacherId, status: g.status === 'paused' ? 'paused' : 'active', allowControl: true })}
                        >
                          Permitir
                        </button>
                      </div>
                    )}
                    <div className="seg" role="group" aria-label="Permiso">
                      <button className={!g.allowControl ? 'on' : ''} onClick={() => send({ t: 'grant', teacherId: g.teacherId, status: g.status === 'paused' ? 'paused' : 'active', allowControl: false })}>
                        <Icon name="eye" size={14} /> Observar
                      </button>
                      <button className={g.allowControl ? 'on' : ''} onClick={() => send({ t: 'grant', teacherId: g.teacherId, status: g.status === 'paused' ? 'paused' : 'active', allowControl: true })}>
                        <Icon name="hand" size={14} /> Controlar
                      </button>
                    </div>
                    <div className="grant-actions">
                      {g.status === 'paused' ? (
                        <button className="btn btn-sm" onClick={() => send({ t: 'grant', teacherId: g.teacherId, status: 'active', allowControl: g.allowControl })}>
                          <Icon name="play" size={14} /> Reanudar
                        </button>
                      ) : (
                        <button className="btn btn-sm" onClick={() => send({ t: 'grant', teacherId: g.teacherId, status: 'paused', allowControl: g.allowControl })}>
                          <Icon name="pause" size={14} /> Pausar
                        </button>
                      )}
                      <button className="btn btn-soft-danger btn-sm" onClick={() => send({ t: 'revoke', teacherId: g.teacherId })}>
                        <Icon name="unplug" size={14} /> Desconectar
                      </button>
                    </div>
                  </div>
                );
              })}

              {!grants.length && (
                <div className="empty" style={{ padding: '18px 8px' }}>
                  <Icon name="shield" size={34} />
                  <span>Nadie está conectado. Cuando un profesor solicite acceso, aparecerá aquí para que lo apruebes.</span>
                </div>
              )}
            </div>
          </section>

          <section className="card" aria-labelledby="priv-h">
            <div className="card-head">
              <h3 id="priv-h">Privacidad de la sesión</h3>
            </div>
            <div className="card-body">
              <label className="switch">
                <input
                  type="checkbox"
                  checked={!!settings?.clipboardStudent}
                  onChange={(e) => send({ t: 'settings', settings: { clipboardStudent: e.target.checked } })}
                />
                <span className="track" />
                <span className="label">
                  Portapapeles para mí
                  <small>Pegar desde mi equipo y copiar hacia él.</small>
                </span>
              </label>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={!!settings?.clipboardTeacher}
                  onChange={(e) => send({ t: 'settings', settings: { clipboardTeacher: e.target.checked } })}
                />
                <span className="track" />
                <span className="label">
                  Portapapeles para el profesor
                  <small>Desactivado por defecto. Permite que el profesor pegue o copie texto.</small>
                </span>
              </label>
              <div className="notice-box" style={{ fontSize: 13 }}>
                <Icon name="info" size={16} />
                <span>
                  Mientras compartes, el profesor ve todo lo que aparece en pantalla. Inicia sesión en tus cuentas cuando nadie esté observando. Descargas y
                  subida de archivos están desactivadas.
                </span>
              </div>
            </div>
          </section>

          <section className="card" aria-labelledby="prof-h">
            <div className="card-head">
              <h3 id="prof-h">Mis profesores</h3>
            </div>
            <ul className="list">
              {info?.teachers.map((t) => (
                <li key={t.id} className="list-row" style={{ padding: '12px 18px' }}>
                  <span className="avatar teacher">{initials(t.name)}</span>
                  <div className="grow">
                    <div className="title">{t.name}</div>
                    <div className="sub">{t.email}</div>
                  </div>
                  <button className="icon-btn" aria-label={`Desvincular a ${t.name}`} title="Desvincular" onClick={() => removeTeacher(t.id, t.name)}>
                    <Icon name="trash" size={16} />
                  </button>
                </li>
              ))}
              {info && !info.teachers.length && (
                <li className="empty" style={{ padding: '18px' }}>
                  Aún no tienes profesores. Abre el enlace de invitación que te envió tu profesor.
                </li>
              )}
            </ul>
          </section>

          <section className="card" aria-labelledby="nav-h">
            <div className="card-head">
              <h3 id="nav-h">Navegador remoto</h3>
              <span className={`chip ${browser?.status === 'running' ? 'chip-green' : browser?.status === 'error' ? 'chip-red' : ''}`}>
                <span className="dot" />
                {browser?.status === 'running' ? 'Activo' : browser?.status === 'starting' ? 'Iniciando' : browser?.status === 'error' ? 'Error' : 'Detenido'}
              </span>
            </div>
            <div className="card-body">
              <p className="muted" style={{ fontSize: 13 }}>
                Tu perfil es privado y aislado: cookies, pestañas y cuentas iniciadas se guardan solo para ti. Se detiene solo tras un rato sin uso.
              </p>
              <div className="row">
                <button className="btn btn-sm" onClick={() => send({ t: 'browser', action: 'restart' })}>
                  <Icon name="reload" size={14} /> Reiniciar
                </button>
                <button className="btn btn-sm" onClick={() => send({ t: 'browser', action: 'stop' })} disabled={browser?.status !== 'running'}>
                  <Icon name="power" size={14} /> Detener
                </button>
                <Link className="btn btn-ghost btn-sm" to="/cuenta">
                  Borrar datos…
                </Link>
              </div>
            </div>
          </section>
        </aside>
      </div>

      {request && (() => {
        const existing = live.find((g) => g.teacherId === request.teacherId);
        const isUpgrade = !!existing;
        return (
          <Modal labelledBy="req-h" onClose={() => setRequest(null)}>
            <span className="avatar teacher" style={{ width: 48, height: 48, fontSize: 16, marginBottom: 14 }}>
              {initials(request.teacherName)}
            </span>
            <h2 id="req-h">{isUpgrade ? `${request.teacherName} solicita control` : `${request.teacherName} solicita acceso`}</h2>
            <p className="muted">
              {isUpgrade
                ? 'Ya está observando tu navegador y pide poder usar el ratón y el teclado. Puedes quitarle el control o desconectarlo en cualquier momento.'
                : `${request.control ? 'Quiere ver tu navegador y poder usar el ratón y el teclado.' : 'Quiere ver tu navegador en tiempo real.'} Podrá ver todo lo que aparezca en pantalla, incluidas tus cuentas abiertas. Puedes desconectarlo en cualquier momento.`}
            </p>
            <div className="modal-actions">
              {isUpgrade ? (
                <>
                  <button
                    id="req-keep-observe"
                    className="btn btn-ghost"
                    onClick={() => {
                      send({ t: 'grant', teacherId: request.teacherId, status: existing.status === 'paused' ? 'paused' : 'active', allowControl: false });
                      setRequest(null);
                    }}
                  >
                    Seguir solo observando
                  </button>
                  <button
                    id="req-control"
                    className="btn btn-primary"
                    onClick={() => {
                      send({ t: 'grant', teacherId: request.teacherId, status: existing.status === 'paused' ? 'paused' : 'active', allowControl: true });
                      setRequest(null);
                    }}
                  >
                    <Icon name="hand" size={16} /> Permitir control
                  </button>
                </>
              ) : (
                <>
                  <button
                    id="req-deny"
                    className="btn btn-ghost"
                    onClick={() => {
                      send({ t: 'revoke', teacherId: request.teacherId });
                      setRequest(null);
                    }}
                  >
                    Rechazar
                  </button>
                  <button
                    id="req-observe"
                    className="btn"
                    onClick={() => {
                      send({ t: 'grant', teacherId: request.teacherId, status: 'active', allowControl: false });
                      setRequest(null);
                    }}
                  >
                    <Icon name="eye" size={16} /> Solo observar
                  </button>
                  <button
                    id="req-control"
                    className="btn btn-primary"
                    onClick={() => {
                      send({ t: 'grant', teacherId: request.teacherId, status: 'active', allowControl: true });
                      setRequest(null);
                    }}
                  >
                    <Icon name="hand" size={16} /> Observar y controlar
                  </button>
                </>
              )}
            </div>
          </Modal>
        );
      })()}
    </AppShell>
  );
}

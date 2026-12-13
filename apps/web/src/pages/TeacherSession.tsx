import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell, usePageTitle } from '../components/Shell';
import { Icon } from '../components/Icon';
import { RemoteBrowser, deliverClipboard } from '../components/RemoteBrowser';
import { initials, timeAgo } from '../lib/api';
import { useSession } from '../lib/useSession';
import { useToast } from '../lib/toast';

const ACCESS_TEXT: Record<string, string> = {
  control: 'controlando',
  observe: 'observando',
  pending: 'esperando aprobación',
  paused: 'acceso en pausa',
  none: 'sin acceso',
};

export function TeacherSession() {
  usePageTitle('Sesión del alumno');
  const { sessionId } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const [revoked, setRevoked] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState<string | null>(null);

  const session = useSession(sessionId, {
    onNotice: (level, message, code) => {
      if (code === 'forbidden' || code === 'not_found') setForbidden(message);
      else toast(message, level);
    },
    onClipboard: (text) => void deliverClipboard(text, toast),
    onRevoked: (reason) => {
      setRevoked(reason);
      toast(reason, 'warn');
    },
    onLeft: () => setForbidden('Ya no tienes acceso a esta sesión.'),
  });
  const { snapshot, send } = session;
  const access = snapshot?.you.access ?? 'none';
  const grant = snapshot?.grants[0];
  const canView = access === 'observe' || access === 'control';
  const canControl = access === 'control';
  const studentName = snapshot?.student.name ?? 'Alumno';
  const browserRunning = snapshot?.browser.status === 'running';

  const request = (control: boolean) => {
    setRevoked(null);
    send({ t: 'requestAccess', control });
  };

  const finish = () => {
    send({ t: 'withdraw' });
    nav('/profesor');
  };

  let overlay = null;
  if (forbidden) {
    overlay = (
      <div className="box">
        <Icon name="lock" size={28} />
        <h3>Sin acceso</h3>
        <p>{forbidden}</p>
        <Link className="btn btn-primary" to="/profesor">
          Volver a mis alumnos
        </Link>
      </div>
    );
  } else if (!snapshot) {
    overlay = (
      <div className="box">
        <span className="spinner" style={{ width: 26, height: 26 }} />
        <p>Conectando…</p>
      </div>
    );
  } else if (access === 'none') {
    overlay = (
      <div className="box">
        <Icon name="shield" size={30} />
        <h3>{revoked ? 'Acceso finalizado' : `Solicita acceso a ${studentName}`}</h3>
        <p>
          {revoked ??
            (snapshot.studentOnline
              ? `${studentName} recibirá tu solicitud y decidirá si puedes observar o también controlar.`
              : `${studentName} no está conectado. Pídele que abra Aula Remota para poder aprobar tu acceso.`)}
        </p>
        <div className="row" style={{ justifyContent: 'center' }}>
          <button id="request-observe" className="btn" onClick={() => request(false)} disabled={!snapshot.studentOnline}>
            <Icon name="eye" size={16} /> Solicitar observar
          </button>
          <button id="request-control" className="btn btn-primary" onClick={() => request(true)} disabled={!snapshot.studentOnline}>
            <Icon name="hand" size={16} /> Solicitar control
          </button>
        </div>
      </div>
    );
  } else if (access === 'pending') {
    overlay = (
      <div className="box">
        <span className="spinner" style={{ width: 26, height: 26 }} />
        <h3>Esperando a {studentName}</h3>
        <p>Tu solicitud aparece en su pantalla. No verás nada hasta que la apruebe.</p>
        <button className="btn btn-sm" onClick={() => send({ t: 'withdraw' })}>
          Cancelar solicitud
        </button>
      </div>
    );
  } else if (access === 'paused') {
    overlay = (
      <div className="box">
        <Icon name="pause" size={28} />
        <h3>Acceso en pausa</h3>
        <p>{studentName} pausó temporalmente tu acceso. Podrás continuar cuando lo reanude.</p>
      </div>
    );
  } else if (!browserRunning) {
    overlay = (
      <div className="box">
        <span className="spinner" style={{ width: 26, height: 26 }} />
        <h3>El navegador del alumno no está activo</h3>
        <p>{snapshot.browser.error ?? 'Esperando a que el alumno lo inicie.'}</p>
      </div>
    );
  }

  return (
    <AppShell
      right={
        canView || access === 'paused' ? (
          <button id="teacher-finish" className="btn btn-soft-danger btn-sm" onClick={finish}>
            <Icon name="unplug" size={15} /> Finalizar sesión
          </button>
        ) : null
      }
    >
      <div className="workspace">
        <RemoteBrowser
          session={session}
          canView={canView}
          canControl={canControl && browserRunning}
          clipboardAllowed={!!snapshot?.settings.clipboardTeacher}
          overlay={overlay}
          accessLabel={ACCESS_TEXT[access] ?? access}
        />

        <aside className="side" aria-label="Panel del profesor">
          <section className="card">
            <div className="card-head">
              <div className="row" style={{ gap: 12 }}>
                <span className="avatar">{initials(studentName)}</span>
                <div>
                  <h3>{studentName}</h3>
                  <p>{snapshot?.studentOnline ? 'Conectado ahora' : 'Desconectado'}</p>
                </div>
              </div>
              {snapshot?.studentOnline ? (
                <span className="chip chip-green chip-live">
                  <span className="dot" /> En línea
                </span>
              ) : (
                <span className="chip">
                  <span className="dot" /> Fuera
                </span>
              )}
            </div>
            <div className="card-body">
              <dl className="kv">
                <dt>Tu acceso</dt>
                <dd>{ACCESS_TEXT[access] ?? access}</dd>
                {grant && grant.status !== 'pending' && (
                  <>
                    <dt>Permitido</dt>
                    <dd>{grant.allowControl ? 'Observar y controlar' : 'Solo observar'}</dd>
                    <dt>Desde</dt>
                    <dd>{timeAgo(grant.since)}</dd>
                  </>
                )}
                <dt>Navegador</dt>
                <dd>{snapshot?.browser.status === 'running' ? 'Activo' : snapshot?.browser.status === 'starting' ? 'Iniciando' : 'Detenido'}</dd>
                <dt>Portapapeles</dt>
                <dd>{snapshot?.settings.clipboardTeacher ? 'Permitido' : 'Desactivado'}</dd>
              </dl>
            </div>
          </section>

          {grant && grant.status === 'active' && (
            <section className="card">
              <div className="card-head">
                <h3>Modo</h3>
              </div>
              <div className="card-body">
                <div className="seg" role="group" aria-label="Modo">
                  <button id="mode-observe" className={grant.mode === 'observe' || !grant.allowControl ? 'on' : ''} onClick={() => send({ t: 'setMode', mode: 'observe' })}>
                    <Icon name="eye" size={14} /> Observar
                  </button>
                  <button
                    id="mode-control"
                    className={grant.allowControl && grant.mode === 'control' ? 'on' : ''}
                    onClick={() => send({ t: 'setMode', mode: 'control' })}
                    disabled={!grant.allowControl}
                    title={grant.allowControl ? '' : 'El alumno solo autorizó observación'}
                  >
                    <Icon name="hand" size={14} /> Controlar
                  </button>
                </div>
                {!grant.allowControl && (
                  <button id="request-upgrade" className="btn btn-sm" onClick={() => request(true)} disabled={grant.requestedControl}>
                    <Icon name="hand" size={14} /> {grant.requestedControl ? 'Control solicitado…' : 'Solicitar control'}
                  </button>
                )}
                <p className="muted" style={{ fontSize: 13 }}>
                  {canControl
                    ? 'Haz clic en la pantalla para usar ratón y teclado. El alumno puede recuperar el control en cualquier momento.'
                    : 'En modo observación ves la pantalla en tiempo real sin interactuar.'}
                </p>
              </div>
            </section>
          )}

          <section className="card">
            <div className="card-head">
              <h3>Buenas prácticas</h3>
            </div>
            <div className="card-body" style={{ fontSize: 13.5, color: 'var(--ink-2)' }}>
              <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                <Icon name="key" size={16} style={{ flex: 'none', marginTop: 2 }} />
                <span>Nunca pidas contraseñas. Si hace falta iniciar sesión, deja que el alumno lo haga mientras pasas a observar o pausas.</span>
              </div>
              <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                <Icon name="activity" size={16} style={{ flex: 'none', marginTop: 2 }} />
                <span>Tus conexiones y cambios de permiso quedan registrados (sin contenido de páginas).</span>
              </div>
              {canView && (
                <button className="btn btn-soft-danger btn-sm" onClick={finish}>
                  <Icon name="unplug" size={14} /> Finalizar y salir
                </button>
              )}
            </div>
          </section>
        </aside>
      </div>
    </AppShell>
  );
}

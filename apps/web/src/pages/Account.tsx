import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { AppShell, Modal, usePageTitle } from '../components/Shell';
import { Icon } from '../components/Icon';
import { api, errorMessage, formatDate } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';

interface AuditEvent {
  id: string;
  at: string;
  type: string;
  detail: Record<string, any>;
  actor: { id: string; name: string } | null;
  subject: { id: string; name: string } | null;
}

const EVENT_TEXT: Record<string, (e: AuditEvent) => string> = {
  account_created: () => 'Cuenta creada',
  login: (e) => `Inicio de sesión${e.detail?.mfa ? ' (con verificación en dos pasos)' : ''}`,
  login_failed: () => 'Intento de inicio de sesión fallido',
  logout: () => 'Cierre de sesión',
  mfa_failed: () => 'Código de verificación incorrecto',
  mfa_enabled: () => 'Verificación en dos pasos activada',
  mfa_disabled: () => 'Verificación en dos pasos desactivada',
  password_changed: () => 'Contraseña cambiada',
  invite_created: () => 'Invitación creada',
  invite_revoked: () => 'Invitación revocada',
  invite_accepted: (e) => `${e.actor?.name ?? 'Alumno'} aceptó la invitación de ${e.subject?.name ?? 'profesor'}`,
  unlinked: (e) => `${e.actor?.name ?? 'Alguien'} desvinculó a ${e.subject?.name ?? 'otra cuenta'}`,
  student_connected: (e) => `${e.actor?.name ?? 'Alumno'} abrió su sesión`,
  student_disconnected: (e) => `${e.actor?.name ?? 'Alumno'} cerró su sesión`,
  teacher_joined: (e) => `${e.actor?.name ?? 'Profesor'} abrió la sesión de ${e.subject?.name ?? 'alumno'}`,
  access_requested: (e) => `${e.actor?.name ?? 'Profesor'} solicitó ${e.detail?.control ? 'controlar' : 'observar'}`,
  control_requested: (e) => `${e.actor?.name ?? 'Profesor'} solicitó control`,
  access_granted: (e) => `${e.actor?.name ?? 'Alumno'} autorizó a ${e.subject?.name ?? 'profesor'} a ${e.detail?.control ? 'observar y controlar' : 'observar'}`,
  access_denied: (e) => `${e.actor?.name ?? 'Alumno'} rechazó la solicitud de ${e.subject?.name ?? 'profesor'}`,
  access_paused: (e) => `${e.actor?.name ?? 'Alumno'} pausó el acceso de ${e.subject?.name ?? 'profesor'}`,
  access_resumed: (e) => `${e.actor?.name ?? 'Alumno'} reanudó el acceso de ${e.subject?.name ?? 'profesor'}`,
  control_granted: (e) => `${e.actor?.name ?? 'Alumno'} permitió control a ${e.subject?.name ?? 'profesor'}`,
  control_revoked: (e) => `${e.actor?.name ?? 'Alumno'} quitó el control a ${e.subject?.name ?? 'profesor'}`,
  access_revoked: (e) => `${e.actor?.name ?? 'Alumno'} desconectó a ${e.subject?.name ?? 'profesor'}`,
  access_withdrawn: (e) => `${e.actor?.name ?? 'Profesor'} finalizó su acceso`,
  access_ended: (e) =>
    e.detail?.reason === 'student_offline' ? 'El acceso terminó porque el alumno salió de la sesión' : 'El acceso terminó por desconexión del profesor',
  mode_changed: (e) => `${e.actor?.name ?? 'Profesor'} cambió a modo ${e.detail?.mode === 'control' ? 'control' : 'observación'}`,
  settings_changed: () => 'Ajustes de portapapeles actualizados',
  browser_started: () => 'Navegador remoto iniciado',
  browser_stopped: () => 'Navegador remoto detenido',
  browser_crashed: () => 'El navegador remoto se cerró inesperadamente',
  browser_profile_reset: () => 'Datos del navegador remoto borrados',
};

export function Account() {
  usePageTitle('Cuenta y privacidad');
  const { user, refresh, setUser } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [mfa, setMfa] = useState<{ qr: string; secret: string } | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [disableOpen, setDisableOpen] = useState(false);
  const [pw, setPw] = useState({ current: '', next: '' });
  const [confirmAction, setConfirmAction] = useState<null | 'reset' | 'delete'>(null);
  const [confirmPw, setConfirmPw] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ events: AuditEvent[] }>('/api/audit')
      .then((r) => setEvents(r.events))
      .catch(() => setEvents([]));
  }, []);

  if (!user) return null;

  const startMfa = async () => {
    try {
      setMfa(await api('/api/account/mfa/setup', { body: {} }));
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const enableMfa = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/api/account/mfa/enable', { body: { code: mfaCode } });
      toast('Verificación en dos pasos activada.');
      setMfa(null);
      setMfaCode('');
      void refresh();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const disableMfa = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/api/account/mfa/disable', { body: { code: mfaCode, password: confirmPw } });
      toast('Verificación en dos pasos desactivada.');
      setDisableOpen(false);
      setMfaCode('');
      setConfirmPw('');
      void refresh();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/api/account/password', { body: pw });
      toast('Contraseña actualizada. Se cerraron tus otras sesiones.');
      setPw({ current: '', next: '' });
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };
  const runConfirm = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (confirmAction === 'reset') {
        await api('/api/student/reset-browser', { body: { password: confirmPw } });
        toast('Se borraron las cookies, cuentas iniciadas y pestañas de tu navegador remoto.');
      } else {
        await api('/api/account', { method: 'DELETE', body: { password: confirmPw } });
        setUser(null);
        nav('/', { replace: true });
        return;
      }
      setConfirmAction(null);
      setConfirmPw('');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppShell>
      <main className="page">
        <div className="page-head">
          <div>
            <p className="eyebrow">Cuenta y privacidad</p>
            <h1 style={{ marginTop: 6 }}>{user.name}</h1>
            <p>
              {user.email} · {user.role === 'teacher' ? 'Profesor' : 'Alumno'} · cuenta creada el {formatDate(user.createdAt)}
            </p>
          </div>
          <a className="btn" href="/api/account/export" download>
            <Icon name="download" size={16} /> Exportar mis datos
          </a>
        </div>

        <div className="grid-2">
          <div className="stack">
            <section className="card" aria-labelledby="act-h">
              <div className="card-head">
                <div>
                  <h2 id="act-h">Registro de actividad</h2>
                  <p>Conexiones y permisos. Nunca se registra el contenido de las páginas, teclas ni portapapeles.</p>
                </div>
              </div>
              <ul className="audit">
                {events?.map((e) => (
                  <li key={e.id}>
                    <time dateTime={e.at}>{formatDate(e.at)}</time>
                    <span>{EVENT_TEXT[e.type]?.(e) ?? e.type}</span>
                  </li>
                ))}
                {events && !events.length && <li className="empty">Sin actividad todavía.</li>}
                {!events && (
                  <li className="empty">
                    <span className="spinner" />
                  </li>
                )}
              </ul>
            </section>
          </div>

          <div className="stack">
            <section className="card" aria-labelledby="mfa-h">
              <div className="card-head">
                <div>
                  <h3 id="mfa-h">Verificación en dos pasos</h3>
                  <p>{user.role === 'teacher' ? 'Muy recomendable para profesores.' : 'Protección adicional para tu cuenta.'}</p>
                </div>
                <span className={`chip ${user.mfaEnabled ? 'chip-green' : ''}`}>{user.mfaEnabled ? 'Activada' : 'Desactivada'}</span>
              </div>
              <div className="card-pad">
                {user.mfaEnabled ? (
                  <button className="btn btn-sm" onClick={() => setDisableOpen(true)}>
                    Desactivar
                  </button>
                ) : mfa ? (
                  <form className="form" onSubmit={enableMfa}>
                    <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                      <img src={mfa.qr} width={148} height={148} alt="Código QR para la aplicación de autenticación" style={{ borderRadius: 10, border: '1px solid var(--line)' }} />
                      <p className="muted" style={{ fontSize: 13 }}>
                        Escanéalo con Google Authenticator, 1Password, Authy u otra app compatible. Clave manual:{' '}
                        <code style={{ wordBreak: 'break-all' }}>{mfa.secret}</code>
                      </p>
                    </div>
                    <label className="field">
                      <span>Código de 6 dígitos</span>
                      <input className="input mono" inputMode="numeric" maxLength={6} value={mfaCode} onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, ''))} required />
                    </label>
                    <button className="btn btn-primary btn-sm" disabled={mfaCode.length !== 6}>
                      Activar
                    </button>
                  </form>
                ) : (
                  <button id="mfa-start" className="btn btn-sm" onClick={startMfa}>
                    <Icon name="shield" size={15} /> Configurar
                  </button>
                )}
              </div>
            </section>

            <section className="card" aria-labelledby="pw-h">
              <div className="card-head">
                <h3 id="pw-h">Contraseña de Aula Remota</h3>
              </div>
              <form className="card-pad form" onSubmit={changePassword}>
                <label className="field">
                  <span>Actual</span>
                  <input className="input" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required />
                </label>
                <label className="field">
                  <span>Nueva</span>
                  <input className="input" type="password" autoComplete="new-password" minLength={10} value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required />
                </label>
                <button className="btn btn-sm">Cambiar contraseña</button>
              </form>
            </section>

            <section className="card" aria-labelledby="data-h">
              <div className="card-head">
                <h3 id="data-h">Tus datos</h3>
              </div>
              <div className="card-body" style={{ padding: 22 }}>
                {user.role === 'student' && (
                  <div className="stack" style={{ gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>Borrar datos del navegador remoto</strong>
                    <p className="muted" style={{ fontSize: 13 }}>
                      Elimina cookies, cuentas iniciadas (Google, Flow…) y pestañas guardadas. Tu cuenta de Aula Remota y tus profesores se conservan.
                    </p>
                    <button id="reset-browser" className="btn btn-sm" onClick={() => setConfirmAction('reset')}>
                      <Icon name="trash" size={14} /> Borrar datos del navegador
                    </button>
                  </div>
                )}
                <div className="stack" style={{ gap: 8 }}>
                  <strong style={{ fontSize: 14 }}>Eliminar cuenta</strong>
                  <p className="muted" style={{ fontSize: 13 }}>
                    Borra tu cuenta, vínculos, invitaciones{user.role === 'student' ? ' y tu perfil de navegador' : ''} de forma permanente.
                  </p>
                  <button id="delete-account" className="btn btn-soft-danger btn-sm" onClick={() => setConfirmAction('delete')}>
                    Eliminar mi cuenta
                  </button>
                </div>
              </div>
            </section>
          </div>
        </div>
      </main>

      {confirmAction && (
        <Modal labelledBy="confirm-h" onClose={() => setConfirmAction(null)}>
          <form onSubmit={runConfirm}>
            <h2 id="confirm-h">{confirmAction === 'reset' ? '¿Borrar datos del navegador remoto?' : '¿Eliminar tu cuenta?'}</h2>
            <p className="muted">
              {confirmAction === 'reset'
                ? 'Tendrás que volver a iniciar sesión en tus cuentas dentro del navegador remoto. No se puede deshacer.'
                : 'Esta acción es permanente y no se puede deshacer.'}
            </p>
            <label className="field" style={{ marginTop: 16 }}>
              <span>Confirma con tu contraseña de Aula Remota</span>
              <input className="input" type="password" autoComplete="current-password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} required autoFocus />
            </label>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmAction(null)}>
                Cancelar
              </button>
              <button className="btn btn-danger" disabled={busy}>
                {busy ? <span className="spinner" /> : confirmAction === 'reset' ? 'Borrar datos' : 'Eliminar cuenta'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {disableOpen && (
        <Modal labelledBy="mfa-off-h" onClose={() => setDisableOpen(false)}>
          <form onSubmit={disableMfa} className="form">
            <h2 id="mfa-off-h">Desactivar verificación en dos pasos</h2>
            <label className="field">
              <span>Contraseña</span>
              <input className="input" type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} required />
            </label>
            <label className="field">
              <span>Código actual</span>
              <input className="input mono" inputMode="numeric" maxLength={6} value={mfaCode} onChange={(e) => setMfaCode(e.target.value.replace(/\D/g, ''))} required />
            </label>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setDisableOpen(false)}>
                Cancelar
              </button>
              <button className="btn btn-danger">Desactivar</button>
            </div>
          </form>
        </Modal>
      )}
    </AppShell>
  );
}

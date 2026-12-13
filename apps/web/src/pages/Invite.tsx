import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { usePageTitle } from '../components/Shell';
import { Icon } from '../components/Icon';
import { api, errorMessage, formatDate } from '../lib/api';
import { homeFor, useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import { AuthLayout, RegisterForm } from './Auth';

interface Lookup {
  valid: boolean;
  reason?: string;
  teacherName?: string;
  expiresAt?: string;
  emailRestricted?: boolean;
}

export function Invite() {
  usePageTitle('Invitación');
  const { token = '' } = useParams();
  const { user, loading, setUser, logout } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const [info, setInfo] = useState<Lookup | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    api<Lookup>(`/api/invites/lookup/${encodeURIComponent(token)}`)
      .then(setInfo)
      .catch((e) => setInfo({ valid: false, reason: errorMessage(e) }));
  }, [token]);

  const accept = async () => {
    setBusy(true);
    setErr('');
    try {
      const r = await api<{ teacherName: string; already: boolean }>('/api/invites/accept', { body: { token } });
      toast(r.already ? `Ya estabas vinculado con ${r.teacherName}.` : `Listo: ${r.teacherName} ya puede solicitarte acceso.`);
      nav('/alumno', { replace: true });
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (!info || loading) {
    return (
      <AuthLayout>
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 200 }}>
          <span className="spinner" />
        </div>
      </AuthLayout>
    );
  }

  if (!info.valid) {
    return (
      <AuthLayout>
        <h1>Invitación no disponible</h1>
        <p className="lead">{info.reason}</p>
        <div className="notice-box">
          <Icon name="info" />
          <span>Pide a tu profesor un enlace nuevo. Las invitaciones caducan y pueden tener un número limitado de usos.</span>
        </div>
        <p style={{ marginTop: 20 }}>
          <Link to="/">Ir al inicio</Link>
        </p>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout quote={`${info.teacherName} te invita a su clase.`}>
      <p className="eyebrow">Invitación de</p>
      <h1 style={{ marginTop: 6 }}>{info.teacherName}</h1>
      <p className="lead">
        Al aceptar, tendrás tu propio navegador remoto y {info.teacherName} podrá <b>solicitarte</b> acceso. Tú decides siempre si puede observar o
        controlar, y puedes desconectarlo cuando quieras.
        {info.expiresAt && <> Válida hasta el {formatDate(info.expiresAt)}.</>}
      </p>

      {err && (
        <div className="form-error" role="alert" style={{ marginBottom: 16 }}>
          {err}
        </div>
      )}

      {user ? (
        user.role === 'student' ? (
          <div className="stack">
            <div className="notice-box">
              <Icon name="user" />
              <span>
                Has iniciado sesión como <b>{user.name}</b> ({user.email}).
              </span>
            </div>
            <button id="invite-accept" className="btn btn-primary btn-lg btn-block" onClick={accept} disabled={busy}>
              {busy ? <span className="spinner" /> : 'Aceptar invitación'}
            </button>
          </div>
        ) : (
          <div className="stack">
            <div className="notice-box warn">
              <Icon name="alert" />
              <span>Estás conectado con una cuenta de profesor. Las invitaciones son para cuentas de alumno.</span>
            </div>
            <button className="btn btn-block" onClick={() => void logout()}>
              Cerrar sesión y continuar como alumno
            </button>
          </div>
        )
      ) : (
        <>
          {info.emailRestricted && (
            <div className="notice-box" style={{ marginBottom: 16 }}>
              <Icon name="mail" />
              <span>Esta invitación es para un correo específico. Usa el correo al que te la enviaron.</span>
            </div>
          )}
          <RegisterForm
            fixedRole="student"
            inviteToken={token}
            onDone={(u) => {
              setUser(u);
              nav(homeFor(u), { replace: true });
            }}
          />
          <p className="muted" style={{ fontSize: 14, textAlign: 'center', marginTop: 16 }}>
            ¿Ya tienes cuenta de alumno? <Link to={`/entrar?next=${encodeURIComponent(`/invite/${token}`)}`}>Entra y acepta</Link>
          </p>
        </>
      )}
    </AuthLayout>
  );
}

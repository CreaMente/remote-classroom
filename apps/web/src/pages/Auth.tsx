import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import type { PublicUser, Role } from '@rc/shared';
import { Brand, usePageTitle } from '../components/Shell';
import { Icon } from '../components/Icon';
import { api, errorMessage } from '../lib/api';
import { homeFor, useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';

export function AuthLayout({ children, quote }: { children: ReactNode; quote?: string }) {
  return (
    <div className="auth-wrap">
      <aside className="auth-side">
        <Brand />
        <div>
          <blockquote>{quote ?? 'Ayudar a un alumno, sin pedirle nunca su contraseña.'}</blockquote>
          <div className="promises">
            <div>
              <Icon name="check" /> El alumno inicia sus cuentas dentro de su navegador remoto privado.
            </div>
            <div>
              <Icon name="check" /> El profesor solo observa o controla con autorización explícita.
            </div>
            <div>
              <Icon name="check" /> Un botón siempre visible corta el acceso al instante.
            </div>
          </div>
        </div>
        <p className="side-foot" style={{ fontSize: 13, color: 'var(--chrome-ink-2)' }}>
          Sin extensiones · Sin instalaciones · Perfiles aislados por alumno
        </p>
      </aside>
      <main className="auth-main">
        <div className="auth-card">{children}</div>
      </main>
    </div>
  );
}

export function MfaForm({ onDone }: { onDone: (u: PublicUser) => void }) {
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const r = await api<{ user: PublicUser }>('/api/auth/mfa', { body: { code } });
      onDone(r.user);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="form" onSubmit={submit}>
      <h1>Verificación en dos pasos</h1>
      <p className="lead">Escribe el código de 6 dígitos de tu aplicación de autenticación.</p>
      {err && <div className="form-error">{err}</div>}
      <label className="field">
        <span>Código</span>
        <input
          id="mfa-code"
          className="input mono"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          autoFocus
          required
        />
      </label>
      <button id="mfa-submit" className="btn btn-primary btn-lg btn-block" disabled={busy || code.length !== 6}>
        {busy ? <span className="spinner" /> : 'Verificar'}
      </button>
    </form>
  );
}

export function Login() {
  usePageTitle('Entrar');
  const { user, loading, mfaRequired, setUser, setMfaRequired } = useAuth();
  const [params] = useSearchParams();
  const nav = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const next = params.get('next');

  const safeNext = next && next.startsWith('/') && !next.startsWith('//') ? next : null;

  if (!loading && user && !mfaRequired) return <Navigate to={safeNext ?? homeFor(user)} replace />;

  const finish = (u: PublicUser) => {
    setUser(u);
    setMfaRequired(false);
    nav(safeNext ?? homeFor(u), { replace: true });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const r = await api<{ user?: PublicUser; mfaRequired?: boolean }>('/api/auth/login', { body: { email, password } });
      if (r.mfaRequired) setMfaRequired(true);
      else if (r.user) finish(r.user);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      {mfaRequired ? (
        <MfaForm onDone={finish} />
      ) : (
        <form className="form" onSubmit={submit}>
          <div>
            <h1>Bienvenido de nuevo</h1>
            <p className="lead">Entra a tu cuenta de Aula Remota.</p>
          </div>
          {err && <div className="form-error" role="alert">{err}</div>}
          <label className="field">
            <span>Correo electrónico</span>
            <input id="login-email" className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          </label>
          <label className="field">
            <span>Contraseña</span>
            <input id="login-password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>
          <button id="login-submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
            {busy ? <span className="spinner" /> : 'Entrar'}
          </button>
          <p className="muted" style={{ fontSize: 14, textAlign: 'center' }}>
            ¿No tienes cuenta? <Link to="/registro">Crear una</Link>
          </p>
        </form>
      )}
    </AuthLayout>
  );
}

export function RegisterForm({ inviteToken, onDone, fixedRole }: { inviteToken?: string; onDone: (u: PublicUser) => void; fixedRole?: Role }) {
  const [params] = useSearchParams();
  const [role, setRole] = useState<Role>(fixedRole ?? (params.get('rol') === 'teacher' ? 'teacher' : 'student'));
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [teacherCode, setTeacherCode] = useState('');
  const [signup, setSignup] = useState<'open' | 'code' | 'closed'>('open');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  useEffect(() => {
    api<{ teacherSignup: 'open' | 'code' | 'closed' }>('/api/config')
      .then((c) => setSignup(c.teacherSignup))
      .catch(() => {});
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const r = await api<{ user: PublicUser; invite?: { teacherName: string } }>('/api/auth/register', {
        body: { name, email, password, role, teacherCode: teacherCode || undefined, inviteToken },
      });
      if (r.invite) toast(`Quedaste vinculado con ${r.invite.teacherName}.`);
      onDone(r.user);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form" onSubmit={submit}>
      {err && <div className="form-error" role="alert">{err}</div>}
      {!fixedRole && (
        <div className="role-pick" role="radiogroup" aria-label="Tipo de cuenta">
          <label>
            <input type="radio" name="role" id="role-student" checked={role === 'student'} onChange={() => setRole('student')} />
            <b>Soy alumno</b>
            <small>Uso mi navegador remoto y recibo ayuda.</small>
          </label>
          <label>
            <input type="radio" name="role" id="role-teacher" checked={role === 'teacher'} onChange={() => setRole('teacher')} disabled={signup === 'closed'} />
            <b>Soy profesor</b>
            <small>{signup === 'closed' ? 'Registro cerrado por el administrador.' : 'Invito alumnos y les ayudo con permiso.'}</small>
          </label>
        </div>
      )}
      <label className="field">
        <span>Nombre</span>
        <input id="reg-name" className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required minLength={2} maxLength={80} />
      </label>
      <label className="field">
        <span>Correo electrónico</span>
        <input id="reg-email" className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </label>
      <label className="field">
        <span>Contraseña de Aula Remota</span>
        <input id="reg-password" className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} />
        <small>Mínimo 10 caracteres. Es solo para Aula Remota: nunca uses aquí la contraseña de Google.</small>
      </label>
      {role === 'teacher' && signup === 'code' && (
        <label className="field">
          <span>Código de registro de profesor</span>
          <input id="reg-teacher-code" className="input mono" value={teacherCode} onChange={(e) => setTeacherCode(e.target.value)} required />
          <small>Te lo proporciona el administrador de tu centro.</small>
        </label>
      )}
      <button id="reg-submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
        {busy ? <span className="spinner" /> : 'Crear cuenta'}
      </button>
    </form>
  );
}

export function Register() {
  usePageTitle('Crear cuenta');
  const { user, loading, setUser } = useAuth();
  const nav = useNavigate();
  if (!loading && user) return <Navigate to={homeFor(user)} replace />;
  return (
    <AuthLayout quote="Un espacio de navegación propio para cada alumno, y ayuda solo cuando él la pide.">
      <h1>Crear cuenta</h1>
      <p className="lead">Si tu profesor te envió un enlace de invitación, ábrelo directamente para quedar vinculado.</p>
      <RegisterForm
        onDone={(u) => {
          setUser(u);
          nav(homeFor(u), { replace: true });
        }}
      />
      <p className="muted" style={{ fontSize: 14, textAlign: 'center', marginTop: 16 }}>
        ¿Ya tienes cuenta? <Link to="/entrar">Entrar</Link>
      </p>
    </AuthLayout>
  );
}

import { useEffect, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { initials } from '../lib/api';
import { Icon, Logo } from './Icon';

export function Brand({ to = '/' }: { to?: string }) {
  return (
    <Link to={to} className="brand" aria-label="Aula Remota, inicio">
      <Logo size={32} />
      <span>
        Aula Remota
        <small>Remote Classroom</small>
      </span>
    </Link>
  );
}

export function AppShell({ children, right }: { children: ReactNode; right?: ReactNode }) {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  if (!user) return null;
  const home = user.role === 'teacher' ? '/profesor' : '/alumno';
  return (
    <>
      <header className="topbar">
        <Brand to={home} />
        <nav aria-label="Principal">
          {user.role === 'teacher' ? (
            <NavLink to="/profesor" end>
              Alumnos
            </NavLink>
          ) : (
            <NavLink to="/alumno" end>
              Mi navegador
            </NavLink>
          )}
          <NavLink to="/cuenta">Cuenta y privacidad</NavLink>
        </nav>
        <div className="spacer" />
        {right}
        <span className="user-pill" title={user.email}>
          <span className={`avatar${user.role === 'teacher' ? ' teacher' : ''}`}>{initials(user.name)}</span>
          <span className="hide-sm">{user.name}</span>
          <button
            id="logout"
            className="icon-btn"
            aria-label="Cerrar sesión"
            title="Cerrar sesión"
            onClick={async () => {
              await logout();
              nav('/');
            }}
          >
            <Icon name="logout" size={16} />
          </button>
        </span>
      </header>
      {children}
    </>
  );
}

export function Modal({ children, onClose, labelledBy }: { children: ReactNode; onClose?: () => void; labelledBy?: string }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby={labelledBy}>
        {children}
      </div>
    </div>
  );
}

export function usePageTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · Aula Remota`;
  }, [title]);
}

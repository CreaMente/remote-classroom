import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { Role } from '@rc/shared';
import { homeFor, useAuth } from './lib/auth';
import { Landing } from './pages/Landing';
import { Login, Register } from './pages/Auth';
import { Invite } from './pages/Invite';
import { StudentHome } from './pages/StudentHome';
import { TeacherHome } from './pages/TeacherHome';
import { TeacherSession } from './pages/TeacherSession';
import { Account } from './pages/Account';

function Guard({ role, children }: { role?: Role; children: ReactNode }) {
  const { user, loading, mfaRequired } = useAuth();
  const loc = useLocation();
  if (loading) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
        <span className="spinner" />
      </div>
    );
  }
  if (!user || mfaRequired) return <Navigate to={`/entrar?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (role && user.role !== role) return <Navigate to={homeFor(user)} replace />;
  return <>{children}</>;
}

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/entrar" element={<Login />} />
      <Route path="/registro" element={<Register />} />
      <Route path="/invite/:token" element={<Invite />} />
      <Route
        path="/alumno"
        element={
          <Guard role="student">
            <StudentHome />
          </Guard>
        }
      />
      <Route
        path="/profesor"
        element={
          <Guard role="teacher">
            <TeacherHome />
          </Guard>
        }
      />
      <Route
        path="/profesor/sesion/:sessionId"
        element={
          <Guard role="teacher">
            <TeacherSession />
          </Guard>
        }
      />
      <Route
        path="/cuenta"
        element={
          <Guard>
            <Account />
          </Guard>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { PublicUser } from '@rc/shared';
import { api } from './api';

interface AuthState {
  user: PublicUser | null;
  loading: boolean;
  mfaRequired: boolean;
  refresh: () => Promise<void>;
  setUser: (u: PublicUser | null) => void;
  setMfaRequired: (v: boolean) => void;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [mfaRequired, setMfaRequired] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const r = await api<{ user?: PublicUser; mfaRequired?: boolean }>('/api/auth/me');
      setUser(r.user ?? null);
      setMfaRequired(!!r.mfaRequired);
    } catch {
      setUser(null);
      setMfaRequired(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    setUser(null);
    setMfaRequired(false);
  }, []);

  return <Ctx.Provider value={{ user, loading, mfaRequired, refresh, setUser, setMfaRequired, logout }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth fuera de AuthProvider');
  return v;
}

export function homeFor(user: PublicUser | null) {
  if (!user) return '/';
  return user.role === 'teacher' ? '/profesor' : '/alumno';
}

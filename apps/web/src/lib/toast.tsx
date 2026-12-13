import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../components/Icon';

export type ToastLevel = 'info' | 'warn' | 'error';
interface Toast {
  id: number;
  level: ToastLevel;
  message: string;
  action?: { label: string; run: () => void };
}

interface ToastApi {
  toast: (message: string, level?: ToastLevel, action?: Toast['action'], ms?: number) => void;
}

const Ctx = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const next = useRef(1);
  const recent = useRef(new Map<string, number>());

  const toast = useCallback<ToastApi['toast']>((message, level = 'info', action, ms = 5000) => {
    // Evita repetir el mismo aviso en ráfaga.
    const now = Date.now();
    if ((recent.current.get(message) ?? 0) > now - 2500) return;
    recent.current.set(message, now);
    const id = next.current++;
    setItems((xs) => [...xs.slice(-3), { id, level, message, action }]);
    setTimeout(() => setItems((xs) => xs.filter((t) => t.id !== id)), ms);
  }, []);

  return (
    <Ctx.Provider value={{ toast }}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.level}`}>
            <Icon name={t.level === 'info' ? 'info' : 'alert'} size={18} />
            <div className="grow">{t.message}</div>
            {t.action && (
              <button
                onClick={() => {
                  t.action!.run();
                  setItems((xs) => xs.filter((x) => x.id !== t.id));
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useToast() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useToast fuera de ToastProvider');
  return v.toast;
}

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { AccessLevel, BrowserStatus } from '@rc/shared';
import { AppShell, usePageTitle } from '../components/Shell';
import { Icon } from '../components/Icon';
import { api, errorMessage, formatDate, initials, timeAgo } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';

interface Student {
  id: string;
  name: string;
  email: string;
  linkedAt: string;
  sessionId: string | null;
  lastActiveAt: string | null;
  live: { studentOnline: boolean; browserStatus: BrowserStatus; access: AccessLevel } | null;
}

interface Invite {
  id: string;
  label: string | null;
  email: string | null;
  maxUses: number;
  uses: number;
  expiresAt: string;
  createdAt: string;
  status: 'active' | 'revoked' | 'expired' | 'used';
}

const INVITE_STATUS: Record<Invite['status'], { text: string; cls: string }> = {
  active: { text: 'Activa', cls: 'chip-green' },
  used: { text: 'Usada', cls: '' },
  expired: { text: 'Caducada', cls: '' },
  revoked: { text: 'Revocada', cls: 'chip-red' },
};

function accessChip(a: AccessLevel | undefined) {
  switch (a) {
    case 'control':
      return <span className="chip chip-amber">Controlando</span>;
    case 'observe':
      return <span className="chip chip-blue">Observando</span>;
    case 'pending':
      return <span className="chip chip-amber">Solicitud enviada</span>;
    case 'paused':
      return <span className="chip">En pausa</span>;
    default:
      return null;
  }
}

export function TeacherHome() {
  usePageTitle('Alumnos');
  const { user } = useAuth();
  const toast = useToast();
  const [students, setStudents] = useState<Student[] | null>(null);
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [created, setCreated] = useState<{ url: string; expiresAt: string } | null>(null);
  const [label, setLabel] = useState('');
  const [email, setEmail] = useState('');
  const [maxUses, setMaxUses] = useState(1);
  const [hours, setHours] = useState(72);
  const [busy, setBusy] = useState(false);

  const loadStudents = useCallback(() => api<{ students: Student[] }>('/api/teacher/students').then((r) => setStudents(r.students)), []);
  const loadInvites = useCallback(() => api<{ invites: Invite[] }>('/api/invites').then((r) => setInvites(r.invites)), []);

  useEffect(() => {
    void loadStudents().catch(() => {});
    void loadInvites().catch(() => {});
    const t = setInterval(() => void loadStudents().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, [loadStudents, loadInvites]);

  const createInvite = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ url: string; expiresAt: string }>('/api/invites', {
        body: { label: label || undefined, email: email || undefined, maxUses, expiresInHours: hours },
      });
      setCreated(r);
      setLabel('');
      setEmail('');
      void loadInvites();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Enlace copiado.');
    } catch {
      toast('No se pudo copiar automáticamente. Selecciona el enlace y cópialo.', 'warn');
    }
  };

  const revokeInvite = async (id: string) => {
    try {
      await api(`/api/invites/${id}`, { method: 'DELETE' });
      toast('Invitación revocada.');
      void loadInvites();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const unlink = async (s: Student) => {
    if (!confirm(`¿Desvincular a ${s.name}? Perderás el acceso a su sesión.`)) return;
    try {
      await api(`/api/teacher/students/${s.id}`, { method: 'DELETE' });
      toast(`${s.name} fue desvinculado.`);
      void loadStudents();
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const online = students?.filter((s) => s.live?.studentOnline).length ?? 0;

  return (
    <AppShell>
      <main className="page">
        <div className="page-head">
          <div>
            <p className="eyebrow">Panel del profesor</p>
            <h1 style={{ marginTop: 6 }}>Hola, {user?.name.split(' ')[0]}</h1>
            <p>
              Solo ves a los alumnos que aceptaron tu invitación. Para ayudar, abre su sesión y solicita acceso: el alumno debe aprobarlo antes de que puedas ver
              o controlar nada.
            </p>
          </div>
          <span className="chip chip-green">
            <span className="dot" /> {online} {online === 1 ? 'alumno conectado' : 'alumnos conectados'}
          </span>
        </div>

        <div className="grid-2">
          <section className="card" aria-labelledby="students-h">
            <div className="card-head">
              <div>
                <h2 id="students-h">Alumnos</h2>
                <p>Se actualiza automáticamente.</p>
              </div>
            </div>
            <ul className="list">
              {students?.map((s) => (
                <li key={s.id} className="list-row">
                  <span className="avatar">{initials(s.name)}</span>
                  <div className="grow">
                    <div className="title">{s.name}</div>
                    <div className="sub">
                      {s.email} · {s.live?.studentOnline ? 'conectado ahora' : `activo ${timeAgo(s.lastActiveAt)}`}
                    </div>
                  </div>
                  <div className="row-actions">
                    {s.live?.studentOnline ? (
                      <span className="chip chip-green chip-live">
                        <span className="dot" /> En línea
                      </span>
                    ) : (
                      <span className="chip">
                        <span className="dot" /> Desconectado
                      </span>
                    )}
                    {accessChip(s.live?.access)}
                    {s.sessionId && (
                      <Link id={`open-${s.id}`} className="btn btn-primary btn-sm" to={`/profesor/sesion/${s.sessionId}`}>
                        <Icon name="monitor" size={15} /> Abrir sesión
                      </Link>
                    )}
                    <button className="icon-btn" aria-label={`Desvincular a ${s.name}`} title="Desvincular" onClick={() => unlink(s)}>
                      <Icon name="trash" size={16} />
                    </button>
                  </div>
                </li>
              ))}
              {students && !students.length && (
                <li className="empty">
                  <Icon name="users" size={40} />
                  <strong style={{ color: 'var(--ink)' }}>Todavía no tienes alumnos</strong>
                  <span>Crea una invitación y envía el enlace a tu alumno.</span>
                </li>
              )}
              {!students && (
                <li className="empty">
                  <span className="spinner" />
                </li>
              )}
            </ul>
          </section>

          <div className="stack">
            <section className="card" aria-labelledby="inv-h">
              <div className="card-head">
                <div>
                  <h2 id="inv-h">Nueva invitación</h2>
                  <p>El enlace solo se muestra una vez.</p>
                </div>
              </div>
              <div className="card-pad">
                {created ? (
                  <div className="stack" style={{ gap: 14 }}>
                    <div className="link-box">
                      <code id="invite-url">{created.url}</code>
                      <button id="invite-copy" className="btn btn-primary btn-sm" onClick={() => copy(created.url)}>
                        <Icon name="copy" size={14} /> Copiar
                      </button>
                    </div>
                    <p className="muted" style={{ fontSize: 13 }}>
                      Caduca el {formatDate(created.expiresAt)}. Envíaselo a tu alumno por un canal de confianza.
                    </p>
                    <button className="btn btn-sm" onClick={() => setCreated(null)}>
                      Crear otra
                    </button>
                  </div>
                ) : (
                  <form className="form" onSubmit={createInvite}>
                    <label className="field">
                      <span>Etiqueta (opcional)</span>
                      <input id="inv-label" className="input" placeholder="Ej. Grupo martes" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} />
                    </label>
                    <label className="field">
                      <span>Solo para este correo (opcional)</span>
                      <input id="inv-email" className="input" type="email" placeholder="alumno@correo.com" value={email} onChange={(e) => setEmail(e.target.value)} />
                    </label>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                      <label className="field">
                        <span>Usos</span>
                        <select id="inv-uses" className="input" value={maxUses} onChange={(e) => setMaxUses(Number(e.target.value))}>
                          {[1, 5, 10, 30, 100].map((n) => (
                            <option key={n} value={n}>
                              {n === 1 ? '1 alumno' : `${n} alumnos`}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="field">
                        <span>Caduca en</span>
                        <select id="inv-hours" className="input" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                          <option value={1}>1 hora</option>
                          <option value={24}>1 día</option>
                          <option value={72}>3 días</option>
                          <option value={168}>7 días</option>
                          <option value={720}>30 días</option>
                        </select>
                      </label>
                    </div>
                    <button id="inv-create" className="btn btn-dark btn-block" disabled={busy}>
                      {busy ? <span className="spinner" /> : (
                        <>
                          <Icon name="link" size={16} /> Crear enlace de invitación
                        </>
                      )}
                    </button>
                  </form>
                )}
              </div>
            </section>

            <section className="card" aria-labelledby="invl-h">
              <div className="card-head">
                <h3 id="invl-h">Invitaciones</h3>
              </div>
              <ul className="list">
                {invites?.map((i) => (
                  <li key={i.id} className="list-row" style={{ padding: '12px 22px' }}>
                    <div className="grow">
                      <div className="title" style={{ fontSize: 14 }}>
                        {i.label || i.email || 'Invitación'}
                      </div>
                      <div className="sub">
                        {i.uses}/{i.maxUses} usos · caduca {timeAgo(i.expiresAt)}
                      </div>
                    </div>
                    <span className={`chip ${INVITE_STATUS[i.status].cls}`}>{INVITE_STATUS[i.status].text}</span>
                    {i.status === 'active' && (
                      <button className="btn btn-ghost btn-sm" onClick={() => revokeInvite(i.id)}>
                        Revocar
                      </button>
                    )}
                  </li>
                ))}
                {invites && !invites.length && <li className="empty">Aún no has creado invitaciones.</li>}
              </ul>
            </section>
          </div>
        </div>
      </main>
    </AppShell>
  );
}

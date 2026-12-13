-- Aula Remota · esquema inicial
-- Nota de privacidad: ninguna tabla almacena contraseñas de sitios externos,
-- cookies del navegador remoto, pulsaciones de teclas ni capturas de pantalla.

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL,
  name           text NOT NULL,
  role           text NOT NULL CHECK (role IN ('student', 'teacher')),
  password_hash  text NOT NULL,
  mfa_secret     text,
  mfa_enabled    boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email));

-- Sesiones de inicio de sesión en Aula Remota (cookie opaca; solo se guarda su hash).
CREATE TABLE auth_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   bytea NOT NULL UNIQUE,
  mfa_pending  boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  user_agent   text,
  ip           text
);
CREATE INDEX auth_sessions_user ON auth_sessions (user_id);

-- Invitaciones de profesor → alumno (token aleatorio; solo se guarda su hash).
CREATE TABLE invitations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  bytea NOT NULL UNIQUE,
  label       text,
  email       text,
  max_uses    integer NOT NULL DEFAULT 1 CHECK (max_uses BETWEEN 1 AND 500),
  uses        integer NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invitations_teacher ON invitations (teacher_id, created_at DESC);

-- Vínculo profesor ⇄ alumno. Un profesor solo ve a sus alumnos vinculados.
CREATE TABLE enrollments (
  teacher_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invitation_id  uuid REFERENCES invitations(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (teacher_id, student_id)
);
CREATE INDEX enrollments_student ON enrollments (student_id);

-- Un perfil de navegador persistente y aislado por alumno.
CREATE TABLE browser_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id         uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  profile_key        text NOT NULL UNIQUE,
  clipboard_student  boolean NOT NULL DEFAULT true,
  clipboard_teacher  boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_active_at     timestamptz
);

-- Auditoría: conexiones y permisos. Nunca contenido de páginas.
CREATE TABLE audit_events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  subject_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  session_id  uuid REFERENCES browser_sessions(id) ON DELETE SET NULL,
  type        text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          text
);
CREATE INDEX audit_actor ON audit_events (actor_id, at DESC);
CREATE INDEX audit_subject ON audit_events (subject_id, at DESC);
CREATE INDEX audit_session ON audit_events (session_id, at DESC);

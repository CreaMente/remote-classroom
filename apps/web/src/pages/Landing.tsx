import { Link, Navigate } from 'react-router-dom';
import { Brand, usePageTitle } from '../components/Shell';
import { Icon } from '../components/Icon';
import { homeFor, useAuth } from '../lib/auth';

export function Landing() {
  usePageTitle('Clases con navegador remoto compartido');
  const { user, loading } = useAuth();
  if (!loading && user) return <Navigate to={homeFor(user)} replace />;

  return (
    <div>
      <header className="landing-nav">
        <Brand />
        <div className="spacer" />
        <Link to="/entrar" className="btn btn-ghost" id="nav-login">
          Entrar
        </Link>
        <Link to="/registro?rol=teacher" className="btn btn-dark" id="nav-register">
          Crear cuenta
        </Link>
      </header>

      <main>
        <section className="hero">
          <div>
            <p className="eyebrow">Asistencia remota para clases</p>
            <h1 style={{ marginTop: 14 }}>
              Un navegador en la nube que el alumno <em>comparte</em> solo cuando quiere.
            </h1>
            <p className="lead">
              El alumno abre un enlace y trabaja en un Chromium privado con sus propias cuentas. Cuando necesita ayuda, autoriza a su profesor
              para observar o tomar el control de esa misma sesión, y puede retirarlo con un clic.
            </p>
            <div className="ctas">
              <Link to="/registro?rol=teacher" className="btn btn-primary btn-lg" id="hero-teacher">
                Soy profesor <Icon name="arrowRight" size={17} />
              </Link>
              <Link to="/entrar" className="btn btn-lg" id="hero-login">
                Ya tengo cuenta
              </Link>
            </div>
            <p className="fine">Sin extensiones ni instalaciones. Funciona en Chrome, Edge, Firefox, Safari y Opera.</p>
          </div>

          <div className="mock" aria-hidden="true">
            <div className="mock-tabs">
              <span className="mock-tab on">Clase de hoy · Docs</span>
              <span className="mock-tab">Flow</span>
              <span className="mock-tab">+</span>
            </div>
            <div className="mock-bar">
              <Icon name="back" size={15} color="#9fb0bd" />
              <Icon name="forward" size={15} color="#9fb0bd" />
              <Icon name="reload" size={15} color="#9fb0bd" />
              <span className="mock-url">https://docs.google.com/…</span>
            </div>
            <div className="mock-screen">
              <div className="mock-line" style={{ width: '42%', height: 16, background: 'hsl(205 30% 20%)' }} />
              <div className="mock-line" style={{ width: '88%' }} />
              <div className="mock-line" style={{ width: '76%' }} />
              <div className="mock-line" style={{ width: '82%' }} />
              <div className="mock-line" style={{ width: '54%' }} />
              <div className="mock-line" style={{ width: '70%', marginTop: 10 }} />
              <div className="mock-line" style={{ width: '64%' }} />
              <div className="mock-cursor" style={{ left: '38%', top: '34%' }}>
                <svg width="18" height="18" viewBox="0 0 24 24">
                  <path d="M4 3l7 18 2.5-7.5L21 11z" fill="#d48a0b" stroke="#fff" strokeWidth="1.5" />
                </svg>
                <span style={{ background: '#d48a0b' }}>Profesora Ana</span>
              </div>
              <div className="mock-banner">
                <span className="chip chip-amber chip-live">
                  <span className="dot" /> Controlando
                </span>
                <span className="grow">Ana puede usar tu navegador</span>
                <span className="btn btn-danger btn-sm">Quitar control</span>
              </div>
            </div>
          </div>
        </section>

        <section className="section" aria-labelledby="como">
          <h2 id="como">Cómo funciona</h2>
          <p>Cuatro pasos y el alumno siempre tiene la última palabra.</p>
          <div className="steps">
            <div className="step">
              <h3>El profesor invita</h3>
              <p>Crea un enlace de invitación con caducidad y número de usos. Puede revocarlo en cualquier momento.</p>
            </div>
            <div className="step">
              <h3>El alumno entra</h3>
              <p>Abre el enlace, crea su cuenta y recibe su propio navegador Chromium aislado en la nube.</p>
            </div>
            <div className="step">
              <h3>Inicia sus cuentas</h3>
              <p>El alumno entra personalmente en Google, Flow u otros sitios. Su sesión se conserva para la próxima vez.</p>
            </div>
            <div className="step">
              <h3>Ayuda con permiso</h3>
              <p>El profesor solicita acceso. El alumno aprueba observar o controlar, y puede pausar o desconectar al instante.</p>
            </div>
          </div>
        </section>

        <section className="section" aria-labelledby="privacidad" style={{ paddingTop: 8 }}>
          <h2 id="privacidad">Privacidad por diseño</h2>
          <p>Lo que Aula Remota hace, y sobre todo lo que nunca hace.</p>
          <div className="promise-grid">
            <div>
              <h3>
                <Icon name="key" /> Sin contraseñas ajenas
              </h3>
              <p>Nunca pedimos ni guardamos contraseñas de Google u otros servicios. El gestor de contraseñas del navegador remoto está desactivado.</p>
            </div>
            <div>
              <h3>
                <Icon name="shield" /> Permiso explícito
              </h3>
              <p>El servidor verifica el permiso en cada clic y cada tecla. Sin aprobación del alumno, el profesor no ve nada.</p>
            </div>
            <div>
              <h3>
                <Icon name="unplug" /> Revocación inmediata
              </h3>
              <p>«Desconectar profesor» corta la imagen y el control en el mismo instante. Si el alumno se va, el acceso termina.</p>
            </div>
            <div>
              <h3>
                <Icon name="monitor" /> Aislamiento total
              </h3>
              <p>Cada alumno tiene su propio perfil, procesos y almacenamiento. Nunca se comparten cookies entre alumnos.</p>
            </div>
            <div>
              <h3>
                <Icon name="activity" /> Registro sin contenido
              </h3>
              <p>Solo registramos conexiones y cambios de permisos. Nada de teclas, formularios, portapapeles ni capturas.</p>
            </div>
            <div>
              <h3>
                <Icon name="globe" /> Honestidad con los sitios
              </h3>
              <p>No eludimos CAPTCHA ni controles antiabuso. Si un sitio bloquea el navegador remoto, te lo decimos con claridad.</p>
            </div>
          </div>
        </section>
      </main>

      <footer className="footer">
        <span>© {new Date().getFullYear()} Aula Remota</span>
        <span>El profesor puede ver lo que aparece en la sesión compartida. Comparte solo cuando lo necesites.</span>
      </footer>
    </div>
  );
}

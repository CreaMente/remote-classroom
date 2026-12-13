# Aula Remota

Plataforma web para clases remotas: cada alumno tiene un **navegador Chromium privado y persistente en la nube**. El alumno inicia sesión en sus propias cuentas dentro de ese navegador y, cuando lo decide, **autoriza a su profesor** a observar o controlar esa misma sesión. Puede pausar o retirar el permiso en cualquier momento y el corte es inmediato.

> Interfaz en español · React + Vite · Node.js (Fastify) · PostgreSQL · Redis · Chromium (CDP) en contenedores Docker

---

## Qué hace

| Para el alumno | Para el profesor |
| --- | --- |
| Entra con un enlace de invitación y crea su cuenta de Aula Remota | Crea enlaces de invitación (caducidad, número de usos, correo opcional, revocables) |
| Usa un Chromium remoto con pestañas, historial y sesiones que **persisten** entre visitas | Ve la lista de sus alumnos y quién está conectado |
| Recibe cada solicitud del profesor y decide: **solo observar** u **observar y controlar** | Solicita acceso (observar o controlar) y espera la aprobación del alumno |
| Botón fijo **«Quitar control»** / **«Desconectar profesor»** y pausa | Con permiso ve la pantalla en tiempo real y, si se le autoriza, usa ratón y teclado |
| Configura el portapapeles (alumno / profesor) | Puede pasar de «controlar» a «solo observar» por su cuenta |
| Historial de accesos (auditoría sin contenido), exportar y borrar sus datos, borrar el navegador | Verificación en dos pasos (TOTP) |

### Garantías de diseño

- **Autorización en el servidor, en cada mensaje.** La pasarela WebSocket comprueba el permiso vigente antes de reenviar cada imagen al profesor y cada evento de ratón/teclado al navegador. Ocultar botones en la interfaz no se considera seguridad. Hay tests que lo verifican ([`gateway.test.ts`](apps/api/test/gateway.test.ts)).
- **Revocación inmediata**: al pausar/retirar, la siguiente imagen ya no se envía y la siguiente entrada se descarta. Si el alumno cierra la sesión, todo acceso termina en `OFFLINE_REVOKE_SECONDS` (60 s por defecto).
- **Sin contraseñas externas, sin copiar cookies.** Aula Remota no ve ni guarda las credenciales de Google u otros sitios: el alumno inicia sesión dentro de su propio Chromium, cuyo perfil vive en un volumen aislado. El gestor de contraseñas y el autocompletado de Chromium están desactivados.
- **Sin evasión de detección.** Chromium se lanza tal cual (sin Playwright/Puppeteer ni parches «stealth»), no se resuelven CAPTCHAs y, si un sitio bloquea el acceso, se muestra un mensaje claro.
- **Aislamiento por alumno**: un contenedor por alumno (driver `docker`) con límites de CPU/RAM/PIDs, sin capacidades, `no-new-privileges`, sistema de archivos de solo lectura y red dedicada. Un proxy de salida bloquea direcciones privadas/internas (protección SSRF).
- **Descargas y subida de archivos desactivadas**, sin extensiones, sin páginas `chrome://`, `file://`, `devtools://`.
- **Auditoría sin contenido**: se registran eventos (solicitud, concesión, pausa, revocación, inicio de sesión…), nunca teclas, textos ni capturas.

## Arquitectura

```mermaid
flowchart LR
  subgraph Cliente
    A[Alumno - navegador web]
    P[Profesor - navegador web]
  end
  subgraph Servidor
    C[Caddy HTTPS]
    API[API + pasarela WS<br/>autorización por mensaje]
    PG[(PostgreSQL)]
    R[(Redis)]
    subgraph "Red rc-browsers"
      B1[Agente alumno 1<br/>Chromium + Xvfb]
      B2[Agente alumno 2<br/>Chromium + Xvfb]
    end
  end
  A -- WSS imagen/entrada --> C
  P -- WSS --> C
  C --> API
  API --> PG
  API --> R
  API -- WS interno con token --> B1
  API -- WS interno con token --> B2
  B1 -- proxy de salida, sin red interna --> I((Internet))
  B2 --> I
```

Más detalle en [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) y [docs/SECURITY.md](docs/SECURITY.md).

## Estructura

```
apps/agent     Agente de navegador (Chromium vía CDP por pipe, screencast JPEG, entrada, proxy anti-SSRF)
apps/api       API REST + pasarela WebSocket + coordinador de sesiones + drivers (process | docker)
apps/api/migrations   Migraciones SQL
apps/api/test  Tests de integración (API, permisos en tiempo real, E2E con Chromium real)
apps/web       Interfaz React (landing, registro, invitación, alumno, profesor, cuenta)
packages/shared  Tipos del protocolo compartido
infra/         Dockerfiles, política de Chromium, Caddyfile
scripts/       dev, smoke test del agente y benchmark de la Fase 0
docs/          Arquitectura, seguridad, despliegue y resultados de la Fase 0
```

## Puesta en marcha (desarrollo)

Requisitos: Node.js ≥ 20.10, Docker, Chromium o Google Chrome y, recomendado, Xvfb (`sudo apt-get install xvfb fonts-noto-color-emoji`).

```bash
npm install
npm run db:up            # PostgreSQL + Redis en Docker
npm run build            # agente, API y web
npm start                # http://localhost:8080 (API + web, driver "process")
```

Para desarrollar con recarga en caliente: `npm run dev` (web en http://localhost:5173).

Flujo de prueba:
1. Regístrate como **profesor** en `/registro`.
2. En el panel, crea una invitación y copia el enlace.
3. En otra ventana (o en modo incógnito) abre el enlace y crea la cuenta del **alumno**: se abre su navegador remoto.
4. Desde el profesor, pulsa **Solicitar acceso** sobre el alumno; el alumno aprueba «solo observar» u «observar y controlar».

## Tests

```bash
npm test                     # API, invitaciones, MFA, permisos en tiempo real (agente simulado)
E2E_BROWSER=1 npm test       # + prueba de extremo a extremo con Chromium real
npm run typecheck
node scripts/agent-smoke.mjs https://example.com
npm run phase0               # mediciones de la Fase 0 → docs/phase0-results.json
node scripts/frame-rate-check.mjs   # fps y ancho de banda según MAX_FPS / JPEG_QUALITY
# Alumno simulado que aprueba solicitudes (para probar el panel del profesor a solas):
BASE=http://localhost:8080 EMAIL=alumno@ejemplo.com PASSWORD=... node scripts/demo-student.mjs
# Profesor simulado que pide control cada REQUEST_EVERY s (para probar la vista del alumno a solas):
BASE=http://localhost:8080 EMAIL=profe@ejemplo.com PASSWORD=... STUDENT=alumno@ejemplo.com ACT=1 node scripts/demo-teacher.mjs
```

Los tests usan la base de datos `classroom_test` (se crea sola) en el PostgreSQL de `docker compose`.

## Producción

### Opción 1 · Gratis en tu PC con Windows (Docker Desktop + Cloudflare Tunnel)

No necesitas VPS, dominio ni abrir puertos en el router. Solo abre **Docker Desktop** y ejecuta en PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-windows.ps1
```

Genera automáticamente `.env.local`, construye las imágenes, crea una URL HTTPS pública (`https://….trycloudflare.com`) y muestra tu código de registro de profesor. Al terminar la clase, libera toda la RAM y CPU conservando cuentas y perfiles con:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\stop-windows.ps1
```

### Opción 2 · Servidor 24/7 (VPS Ubuntu 24.04)

Despliegue automático en 1 comando (genera dominio HTTPS gratuito `sslip.io` si no indicas `DOMAIN`, ver [docs/DEPLOY.md](docs/DEPLOY.md)):

```bash
sudo bash scripts/deploy-vps.sh
# O con dominio propio:
sudo DOMAIN=clase.tudominio.com ACME_EMAIL=tu@correo.com bash scripts/deploy-vps.sh
```

Despliegue manual:

```bash
cp .env.example .env         # rellena DOMAIN, POSTGRES_PASSWORD, TEACHER_SIGNUP_CODE…
docker build -f infra/agent.Dockerfile -t rc-browser-agent:latest .
docker compose -f docker-compose.prod.yml --env-file .env up -d --build
```

## Fase 0: resultados medidos

Ver [docs/PHASE0.md](docs/PHASE0.md): arranque, latencia entrada→imagen, CPU/RAM por sesión, ancho de banda, estimación de coste por alumno y la comprobación **honesta** de compatibilidad con Google (qué se probó y qué no).

## Limitaciones conocidas

- Una sola instancia de API: los permisos vivos están en memoria (por diseño: si la API se reinicia, todos los accesos de profesor terminan y hay que volver a solicitarlos). Para escalar horizontalmente habría que fijar cada sesión a un nodo.
- Sin audio (las clases suelen ir acompañadas de una videollamada aparte).
- El inicio de sesión de Google desde IPs de centros de datos puede requerir verificaciones adicionales o ser rechazado por Google. Aula Remota no intenta evitarlo; debe probarse con cuentas reales en el proveedor elegido (ver Fase 0).

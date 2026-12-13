# Arquitectura

## Componentes

| Componente | Código | Responsabilidad |
| --- | --- | --- |
| Web | [`apps/web`](../apps/web) | SPA React. Dibuja los frames JPEG en un `<canvas>`, captura ratón/teclado/rueda y los envía normalizados (0..1). No contiene lógica de permisos. |
| API | [`apps/api`](../apps/api) | REST (cuentas, invitaciones, vínculos, auditoría, MFA, exportación/borrado) y pasarela WebSocket `/ws`. Es la **única** capa de autorización. |
| Pasarela | [`gateway.ts`](../apps/api/src/gateway.ts) | Mantiene una `LiveSession` por alumno con sus clientes conectados y el estado de permisos (`pending → active ⇄ paused → (revocado)`). Valida cada mensaje con zod, comprueba permiso, aplica límite de 400 msg/s y reenvía. |
| Drivers | [`drivers.ts`](../apps/api/src/drivers.ts) | `process` (un proceso por alumno, desarrollo) o `docker` (un contenedor por alumno, producción). |
| Agente | [`apps/agent`](../apps/agent) | Lanza Chromium con `--remote-debugging-pipe` (no hay puerto de depuración expuesto), controla pestañas por CDP, emite screencast JPEG solo de la pestaña activa con control de flujo, despacha la entrada y bloquea descargas/subidas. Expone un único WebSocket interno autenticado con token aleatorio por arranque. |
| Proxy de salida | [`egress-proxy.ts`](../apps/agent/src/egress-proxy.ts) | Chromium navega a través de él. Resuelve DNS y rechaza IP privadas/reservadas (IPv4 e IPv6) después de resolver, evitando DNS rebinding. Bloquea puertos SMTP. |

## Flujo de una sesión

```mermaid
sequenceDiagram
  participant A as Alumno (web)
  participant G as API / pasarela
  participant D as Driver
  participant B as Agente + Chromium
  participant P as Profesor (web)
  A->>G: WS join(sessionId)
  G->>G: ¿es el dueño? (cookie de sesión)
  G->>D: start(profileKey)
  D->>B: contenedor/proceso + token
  G->>B: WS /control (Bearer token)
  G->>B: screencast on
  B-->>G: frames JPEG
  G-->>A: frames
  P->>G: WS join(sessionId)
  G->>G: ¿profesor vinculado? (enrollments)
  G-->>P: snapshot (access = none, sin pestañas)
  P->>G: requestAccess(control)
  G-->>A: accessRequest
  A->>G: grant(active, allowControl)
  G-->>P: snapshot (observe/control) + último frame
  B-->>G: frames
  G-->>A: frames
  G-->>P: frames (solo si canView)
  P->>G: input (ratón/teclado)
  G->>G: ¿canControl?
  G->>B: input
  A->>G: revoke(teacherId)
  G-->>P: revoked
  Note over G,P: desde este momento no se envían frames ni se acepta entrada
```

## Modelo de permisos

```mermaid
stateDiagram-v2
  [*] --> Sin_acceso
  Sin_acceso --> Pendiente: profesor solicita
  Pendiente --> Sin_acceso: alumno rechaza / profesor sale
  Pendiente --> Activo: alumno aprueba (observar u observar+controlar)
  Activo --> Pausado: alumno pausa
  Pausado --> Activo: alumno reanuda
  Activo --> Sin_acceso: alumno retira / desvincula / sale >60 s / profesor se va >30 s
  Pausado --> Sin_acceso: alumno retira
```

- `canView` = dueño, o profesor con permiso **activo** (observar o controlar).
- `canControl` = dueño, o profesor activo con `allowControl` y modo `control`.
- El profesor puede bajar por su cuenta de `control` a `observe`; para subir necesita `allowControl`.
- Los permisos viven en memoria y son efímeros: un reinicio de la API los anula (falla de forma segura).
- La base de datos guarda solo el **vínculo** profesor–alumno (creado al aceptar una invitación). Sin vínculo no se puede ni solicitar acceso.

## Datos persistentes

| Tabla | Contenido |
| --- | --- |
| `users` | correo, nombre, rol, hash scrypt de la contraseña de Aula Remota, secreto TOTP (opcional) |
| `auth_sessions` | hash SHA-256 del token de sesión (cookie `HttpOnly`, `SameSite=Lax`, `Secure` en HTTPS) |
| `invitations` | hash del token, caducidad, usos máximos/usados, correo opcional, revocación |
| `enrollments` | vínculo profesor–alumno |
| `browser_sessions` | `profile_key` (nombre del volumen/carpeta del perfil), ajustes de portapapeles |
| `audit_events` | tipo de evento, actor, sujeto, fecha, IP; **nunca** contenido |

El perfil de Chromium (cookies, sesiones iniciadas, pestañas) vive **solo** en el volumen del alumno (`rc-profile-<key>`), nunca en la base de datos.

## Transporte de imagen

Se eligió **CDP screencast (JPEG) sobre WebSocket**, retransmitido por la API:

- La API está en medio de todo frame, lo que hace trivial y verificable la revocación inmediata.
- Un solo puerto HTTPS (WSS), atraviesa proxies corporativos y redes escolares.
- Solo se envían frames cuando cambia la pantalla; con control de flujo (ack) y descarte para clientes lentos.
- Formato binario: `[u16 ancho][u16 alto][JPEG]`.

Alternativas evaluadas: noVNC (más ancho de banda, otro puerto/protocolo, más difícil de cortar por cliente), WebRTC (mejor latencia en redes malas, pero requiere TURN y complica la autorización por frame). WebRTC puede añadirse más adelante para el vídeo manteniendo la pasarela como plano de control.

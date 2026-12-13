# Seguridad y privacidad

## Principios

1. **El alumno decide.** Nada de lo que hace el profesor llega al navegador sin una autorización explícita y vigente del alumno.
2. **El servidor autoriza.** Todas las comprobaciones se hacen en la API, mensaje a mensaje. La interfaz solo refleja el estado.
3. **Fallar cerrado.** Si algo se desconecta, se reinicia o falla, el acceso del profesor termina.
4. **No tocar credenciales de terceros.** Aula Remota no pide, ve, guarda ni copia contraseñas o cookies de Google u otros sitios.
5. **No evadir controles de terceros.** Sin automatización «stealth», sin resolver CAPTCHAs, sin rotar IPs para esquivar bloqueos.

## Controles implementados

### Cuentas y sesiones
- Contraseñas de Aula Remota con **scrypt** (sal aleatoria, comparación en tiempo constante); un hash ficticio evita enumerar usuarios por tiempo.
- Cookie de sesión opaca (`HttpOnly`, `SameSite=Lax`, `Secure` con HTTPS); en la base de datos solo su SHA-256.
- **TOTP** (RFC 6238) opcional para cualquier cuenta; recomendado para profesores. Con MFA pendiente no se accede a ninguna ruta ni al WebSocket.
- Cambiar la contraseña cierra el resto de sesiones.
- Límite de intentos: 10/min por IP en login/registro/MFA; 600/min global (Redis si está disponible).
- Registro de profesores configurable: abierto, con código o cerrado.

### Web
- Comprobación de `Origin` en peticiones con cambios y en el WebSocket (anti-CSRF / CSWSH).
- CSP estricta (`script-src 'self'`, `frame-ancestors 'none'`), HSTS en HTTPS, `Referrer-Policy: no-referrer`.
- Validación de todas las entradas con zod; cuerpo máximo 256 KB; mensajes WS máximo 64 KB.

### Invitaciones
- Token aleatorio de 192 bits; se guarda solo su hash y el enlace se muestra una vez.
- Caducidad, número máximo de usos, restricción opcional por correo y revocación.
- Aceptar una invitación solo crea el vínculo; **no** concede acceso a la pantalla.

### Pasarela en tiempo real
- Cada frame se envía solo a clientes con `canView`; cada entrada se reenvía solo si `canControl`.
- Revocación inmediata (pausa, retirar, desvincular, borrar cuenta, alumno desconectado > 60 s, profesor desconectado > 30 s).
- Un profesor solo puede unirse a sesiones de alumnos vinculados; un alumno solo a la suya.
- El profesor no puede cambiar ajustes, detener/reiniciar el navegador ni autoconcederse permisos.
- Portapapeles por rol: el del profesor está **desactivado por defecto**; la respuesta de «copiar» solo llega a quien la pidió.
- Tests automáticos: [`apps/api/test/gateway.test.ts`](../apps/api/test/gateway.test.ts).

### Navegador remoto
- Un perfil por alumno (volumen Docker propio); el gestor de contraseñas y el autocompletado de Chromium están desactivados.
- Contenedor por alumno: usuario sin privilegios, `CapDrop: ALL`, `no-new-privileges`, raíz de solo lectura, `tmpfs` para temporales, límites de memoria/CPU/PIDs, red dedicada sin acceso a PostgreSQL/Redis.
- Proxy de salida que bloquea direcciones privadas, loopback, link-local, CGNAT, multicast, metadatos de nube (169.254.169.254) y equivalentes IPv6, tras resolver DNS.
- Descargas denegadas, selector de archivos bloqueado, sin extensiones, sin `chrome://`, `file://`, `devtools://`, `view-source:`, `javascript:`.
- Permisos de cámara, micrófono, ubicación, notificaciones, USB, Bluetooth, etc. denegados.
- Chromium se controla por **pipe** (`--remote-debugging-pipe`): no hay puerto de depuración al que conectarse. El canal agente↔API usa un token aleatorio por arranque.
- Chromium con su sandbox en el driver `process`. En Docker se usa `--no-sandbox` porque el contenedor no tiene `CAP_SYS_ADMIN`; el aislamiento lo aportan el contenedor y sus restricciones. Para un aislamiento más fuerte, ver «Endurecimiento adicional».

### Auditoría
- Eventos: cuenta creada, login (y fallos), MFA, invitaciones, vínculos, alumno conectado/desconectado, solicitud/concesión/pausa/reanudación/retirada de acceso, cambios de modo y de ajustes, navegador iniciado/detenido/reiniciado.
- **Nunca** se registran URLs visitadas, teclas, texto, portapapeles ni imágenes.
- Alumno y profesor ven sus eventos en la interfaz; exportables en JSON.

### Datos personales
- Exportación (`/api/account/export`) sin hashes ni secretos.
- Borrado de cuenta: elimina usuario, vínculos, sesiones y el **perfil del navegador** (volumen).
- «Borrar datos del navegador»: elimina cookies, cuentas iniciadas y pestañas, conservando la cuenta de Aula Remota.

## Endurecimiento adicional recomendado (producción)

- Ejecutar los contenedores de navegador con **gVisor** (`runsc`) o en VMs ligeras (Firecracker/Kata).
- Cifrado en reposo del disco/volúmenes (LUKS o el cifrado del proveedor) — ver [DEPLOY.md](DEPLOY.md).
- Docker en modo rootless o un proxy del socket de Docker que solo permita crear/borrar contenedores con la etiqueta `rc.role=browser-agent`.
- Copias de seguridad cifradas de PostgreSQL (los volúmenes de perfil, por privacidad, conviene **no** copiarlos).
- Política de retención de auditoría (p. ej. borrar eventos de más de 12 meses) — decisión pendiente del responsable.
- Revisión legal: consentimiento informado (menores, RGPD/LOPDGDD si aplica), aviso de privacidad y términos de uso de los sitios que se visiten.

## Riesgos conocidos

| Riesgo | Mitigación / estado |
| --- | --- |
| El socket de Docker da control del host a la API | Solo la API lo monta; no se expone; usar proxy de socket o rootless en producción |
| Google puede pedir verificaciones extra o bloquear inicios de sesión desde IPs de centros de datos | No se evade. Se muestra el error. Debe probarse con cuentas reales en el proveedor elegido |
| El profesor con control podría actuar dentro de las cuentas del alumno | Es la función pedida; limitada por autorización explícita, visible, pausable, revocable y auditada |
| Un alumno podría usar el navegador para abusar de sitios | Límite de navegadores activos, recursos por contenedor, bloqueo SMTP y red interna; añadir límites de ancho de banda en el host si es necesario |

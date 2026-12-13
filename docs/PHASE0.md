# Fase 0 — Resultados medidos

Mediciones reales tomadas en el entorno de desarrollo. Los datos crudos están en
[`phase0-results.json`](./phase0-results.json) y se regeneran con:

```bash
npm run build
npm run phase0                       # arranca N sesiones reales de Chromium y mide
node scripts/frame-rate-check.mjs    # fps / ancho de banda con distintos MAX_FPS y JPEG_QUALITY
```

## Máquina de prueba

| Dato | Valor |
|---|---|
| CPU | 2 vCPU Intel Xeon @ 2.30 GHz (VM compartida) |
| RAM | 7,8 GB |
| Modo de navegador | Chromium con ventana (Xvfb), driver `process` |
| Sesiones simultáneas | 3 |
| Configuración de streaming | JPEG calidad 60, máximo 15 fps, refinado a calidad 85 tras 300 ms sin cambios |

## Latencia y arranque

| Métrica | p50 | p95 | máx. |
|---|---|---|---|
| Agente listo (Chromium arrancado) | 1,3 s | 1,7 s | 1,7 s |
| Primer fotograma visible | 1,6 s | 2,2 s | 2,2 s |
| Entrada → fotograma nuevo (lado servidor) | 28 ms | 49 ms | 79 ms |
| Carga de página (example / sitios reales) | 1,9 s | 2,3 s | 2,3 s |

> [!NOTE]
> La latencia «entrada → fotograma» **no incluye la red** entre el usuario y el servidor.
> La latencia percibida será aproximadamente 28–50 ms + ida y vuelta de red (RTT). Con un
> servidor en la misma región que el alumnado (RTT 20–60 ms) se espera ~50–110 ms.

## Consumo por sesión

| Escenario | CPU por sesión | Memoria (PSS) | Ancho de banda | fps |
|---|---|---|---|---|
| Página estática sin cambios | 0,5 % | ~336 MB | 0 kbit/s | 0 |
| Página real con animaciones (es.wikipedia) | ~54 % | ~369 MB | ~11 Mbit/s | 11 |
| Scroll continuo | ~57 % | ~353 MB | ~10,8 Mbit/s | 12 |

Observaciones:

- **Sin cambios en pantalla no se envía nada**: el coste de una sesión inactiva es solo memoria.
- Con contenido animado la máquina de 2 vCPU quedó **saturada con 3 sesiones** (3 × ~55 % de 200 %).
  Por eso los fps reales (11–12) quedaron por debajo del máximo (15).
- Antes de limitar los fps, una página animada llegaba a 41 fps y 45 Mbit/s. El límite `MAX_FPS`
  es la palanca principal de coste.
- En una página de prueba con texto denso animado: ~29 Mbit/s a calidad 60 / 15 fps;
  con `MAX_FPS=8` se reduce aproximadamente a la mitad.
- Recomendación para redes limitadas (escuelas, móviles): `MAX_FPS=10`, `JPEG_QUALITY=50`.
  El refinado (`REFINE_QUALITY=85`) mantiene el texto nítido cuando la pantalla se queda quieta.

## Dimensionamiento y coste estimado

Regla práctica medida: **~0,5 vCPU y ~400 MB de RAM por sesión con actividad**, más ~1 vCPU / 1 GB
para el sistema, la API, PostgreSQL y Redis.

| Servidor | Sesiones activas simultáneas recomendadas |
|---|---|
| 2 vCPU / 4 GB | 2–3 |
| 4 vCPU / 8 GB | 5–6 |
| 8 vCPU / 16 GB | 10–12 |

Las sesiones **inactivas** (pantalla quieta o alumno sin profesor conectado) casi no consumen CPU;
el límite real es la memoria (~350 MB cada una) mientras el navegador siga abierto. Los navegadores
se detienen al cerrar la sesión y el perfil persiste en disco (volumen por alumno, típicamente
50–300 MB).

Fórmula de coste:

```
coste por plaza simultánea / mes = precio mensual del servidor / sesiones activas simultáneas
                                   + tráfico saliente (GB) × precio por GB del proveedor
```

Tráfico: una sesión con animación continua a ~11 Mbit/s equivale a ~5 GB por hora. En uso típico
(lectura, formularios, pantallas quietas la mayor parte del tiempo) el tráfico medio es mucho menor,
pero conviene elegir un proveedor con tráfico incluido generoso o bajar `MAX_FPS`.

> [!IMPORTANT]
> No se han contratado servicios de pago. Los precios cambian con frecuencia: verifique las tarifas
> actuales del proveedor y región elegidos antes de decidir. Cualquier infraestructura de pago
> requiere su aprobación.

## Compatibilidad con sitios (honesta)

Solo se comprobó que las páginas **cargan** en el navegador remoto, sin iniciar sesión:

| Sitio | Resultado | Notas |
|---|---|---|
| Google Search | Carga la portada; **al buscar, Google mostró su página de verificación** (`/sorry`, «tráfico inusual») | Observado desde la IP de centro de datos de la VM de pruebas. El alumno tendría que resolver la verificación él mismo; el sistema no la evade |
| accounts.google.com | Carga la pantalla de inicio de sesión | Título en español («Inicia sesión: Cuentas de Google») tras fijar `intl.accept_languages` |
| mail.google.com | Redirige a la página informativa de Gmail | Esperado sin sesión iniciada |
| YouTube | Carga | Vídeo con sonido no soportado (no hay audio en el streaming) |
| Google Flow (labs.google/fx/tools/flow) | Redirige a flow.google.com/about | Uso real no probado |

**No probado**: iniciar sesión con una cuenta de Google, Gmail con sesión iniciada, uso de Google Flow.
No había una cuenta de prueba disponible.

> [!WARNING]
> Google puede pedir verificaciones adicionales o bloquear el inicio de sesión desde direcciones IP de
> centros de datos o navegadores nuevos. El proyecto **no** intenta evadir CAPTCHAs ni sistemas
> anti-bot: si un sitio bloquea el acceso, el alumno lo verá en pantalla y deberá completar la
> verificación él mismo o usar otro método. Recomendación: probar con una cuenta real del centro
> educativo (idealmente Google Workspace for Education, donde el administrador puede ajustar
> políticas) antes de comprometerse con el despliegue.

## Limitaciones conocidas

- Sin audio (solo imagen).
- Los permisos activos (observar/controlar) viven en memoria: un único proceso de API. Para escalar
  horizontalmente habría que moverlos a Redis (ver [ARCHITECTURE.md](./ARCHITECTURE.md)).
- Subidas y descargas de archivos desactivadas por diseño.

# Despliegue paso a paso (un servidor con Docker)

Esta guía instala Aula Remota en un único servidor Linux (VPS o dedicado) con HTTPS automático. Para el dimensionado y el coste, ver [PHASE0.md](PHASE0.md).

> [!IMPORTANT]
> Contratar un servidor tiene coste. Elige proveedor, región y tamaño **antes** de empezar (ver «Decisiones pendientes» al final).

## Despliegue rápido en 1 comando (sin comprar dominio)

Si tienes un servidor Ubuntu 24.04 nuevo (por ejemplo en **Google Compute Engine**, Hetzner o DigitalOcean) con al menos **2 vCPU y 4 GB de RAM** y los puertos **80 y 443** abiertos:

1. En **Google Cloud / Firebase** (Compute Engine → Instancias de VM → Crear instancia):
   - Máquina: `e2-medium` (2 vCPU / 4 GB) o `e2-standard-2` (2 vCPU / 8 GB) para empezar; `e2-standard-4` / `8` para más alumnos.
   - Disco de arranque: **Ubuntu 24.04 LTS**, al menos 30 GB.
   - Firewall: marca **Permitir tráfico HTTP** y **Permitir tráfico HTTPS**.
2. Abre SSH en la VM y ejecuta:

```bash
git clone https://github.com/CreaMente/remote-classroom.git
cd remote-classroom
sudo bash scripts/deploy-vps.sh
```

El script instala Docker, abre UFW (22/80/443), detecta la IP pública, asigna automáticamente el dominio HTTPS gratuito `https://aula-remota.<IP>.sslip.io` (con certificado Let's Encrypt automático vía Caddy), genera contraseñas seguras en `.env`, construye las imágenes y arranca toda la plataforma. Al terminar imprime tu **URL pública** y tu **código de registro de profesor**.

Si prefieres usar tu propio dominio (ya apuntando a la IP del servidor):

```bash
sudo DOMAIN=clase.tudominio.com ACME_EMAIL=tu@correo.com bash scripts/deploy-vps.sh
```

---

## Instalación manual paso a paso

### 0. Requisitos

- Servidor Ubuntu 24.04 LTS (x86_64). Tamaño orientativo: **2 vCPU / 4 GB para 2–3 alumnos simultáneos**, **8 vCPU / 16 GB para ~10–12** (ver PHASE0).
- Un dominio o subdominio (p. ej. `clase.tudominio.com`) o un dominio automático `sslip.io` (`aula-remota.<IP-CON-GUIONES>.sslip.io`).
- Puertos 80 y 443 abiertos.
- Región cercana a los alumnos (la latencia de red se suma a la del navegador).

### 1. DNS

Si usas dominio propio, crea un registro `A` (y `AAAA` si hay IPv6) de `clase.tudominio.com` apuntando a la IP del servidor. Comprueba con `dig +short clase.tudominio.com`.

### 2. Preparar el servidor

```bash
ssh root@IP_DEL_SERVIDOR
adduser classroom && usermod -aG sudo classroom
# Acceso solo por clave SSH
mkdir -p /home/classroom/.ssh && cp ~/.ssh/authorized_keys /home/classroom/.ssh/ && chown -R classroom:classroom /home/classroom/.ssh
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/; s/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
systemctl restart ssh

# Cortafuegos
apt-get update && apt-get install -y ufw unattended-upgrades
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw --force enable
dpkg-reconfigure -plow unattended-upgrades
```

### Cifrado en reposo (recomendado)

Los perfiles de navegador contienen sesiones iniciadas de los alumnos. Usa el cifrado de disco del proveedor o un volumen LUKS para `/var/lib/docker`:

```bash
# Ejemplo con un volumen adicional /dev/sdb (¡borra su contenido!)
apt-get install -y cryptsetup
cryptsetup luksFormat /dev/sdb
cryptsetup open /dev/sdb classroom-data
mkfs.ext4 /dev/mapper/classroom-data
systemctl stop docker 2>/dev/null; mkdir -p /var/lib/docker
mount /dev/mapper/classroom-data /var/lib/docker
# Tras cada reinicio: cryptsetup open … && mount … (o configura /etc/crypttab con un keyfile protegido)
```

## 3. Instalar Docker

```bash
curl -fsSL https://get.docker.com | sh
usermod -aG docker classroom
su - classroom
docker version
```

## 4. Obtener el código

```bash
git clone <URL_DEL_REPOSITORIO> remote-classroom
cd remote-classroom
```

## 5. Configuración (secretos)

```bash
cp .env.example .env
chmod 600 .env
# Rellena como mínimo:
#   DOMAIN=clase.tudominio.com
#   ACME_EMAIL=tu@correo
#   POSTGRES_PASSWORD=$(openssl rand -hex 24)
#   TEACHER_SIGNUP=code
#   TEACHER_SIGNUP_CODE=$(openssl rand -hex 8)   ← compártelo solo con los profesores
#   DOCKER_GID=$(getent group docker | cut -d: -f3)
#   MAX_ACTIVE_BROWSERS=<según PHASE0 y el tamaño del servidor>
# Opcional, si el ancho de banda es limitado:
#   MAX_FPS=10  JPEG_QUALITY=50  (REFINE_QUALITY=85 mantiene el texto nítido en reposo)
nano .env
```

Nunca subas `.env` al repositorio (ya está en `.gitignore`).

## 6. Construir y arrancar

```bash
docker build -f infra/agent.Dockerfile -t rc-browser-agent:latest .
docker compose -f docker-compose.prod.yml --env-file .env up -d --build
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f api
```

Caddy obtiene el certificado HTTPS automáticamente. Abre `https://clase.tudominio.com`.

Las migraciones de base de datos se aplican solas al arrancar la API (con bloqueo, seguro ante reinicios).

## 7. Comprobaciones

```bash
curl -s https://clase.tudominio.com/api/health
# {"ok":true,"sessions":0,...,"driver":"docker"}
```

1. Regístrate como profesor (con el código), crea una invitación.
2. Ábrela en otro navegador, crea el alumno: debe aparecer un contenedor `rc-agent-…` (`docker ps`).
3. Solicita acceso desde el profesor, apruébalo desde el alumno, revoca: la imagen del profesor se congela al instante.

## 8. Operación

| Tarea | Comando |
| --- | --- |
| Actualizar | `git pull && docker build -f infra/agent.Dockerfile -t rc-browser-agent:latest . && docker compose -f docker-compose.prod.yml up -d --build` |
| Ver navegadores activos | `docker ps --filter label=rc.role=browser-agent` |
| Uso de recursos | `docker stats --no-stream` |
| Copia de seguridad BD | `docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U classroom classroom \| gzip > backup-$(date +%F).sql.gz` |
| Restaurar BD | `gunzip -c backup.sql.gz \| docker compose -f docker-compose.prod.yml exec -T postgres psql -U classroom classroom` |
| Métricas Prometheus | define `METRICS_TOKEN` y consulta `/metrics` con `Authorization: Bearer …` |

- Cifra las copias de seguridad (p. ej. `age` o `gpg`) antes de sacarlas del servidor.
- Los volúmenes `rc-profile-*` contienen sesiones de los alumnos: por privacidad, **no** se recomienda copiarlos. Si se pierden, el alumno solo tiene que volver a iniciar sesión en sus sitios.
- Actualiza la imagen del agente con frecuencia: Chromium recibe parches de seguridad cada pocas semanas.

## 9. Escalar

- **Vertical**: más CPU/RAM y subir `MAX_ACTIVE_BROWSERS`.
- **Horizontal**: la API guarda el estado de permisos en memoria; para varios nodos hay que fijar cada alumno a un nodo (sticky por `sessionId`) y usar un driver que lance contenedores en ese nodo. No implementado en esta versión.

## Decisiones pendientes (responsable del proyecto)

- Presupuesto mensual, proveedor y región (afecta a latencia y a cómo trata Google las IPs del centro de datos).
- Política de retención de auditoría y de perfiles inactivos.
- Revisión legal: consentimiento (alumnos menores), aviso de privacidad, encargado de tratamiento.
- Si se desea pago/suscripción (no implementado).

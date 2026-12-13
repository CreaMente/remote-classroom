#!/usr/bin/env bash
# Despliegue automático de Aula Remota (Remote Classroom) en un VPS Linux (Ubuntu 24.04 / Debian 12+).
#
# Uso básico (dominio HTTPS gratuito automático con sslip.io, sin comprar dominio):
#   sudo bash scripts/deploy-vps.sh
#
# Uso con dominio propio y correo opcional para certificados:
#   sudo DOMAIN=clases.tudominio.com ACME_EMAIL=tu@correo.com bash scripts/deploy-vps.sh
#
# Opciones por variables de entorno:
#   DOMAIN              Dominio público (por defecto: aula-remota.<IP>.sslip.io)
#   ACME_EMAIL          Correo opcional para avisos ACME de Let's Encrypt
#   PUBLIC_IP           IPv4 pública manual (si no se puede detectar automáticamente)
#   MAX_ACTIVE_BROWSERS Límite de navegadores simultáneos (por defecto: según CPU/RAM)
#   SKIP_UFW=1          No modifica el firewall UFW
#   DRY_RUN=1           Solo muestra el plan y el .env que generaría, sin aplicar cambios

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

log()  { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[aviso]\033[0m %s\n' "$*" >&2; }
err()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

DRY_RUN="${DRY_RUN:-0}"
SKIP_UFW="${SKIP_UFW:-0}"

if [[ "$DRY_RUN" != "1" && "${EUID:-$(id -u)}" -ne 0 ]]; then
  err "Ejecuta este script con sudo: sudo bash scripts/deploy-vps.sh"
fi

[[ -f "docker-compose.prod.yml" && -f "infra/agent.Dockerfile" ]] || err "Ejecuta el script desde la raíz del repositorio remote-classroom."

# --- 1. Comprobación de recursos ---
CPUS="$(nproc 2>/dev/null || echo 2)"
RAM_MB="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 4096)"
ARCH="$(uname -m)"

log "Servidor detectado: ${CPUS} vCPU · ${RAM_MB} MB RAM · ${ARCH}"
if (( RAM_MB < 3400 )); then
  warn "Este servidor tiene menos de 4 GB de RAM (${RAM_MB} MB). Para 2–3 alumnos simultáneos se recomiendan al menos 2 vCPU y 4 GB de RAM (ver docs/PHASE0.md)."
fi
if [[ "$ARCH" != "x86_64" ]]; then
  warn "Arquitectura ${ARCH} detectada. Las pruebas de rendimiento se realizaron en x86_64; Chromium de Debian también soporta arm64, pero conviene probar con 1–2 alumnos primero."
fi

# Cálculo orientativo de navegadores simultáneos según mediciones de Fase 0 (~0.5 vCPU y ~400 MB por sesión activa).
calc_max_browsers() {
  local by_ram=$(( (RAM_MB - 1200) / 450 ))
  local by_cpu=$(( (CPUS * 3) / 2 ))
  local n=$(( by_ram < by_cpu ? by_ram : by_cpu ))
  (( n < 2 )) && n=2
  (( n > 20 )) && n=20
  echo "$n"
}
DEFAULT_MAX_BROWSERS="$(calc_max_browsers)"

# --- 2. Instalar Docker si hace falta ---
install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log "Docker y Docker Compose ya están instalados."
    return
  fi
  log "Instalando Docker Engine y plugin Compose desde el repositorio oficial…"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y --no-install-recommends ca-certificates curl gnupg openssl
  install -m 0755 -d /etc/apt/keyrings
  . /etc/os-release
  local distro="${ID:-ubuntu}"
  [[ "$distro" == "ubuntu" || "$distro" == "debian" ]] || err "Distribución no soportada automáticamente (${distro}). Instala Docker manualmente siguiendo docs/DEPLOY.md."
  curl -fsSL "https://download.docker.com/linux/${distro}/gpg" | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/${distro} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
}

if [[ "$DRY_RUN" == "1" ]]; then
  log "[DRY_RUN] Omitiendo instalación de Docker y firewall."
else
  install_docker
fi

# --- 3. Firewall básico (UFW) ---
if [[ "$DRY_RUN" != "1" && "$SKIP_UFW" != "1" ]] && command -v ufw >/dev/null 2>&1; then
  log "Configurando firewall UFW (SSH 22, HTTP 80, HTTPS 443)…"
  ufw allow OpenSSH >/dev/null 2>&1 || ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw allow 443/udp >/dev/null 2>&1 || true
  ufw --force enable >/dev/null 2>&1 || true
fi

# --- 4. Detectar IP y dominio (automático con sslip.io si no se indicó DOMAIN) ---
detect_ip() {
  local ip=""
  for url in "https://api.ipify.org" "https://ifconfig.me/ip" "https://ipv4.icanhazip.com"; do
    ip="$(curl -4 -fsS --max-time 6 "$url" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      echo "$ip"
      return 0
    fi
  done
  return 1
}

RESOLVED_DOMAIN="${DOMAIN:-}"
if [[ -z "$RESOLVED_DOMAIN" ]]; then
  if [[ -f ".env" ]] && grep -q '^DOMAIN=' .env; then
    RESOLVED_DOMAIN="$(grep '^DOMAIN=' .env | head -n1 | cut -d= -f2-)"
  else
    PUBLIC_IP="${PUBLIC_IP:-$(detect_ip || true)}"
    [[ -n "$PUBLIC_IP" ]] || err "No se pudo detectar la IPv4 pública. Ejecuta con PUBLIC_IP=<tu-ip> o DOMAIN=<tu-dominio>."
    RESOLVED_DOMAIN="aula-remota.${PUBLIC_IP//./-}.sslip.io"
  fi
fi

DOCKER_GID="$(getent group docker 2>/dev/null | cut -d: -f3 || echo 999)"
[[ -n "$DOCKER_GID" ]] || DOCKER_GID=999

# --- 5. Generar .env (solo si no existe, para conservar secretos en actualizaciones) ---
if [[ -f ".env" ]]; then
  log "Usando archivo .env existente (no se sobrescriben contraseñas ni códigos)."
  # Asegurar DOCKER_GID actualizado si falta
  if ! grep -q '^DOCKER_GID=' .env && [[ "$DRY_RUN" != "1" ]]; then
    echo "DOCKER_GID=${DOCKER_GID}" >> .env
  fi
else
  PG_PASS="$(openssl rand -hex 24)"
  TEACHER_CODE="$(openssl rand -hex 8)"
  MAX_BROWSERS="${MAX_ACTIVE_BROWSERS:-$DEFAULT_MAX_BROWSERS}"
  ACME_EMAIL_VAL="${ACME_EMAIL:-}"

  ENV_CONTENT="# Generado automáticamente por scripts/deploy-vps.sh
DOMAIN=${RESOLVED_DOMAIN}
ACME_EMAIL=${ACME_EMAIL_VAL}
POSTGRES_PASSWORD=${PG_PASS}
TEACHER_SIGNUP=code
TEACHER_SIGNUP_CODE=${TEACHER_CODE}
DOCKER_GID=${DOCKER_GID}
MAX_ACTIVE_BROWSERS=${MAX_BROWSERS}
# Si el ancho de banda del centro es limitado, puedes bajar MAX_FPS a 10 y JPEG_QUALITY a 50:
JPEG_QUALITY=60
REFINE_QUALITY=85
MAX_FPS=15
"

  if [[ "$DRY_RUN" == "1" ]]; then
    log "[DRY_RUN] Se crearía .env con:"
    printf '%s\n' "$ENV_CONTENT" | sed -E 's/(POSTGRES_PASSWORD|TEACHER_SIGNUP_CODE)=.*/\1=<generado-aleatoriamente>/'
    exit 0
  fi

  log "Creando .env seguro (permisos 600) para ${RESOLVED_DOMAIN}…"
  umask 077
  printf '%s' "$ENV_CONTENT" > .env
  chmod 600 .env
fi

# Leer valores clave de .env para el resumen final
FINAL_DOMAIN="$(grep '^DOMAIN=' .env | head -n1 | cut -d= -f2-)"
FINAL_CODE="$(grep '^TEACHER_SIGNUP_CODE=' .env | head -n1 | cut -d= -f2- || true)"

# --- 6. Construir imágenes y levantar el stack ---
log "Construyendo imagen del navegador aislado (rc-browser-agent:latest)…"
docker build -f infra/agent.Dockerfile -t rc-browser-agent:latest .

log "Construyendo y arrancando Caddy, API, PostgreSQL y Redis…"
docker compose -f docker-compose.prod.yml --env-file .env up -d --build

# --- 7. Esperar a que la API esté sana ---
log "Esperando a que el servicio quede listo…"
READY=0
for _ in $(seq 1 45); do
  if docker compose -f docker-compose.prod.yml exec -T api node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 2
done

if (( READY == 0 )); then
  warn "La API tardó más de lo esperado en responder. Revisa: docker compose -f docker-compose.prod.yml logs -n 60 api"
fi

# Comprobación externa por HTTPS (puede tardar unos segundos mientras Let's Encrypt emite el certificado)
HTTPS_OK=0
for _ in $(seq 1 15); do
  if curl -fsS --max-time 5 "https://${FINAL_DOMAIN}/api/health" >/dev/null 2>&1; then
    HTTPS_OK=1
    break
  fi
  sleep 2
done

printf '\n====================================================================\n'
printf '  Aula Remota desplegada\n'
printf '====================================================================\n'
printf '  URL pública:        https://%s\n' "$FINAL_DOMAIN"
if [[ -n "$FINAL_CODE" ]]; then
  printf '  Código de profesor: %s\n' "$FINAL_CODE"
fi
if (( HTTPS_OK == 1 )); then
  printf '  Estado HTTPS:       OK (certificado activo y /api/health respondiendo)\n'
else
  printf '  Estado HTTPS:       Certificado aún en emisión o puertos 80/443 cerrados\n'
  printf '                      en el firewall de tu proveedor cloud (GCP/AWS/etc.).\n'
  printf '                      Comprueba logs: docker compose -f docker-compose.prod.yml logs caddy\n'
fi
printf '====================================================================\n'
printf '  Pasos siguientes:\n'
printf '  1. Abre https://%s/registro?rol=teacher y crea tu cuenta de profesor.\n' "$FINAL_DOMAIN"
printf '  2. Activa la verificación en dos pasos (MFA) en Cuenta y privacidad.\n'
printf '  3. Crea una invitación y envíala a un alumno para probar.\n'
printf '====================================================================\n\n'

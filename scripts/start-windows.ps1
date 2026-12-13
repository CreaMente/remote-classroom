# Arranca Aula Remota gratis en Windows con Docker Desktop + URL HTTPS publica de Cloudflare Tunnel.
# Uso en PowerShell (desde la carpeta del proyecto):
#   powershell -ExecutionPolicy Bypass -File .\scripts\start-windows.ps1
#
# Requisitos: solo Docker Desktop instalado y abierto (backend WSL2).
# Al terminar la clase ejecuta .\scripts\stop-windows.ps1 para liberar toda la RAM y CPU.

$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

function Write-Step($msg) {
    Write-Host "`n==> $msg" -ForegroundColor Green
}

function New-RandomHex([int]$ByteCount) {
    $bytes = New-Object byte[] $ByteCount
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
}

function Find-FreeLocalPort([int]$StartPort = 8080) {
    for ($port = $StartPort; $port -lt ($StartPort + 50); $port++) {
        $listener = $null
        try {
            $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
            $listener.Start()
            return $port
        } catch {
            continue
        } finally {
            if ($listener) { $listener.Stop() }
        }
    }
    throw "No se encontro un puerto local libre entre $StartPort y $($StartPort + 49)."
}

# 1. Verificar Docker Desktop
Write-Step "Verificando Docker Desktop..."
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw "No se encontro 'docker'. Instala Docker Desktop para Windows (https://www.docker.com/products/docker-desktop/) y vuelvelo a ejecutar."
}
docker info *> $null
if ($LASTEXITCODE -ne 0) {
    throw "Docker Desktop no esta en marcha. Abre Docker Desktop, espera a que diga 'Engine running' y ejecuta este script de nuevo."
}

# 2. Detectar GID del socket de Docker dentro de WSL2
Write-Step "Preparando entorno local..."
$dockerGid = "0"
try {
    $detected = (docker run --rm -v /var/run/docker.sock:/var/run/docker.sock redis:7-alpine stat -c "%g" /var/run/docker.sock 2>$null).Trim()
    if ($detected -match '^\d+$') { $dockerGid = $detected }
} catch {
    $dockerGid = "0"
}

# 3. Crear .env.local si no existe (conserva contrasenas y codigo de profesor entre clases)
$envFile = Join-Path $Root ".env.local"
if (-not (Test-Path $envFile)) {
    $pgPass = New-RandomHex 24
    $teacherCode = New-RandomHex 8
    $lines = @(
        "# Generado automaticamente por scripts/start-windows.ps1"
        "POSTGRES_PASSWORD=$pgPass"
        "TEACHER_SIGNUP=code"
        "TEACHER_SIGNUP_CODE=$teacherCode"
        "DOCKER_GID=$dockerGid"
        "# Ajustado para una PC con 12 GB de RAM (4-5 alumnos simultaneos comodamente):"
        "MAX_ACTIVE_BROWSERS=5"
        "# Si tu velocidad de subida es limitada, baja MAX_FPS a 10 y JPEG_QUALITY a 50:"
        "JPEG_QUALITY=60"
        "REFINE_QUALITY=85"
        "MAX_FPS=15"
    )
    [System.IO.File]::WriteAllLines($envFile, $lines, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Archivo .env.local creado con claves seguras aleatorias."
} else {
    Write-Host "Usando .env.local existente (se conservan cuentas, perfiles y codigo de profesor)."
}

# Leer variables de .env.local
$envMap = @{}
foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
        $envMap[$Matches[1]] = $Matches[2].Trim()
    }
}
$env:POSTGRES_PASSWORD = $envMap['POSTGRES_PASSWORD']
$env:DOCKER_GID = $dockerGid
$teacherCode = $envMap['TEACHER_SIGNUP_CODE']

# 4. Construir imagen del navegador aislado si no existe (o si se pasa -Rebuild)
$rebuild = $args -contains '-Rebuild'
$hasAgent = (docker images -q rc-browser-agent:latest 2>$null)
if ($rebuild -or -not $hasAgent) {
    Write-Step "Construyendo imagen del navegador aislado (la primera vez tarda unos minutos)..."
    docker build -f infra/agent.Dockerfile -t rc-browser-agent:latest .
    if ($LASTEXITCODE -ne 0) { throw "Error construyendo rc-browser-agent:latest" }
} else {
    Write-Step "Imagen rc-browser-agent:latest ya existe (usa -Rebuild para actualizarla)."
}

# 5. Levantar PostgreSQL, Redis y Cloudflare Tunnel (nuevo tunel limpio)
Write-Step "Iniciando base de datos y tunel HTTPS publico de Cloudflare..."
docker compose -f docker-compose.local.yml --env-file .env.local up -d postgres redis
if ($LASTEXITCODE -ne 0) { throw "Error arrancando postgres/redis" }
docker compose -f docker-compose.local.yml --env-file .env.local up -d --force-recreate tunnel
if ($LASTEXITCODE -ne 0) { throw "Error arrancando el tunel de Cloudflare" }

# Esperar a que cloudflared imprima la URL publica https://xxxx.trycloudflare.com
$publicUrl = $null
for ($i = 0; $i -lt 30; $i++) {
    $logs = docker compose -f docker-compose.local.yml logs --tail 80 tunnel 2>&1 | Out-String
    $matches = [regex]::Matches($logs, 'https://[a-z0-9-]+\.trycloudflare\.com')
    if ($matches.Count -gt 0) {
        $publicUrl = $matches[$matches.Count - 1].Value
        break
    }
    Start-Sleep -Seconds 1
}

$localPort = if ($env:LOCAL_PORT -match '^\d+$') { [int]$env:LOCAL_PORT } else { Find-FreeLocalPort 8080 }
$env:LOCAL_PORT = "$localPort"
if ($localPort -ne 8080) {
    Write-Host "Puerto 8080 ocupado en esta PC; usando puerto local $localPort (el tunel HTTPS sigue funcionando igual)." -ForegroundColor Yellow
}

if (-not $publicUrl) {
    Write-Warning "No se pudo obtener la URL de Cloudflare Tunnel todavia. Revisa: docker compose -f docker-compose.local.yml logs tunnel"
    $publicUrl = "http://localhost:$localPort"
    $env:COOKIE_SECURE = "false"
} else {
    $env:COOKIE_SECURE = "true"
}
$env:PUBLIC_URL = $publicUrl

# 6. Construir (si hace falta) y levantar la API apuntando a la URL publica del tunel
Write-Step "Arrancando Aula Remota en $publicUrl ..."
$hasApi = (docker images -q rc-api:latest 2>$null)
if ($rebuild -or -not $hasApi) {
    docker compose -f docker-compose.local.yml --env-file .env.local up -d --build --force-recreate api
} else {
    docker compose -f docker-compose.local.yml --env-file .env.local up -d --force-recreate api
}
if ($LASTEXITCODE -ne 0) { throw "Error arrancando el servicio api" }

# 7. Esperar a que la API responda sana
$ok = $false
for ($i = 0; $i -lt 35; $i++) {
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$localPort/api/health" -TimeoutSec 3
        if ($resp.ok) { $ok = $true; break }
    } catch { }
    Start-Sleep -Seconds 2
}

Write-Host ""
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "  Aula Remota ACTIVA en tu PC (costo: 0 USD/mes)" -ForegroundColor Cyan
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "  URL publica HTTPS:  $publicUrl"
Write-Host "  Codigo de profesor: $teacherCode"
if ($ok) {
    Write-Host "  Estado del servidor: LISTO (driver: docker)" -ForegroundColor Green
} else {
    Write-Host "  Estado del servidor: iniciando... revisa: docker compose -f docker-compose.local.yml logs -f api" -ForegroundColor Yellow
}
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "  1. Abre $publicUrl/registro?rol=teacher para crear tu cuenta de profesor."
Write-Host "  2. Crea una invitacion y comparte el enlace con tus alumnos."
Write-Host "  3. Nota: cada vez que reinicies el tunel gratuito, la URL .trycloudflare.com cambia"
Write-Host "     (tus cuentas y perfiles de alumnos SI se conservan intactos)."
Write-Host "  4. Para apagar y liberar RAM/CPU al terminar: .\scripts\stop-windows.ps1"
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host ""

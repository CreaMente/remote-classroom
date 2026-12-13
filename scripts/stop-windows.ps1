# Detiene Aula Remota y cualquier navegador remoto activo en tu PC (libera 100% de RAM y CPU).
# Conserva intactos la base de datos, cuentas y perfiles de los alumnos para la proxima clase.

$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

Write-Host "==> Deteniendo contenedores de navegadores activos..." -ForegroundColor Green
$agents = docker ps -q --filter "label=rc.role=browser-agent" 2>$null
if ($agents) {
    docker stop $agents *> $null
    docker rm -f $agents *> $null
}

Write-Host "==> Deteniendo Aula Remota (API, tunel, PostgreSQL, Redis)..." -ForegroundColor Green
$envFile = Join-Path $Root ".env.local"
if (Test-Path $envFile) {
    docker compose -f docker-compose.local.yml --env-file .env.local down
} else {
    docker compose -f docker-compose.local.yml down
}

Write-Host "Listo. Tus cuentas y los perfiles de los alumnos quedan guardados en Docker." -ForegroundColor Cyan

#!/usr/bin/env node
/**
 * Entorno de desarrollo:
 *   1. Levanta PostgreSQL y Redis con docker compose (si Docker está disponible).
 *   2. Compila el agente de navegador (lo arranca la API como proceso hijo).
 *   3. Arranca la API en modo watch (tsx) y Vite con recarga en caliente.
 *
 * Abre http://localhost:5173 (Vite redirige /api y /ws a la API en :8080).
 */
import { spawn, spawnSync } from 'node:child_process';

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: 'inherit', ...opts });

if (!process.env.SKIP_DB) {
  const r = run('docker', ['compose', 'up', '-d', '--wait', 'postgres', 'redis']);
  if (r.status !== 0) console.warn('⚠ No se pudo levantar la base de datos con Docker. Define DATABASE_URL o SKIP_DB=1.');
}

const build = run('npm', ['run', 'build', '-w', 'apps/agent']);
if (build.status !== 0) process.exit(build.status ?? 1);

const env = {
  ...process.env,
  PUBLIC_URL: process.env.PUBLIC_URL ?? 'http://localhost:5173',
  REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6379',
};

const children = [
  spawn('npm', ['run', 'dev', '-w', 'apps/api'], { stdio: 'inherit', env }),
  spawn('npm', ['run', 'dev', '-w', 'apps/web'], { stdio: 'inherit', env }),
];

const stop = () => {
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => process.exit(0), 1500);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children) c.on('exit', (code) => code && code !== 0 && stop());

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { DockerDriver, ProcessDriver } from '../src/drivers.js';
import { registerUser, startServer, waitFor, type TestServer } from './helpers.js';

/**
 * Prueba de extremo a extremo con Chromium REAL.
 *  - Driver "process" (por defecto): requiere Chromium/Chrome y el agente compilado (npm run build).
 *  - Driver "docker" (E2E_DRIVER=docker): requiere la imagen rc-browser-agent:latest.
 * Se activa con E2E_BROWSER=1.
 */
const enabled = process.env.E2E_BROWSER === '1';

describe.skipIf(!enabled)('navegador real (E2E)', () => {
  let srv: TestServer;
  const profilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-e2e-'));

  beforeAll(async () => {
    const env = { PROFILES_DIR: profilesDir, IDLE_STOP_MINUTES: '1' };
    const cfg = loadConfig({ ...process.env, ...env });
    const driver = process.env.E2E_DRIVER === 'docker' ? new DockerDriver(cfg) : new ProcessDriver(cfg);
    srv = await startServer(env, driver);
  });
  afterAll(async () => {
    await srv?.close();
    fs.rmSync(profilesDir, { recursive: true, force: true });
  });

  it('abre una web, la comparte con el profesor autorizado y bloquea la red interna', async () => {
    const teacher = await registerUser(srv.base, 'teacher');
    const inv = await teacher.client.post('/api/invites', {});
    const student = await registerUser(srv.base, 'student', { inviteToken: inv.body.url.split('/invite/')[1] });
    const sessionId = (await student.client.get('/api/student/session')).body.session.id;

    const sws = await student.client.ws();
    sws.send({ t: 'join', sessionId });
    await waitFor(() => sws.snapshot()?.browser.status === 'running', 30_000, 'Chromium arrancado');
    await waitFor(() => sws.frames.length > 0, 10_000, 'primer frame');
    const f = sws.frames[0];
    expect(f.readUInt16BE(0)).toBeGreaterThan(100);
    expect(f.subarray(4, 6).toString('hex')).toBe('ffd8'); // JPEG

    sws.send({ t: 'nav', action: 'go', url: 'https://example.com' });
    await waitFor(() => sws.snapshot()?.tabs.find((t) => t.active && /Example Domain/.test(t.title)), 20_000, 'example.com cargado').catch((e) => {
      console.log('DEBUG snapshot', JSON.stringify(sws.snapshot()), JSON.stringify(sws.messages.filter((m) => m.t !== 'snapshot')));
      throw e;
    });

    // Profesor: sin permiso no ve nada; con permiso de observación recibe imagen.
    const tws = await teacher.client.ws();
    tws.send({ t: 'join', sessionId });
    await waitFor(() => tws.snapshot(), 3000, 'snapshot profesor');
    expect(tws.frames).toHaveLength(0);
    tws.send({ t: 'requestAccess', control: false });
    await waitFor(() => sws.last('accessRequest'), 3000, 'solicitud');
    sws.send({ t: 'grant', teacherId: teacher.user.id, status: 'active', allowControl: false });
    await waitFor(() => tws.frames.length > 0, 5000, 'frame al profesor');
    await waitFor(() => tws.snapshot()!.tabs.some((t) => /Example Domain/.test(t.title)), 3000, 'pestañas visibles al profesor');

    // SSRF: el navegador remoto no puede abrir la red interna (p. ej. la propia API).
    sws.send({ t: 'nav', action: 'go', url: srv.base + '/api/health' });
    await waitFor(
      () => sws.has((m) => m.t === 'notice' && (m.code === 'nav_error' || m.code.startsWith('blocked'))),
      15_000,
      'aviso de red interna bloqueada',
    );

    sws.send({ t: 'revoke', teacherId: teacher.user.id });
    await waitFor(() => tws.last('revoked'), 3000, 'revocado');
    tws.close();
    sws.close();
  }, 90_000);
});

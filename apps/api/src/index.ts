import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const { app, close } = await buildApp(config);

await app.listen({ host: config.host, port: config.port });
app.log.info(`Aula Remota en ${config.publicUrl} · driver de navegador: ${config.browser.driver}`);

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  app.log.info(`${signal} recibido: cerrando navegadores y guardando perfiles…`);
  try {
    await close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

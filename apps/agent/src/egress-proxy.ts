import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';

/**
 * Proxy de salida (egress) que usa Chromium para TODO el tráfico HTTP/HTTPS/WebSocket.
 *
 * Objetivo: impedir que el navegador remoto del alumno acceda a la red interna de
 * la plataforma (API, base de datos, otros agentes, endpoint de metadatos de la nube, etc.).
 * El proxy resuelve el DNS él mismo, rechaza direcciones privadas/reservadas y se
 * conecta a la IP ya validada (evita ataques de DNS rebinding).
 */

// Listas separadas: BlockList compara IPv4 también contra reglas IPv6 mapeadas (::ffff:0:0/96).
const blocked = new net.BlockList();
const blocked6 = new net.BlockList();
// IPv4 reservadas / privadas
for (const [ip, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(ip, prefix, 'ipv4');
}
// IPv6 reservadas / privadas
for (const [ip, prefix] of [
  ['::', 128],
  ['::1', 128],
  // IPv4 mapeada en forma hexadecimal (::ffff:a00:1). La forma con puntos se valida aparte contra la lista IPv4.
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked6.addSubnet(ip, prefix, 'ipv6');
}

const DENIED_PORTS = new Set([25, 465, 587, 2525]); // evita abuso de SMTP

export function isPrivateAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family === 6) {
    const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked6.check(ip, 'ipv6');
  }
  return true;
}

export interface EgressProxyOptions {
  allowPrivateNetwork: boolean;
  onBlocked?: (host: string, reason: string) => void;
}

async function resolveAllowed(host: string, opts: EgressProxyOptions): Promise<{ ip: string } | { error: string }> {
  const clean = host.replace(/^\[|\]$/g, '');
  let addresses: { address: string; family: number }[];
  try {
    addresses = net.isIP(clean) ? [{ address: clean, family: net.isIP(clean) }] : await dns.lookup(clean, { all: true });
  } catch {
    return { error: 'dns' };
  }
  if (!addresses.length) return { error: 'dns' };
  if (!opts.allowPrivateNetwork && addresses.some((a) => isPrivateAddress(a.address))) {
    return { error: 'private' };
  }
  return { ip: addresses[0].address };
}

function blockedPage(host: string) {
  const safe = host.replace(/[<>&"']/g, '');
  return `<!doctype html><html lang="es"><meta charset="utf-8"><title>Acceso bloqueado</title>
<body style="font-family:system-ui,sans-serif;background:#f6f4ef;color:#1d2b36;display:grid;place-items:center;height:100vh;margin:0">
<div style="max-width:520px;padding:32px;background:#fff;border-radius:16px;box-shadow:0 10px 30px rgba(0,0,0,.08)">
<h1 style="font-size:20px;margin:0 0 8px">Dirección no permitida</h1>
<p style="line-height:1.5;margin:0">Aula Remota bloquea el acceso a direcciones de red internas o reservadas (<b>${safe}</b>) por seguridad.</p>
</div></body></html>`;
}

export async function startEgressProxy(opts: EgressProxyOptions): Promise<{ port: number; close: () => void }> {
  const server = http.createServer(async (req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400).end();
      return;
    }
    const port = Number(target.port || 80);
    if (DENIED_PORTS.has(port)) {
      res.writeHead(403).end();
      return;
    }
    const r = await resolveAllowed(target.hostname, opts);
    if ('error' in r) {
      if (r.error === 'private') {
        opts.onBlocked?.(target.hostname, 'private');
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' }).end(blockedPage(target.hostname));
      } else {
        res.writeHead(502).end();
      }
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    headers.host = target.host;
    const upstream = http.request(
      { host: r.ip, port, method: req.method, path: target.pathname + target.search, headers, setHost: false },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  server.on('connect', async (req, socket: net.Socket, head) => {
    socket.on('error', () => socket.destroy());
    const m = (req.url ?? '').match(/^\[?([^\]]+?)\]?:(\d+)$/);
    if (!m) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const host = m[1];
    const port = Number(m[2]);
    if (DENIED_PORTS.has(port)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const r = await resolveAllowed(host, opts);
    if ('error' in r) {
      if (r.error === 'private') opts.onBlocked?.(host, 'private');
      socket.end(`HTTP/1.1 ${r.error === 'private' ? '403 Forbidden' : '502 Bad Gateway'}\r\n\r\n`);
      return;
    }
    const upstream = net.connect(port, r.ip, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () => server.close(),
  };
}

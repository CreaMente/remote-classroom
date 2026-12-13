import { describe, expect, it } from 'vitest';
import { isPrivateAddress } from '../../agent/src/egress-proxy.js';

describe('proxy de salida del navegador (anti-SSRF)', () => {
  it.each([
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254', // metadatos de la nube
    '172.17.0.2', // red de Docker
    '192.168.1.10',
    '100.64.1.1',
    '0.0.0.0',
    '::1',
    '::ffff:10.0.0.1',
    '::ffff:a00:1',
    '::ffff:7f00:1',
    'fd00::1',
    'fe80::1',
    '2002:a00:1::1',
    'no-es-una-ip',
  ])('bloquea %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '93.184.215.14', '142.250.184.14', '2606:4700::1111', '2a00:1450:4003:80f::200e'])('permite %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

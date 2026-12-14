import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { API } from '../protocol/index.js';
import { atomic, check, load, sha } from '../storage/common.js';

const device = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,30}$/)
  .refine((v) => !['server', 'constructor', 'prototype'].includes(v));
const key = z.string().base64().length(44);
const schema = z.object({
  v: z.literal(API),
  name: device,
  kind: z.enum(['computer', 'remote']),
  password: key,
  url: z.string(),
  peers: z.record(device, key),
  library: key,
  cert: z.string().nullish(),
});
export type Profile = z.infer<typeof schema>;

function validateUrl(value: string) {
  const u = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  check(
    (u.protocol === 'wss:' || (u.protocol === 'ws:' && loopback)) &&
      u.pathname === '/ws' &&
      !(u.username || u.password || u.hash || u.search),
    'Use wss://your-host/ws (ws:// is for loopback tests only)',
  );
  return u;
}

export function profile(path: string) {
  const config = schema.safeParse(load(path));
  check(config.success, 'Invalid device profile. Select the paired device JSON.');
  validateUrl(config.data.url);
  return config.data;
}

async function certificate(url: URL) {
  check(url.protocol === 'wss:', 'TLS requires wss://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const { generate } = await import('selfsigned');
  const pem = await generate([{ name: 'commonName', value: 'Agent Hub relay' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 300000),
    extensions: [
      {
        name: 'subjectAltName',
        altNames: [isIP(host) ? { type: 7, ip: host } : { type: 2, value: host }],
      },
    ],
  });
  return { cert: pem.cert, private: pem.private };
}

export async function initialize(
  folder: string,
  url: string,
  computers: string[],
  remotes: string[],
  selfSigned: boolean,
) {
  const parsed = validateUrl(url);
  const names = [...computers, ...remotes];
  check(
    computers.length &&
      names.length === new Set(names).size &&
      names.every((n) => device.safeParse(n).success),
    'Choose unique lowercase device IDs',
  );
  const tls = selfSigned ? await certificate(parsed) : null;
  mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
  mkdirSync(folder, { mode: 0o700 });
  const secret = () => randomBytes(32).toString('base64');
  const library = secret(),
    pairs = new Map<string, string>();
  const devices: Record<string, unknown> = {};
  for (const name of names) {
    const kind = computers.includes(name) ? 'computer' : 'remote';
    const password = secret();
    const peers: Record<string, string> = {};
    for (const target of names) {
      if (kind === 'remote' && !computers.includes(target)) continue;
      const pair = [name, target].sort().join('|');
      if (!pairs.has(pair)) pairs.set(pair, secret());
      peers[target] = pairs.get(pair)!;
    }
    devices[name] = { kind, digest: sha(password) };
    atomic(join(folder, name + '.secret.json'), {
      v: API,
      name,
      kind,
      url,
      password,
      peers,
      library,
      cert: tls?.cert ?? null,
    });
  }
  atomic(join(folder, 'server.secret.json'), { v: API, tls, url, devices });
}

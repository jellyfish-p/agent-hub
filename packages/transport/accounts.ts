import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { API } from '../protocol/index.js';
import { atomic, check, load, sha } from '../storage/common.js';
import { device, profile, provision, type Profile } from './profile.js';

// Run on the trusted provisioning machine. The relay never needs the plaintext
// account key or the computer profiles.
export async function manage(folder: string, action: string, name: string) {
  check(device.safeParse(name).success, 'Invalid account name');
  const path = join(folder, 'server.secret.json');
  const server = load(path);
  check(server.v === API && server.devices, 'Invalid server configuration');
  const current = server.devices[name];
  const keyPath = join(folder, name + '.key');
  if (action === 'add') check(!current && !existsSync(keyPath), 'Name or key file already exists');
  else check(current?.kind === 'remote', 'Unknown Web account');
  if (action === 'revoke') {
    delete server.devices[name];
    atomic(path, server);
    if (existsSync(keyPath)) unlinkSync(keyPath);
    return;
  }
  check(action === 'rotate' || action === 'add', 'Choose add, rotate or revoke');
  const computers: Profile[] = [];
  for (const [host, entry] of Object.entries<{ kind: string; digest: string }>(server.devices)) {
    if (entry.kind !== 'computer') continue;
    check(device.safeParse(host).success, 'Invalid computer ID');
    const c = profile(join(folder, host + '.secret.json'));
    check(
      c.kind === 'computer' &&
        c.name === host &&
        c.url === server.url &&
        sha(c.password) === entry.digest &&
        (!computers.length || c.library === computers[0].library),
      'Computer profiles do not match this server',
    );
    if (action === 'add') c.peers[name] = randomBytes(32).toString('base64');
    check(Object.hasOwn(c.peers, name), 'Missing account binding for ' + host);
    computers.push(c);
  }
  check(computers.length, 'At least one computer is required');
  if (action === 'add') {
    for (const c of computers) atomic(join(folder, c.name + '.secret.json'), c);
  }
  server.devices[name] = await provision(folder, server.url, name, computers);
  atomic(path, server);
}

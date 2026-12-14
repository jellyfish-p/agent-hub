// A high-entropy account key unlocks one controller identity. The login credential
// sent to the relay and the key for the encrypted device list are independent.
import { API, b64, pack, unb64, unpack } from './index.js';
import type { Profile } from './remote.js';

const encoder = new TextEncoder();
const encode = (bytes: Uint8Array) =>
  b64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const invalid = '账号 Key 无效或已撤销';

export function issueKey(name: string) {
  return 'ah2.' + name + '.' + encode(crypto.getRandomValues(new Uint8Array(32)));
}

export function accountLabel(name: string, url: string) {
  return [API, 'account', new URL(url).href, name].join('|');
}

export async function credentials(token: string, url: string) {
  const match = /^ah2\.([a-z][a-z0-9-]{0,30})\.([\w-]{43})$/.exec(token.trim());
  if (!match) throw Error(invalid);
  const [, name, encoded] = match;
  const secret = unb64(encoded.replaceAll('-', '+').replaceAll('_', '/') + '=');
  if (encode(secret) !== encoded) throw Error(invalid);
  const label = accountLabel(name, url);
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode('agent-hub/web'),
        info: encoder.encode(label),
      },
      base,
      512,
    ),
  );
  return { name, label, password: b64(bits.subarray(0, 32)), wrap: b64(bits.subarray(32)) };
}

type Unlock = { name: string; label: string; wrap: string | CryptoKey };

export async function sealAccount(profile: Profile, url: string) {
  const key = issueKey(profile.name);
  const { password, wrap, label } = await credentials(key, url);
  return { key, password, box: await pack(wrap, label, profile) };
}

export async function openAccount(auth: Unlock, box: string): Promise<Profile> {
  const profile = await unpack<Profile>(auth.wrap, auth.label, box);
  if (profile.name !== auth.name || !profile.library || !profile.peers) throw Error(invalid);
  return profile;
}

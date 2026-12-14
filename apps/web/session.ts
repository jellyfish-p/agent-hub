import { accountLabel, credentials, openAccount } from '../../packages/protocol/account.js';
import { unb64 } from '../../packages/protocol/index.js';
import type { Profile } from '../../packages/protocol/remote.js';

export type BrowserSession = { binding: string; profile: Profile; remember: boolean };
type Envelope = { binding: string; name: string; box: string; remember: boolean };

const endpoint = new URL('/ws', location.href);
endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
export const socketURL = endpoint.href;

// Session requests may set the shared cookie. Serialize them across tabs so a
// restore cannot race a sign-in that's still saving its local decryption key.
async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  return navigator.locks ? await navigator.locks.request('agent-hub-session', action) : action();
}

async function request(method: 'GET' | 'POST' | 'DELETE', body?: object, binding?: string) {
  const response = await fetch('/api/session', {
    method,
    headers: {
      'X-Agent-Hub': '1',
      ...(body && { 'Content-Type': 'application/json' }),
      ...(binding && { 'X-Session-Binding': binding }),
    },
    body: body && JSON.stringify(body),
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  // Another tab replaced this login. Only the stale tab's local key needs removal.
  if (method === 'DELETE' && response.status === 409) return;
  if (!response.ok) throw Error('无法验证登录状态，请检查服务连接。');
  if (method === 'DELETE') return;
  const reply = await response.json();
  if (reply.authenticated === false) return;
  if (
    reply.authenticated !== true ||
    !reply.name ||
    !reply.box ||
    !reply.binding ||
    typeof reply.remember !== 'boolean'
  )
    throw Error('无效的会话信息');
  return reply as Envelope;
}

// The host-only cookie is handled by the browser. IndexedDB holds just the
// non-exportable key needed to decrypt the account box returned by the server.
// A binding is a public identifier, not a session token.
function keys<T>(op: (store: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open('agent-hub-web', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('keys', 'readwrite');
        const result = op(tx.objectStore('keys'));
        tx.oncomplete = () => resolve(result.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export function forget(binding: string) {
  return keys((store) => store.delete(binding));
}

// Both the server and IndexedDB must only remove this tab's session.
async function revoke(binding: string) {
  const [server, local] = await Promise.allSettled([
    request('DELETE', undefined, binding),
    forget(binding),
  ]);
  if (server.status === 'rejected') throw Error('服务端未确认退出，请检查连接并清除此站点的 Cookie。');
  if (local.status === 'rejected')
    throw Error('已退出登录。浏览器无法删除本地解密密钥，请清除此站点的数据。');
}

export function signOut(binding: string) {
  return exclusive(() => revoke(binding));
}

export function renew(binding: string) {
  return exclusive(async () => (await request('GET', undefined, binding))?.binding === binding);
}

async function unlock({ binding, name, box, remember }: Envelope, wrap: CryptoKey) {
  const profile = await openAccount({ name, label: accountLabel(name, socketURL), wrap }, box);
  return { binding, profile, remember };
}

export async function signIn(key: string, remember: boolean): Promise<BrowserSession> {
  if (!window.isSecureContext || !crypto.subtle) throw Error('请使用受信任的 HTTPS 页面');
  const { name, password, wrap } = await credentials(key, socketURL);
  const keyHandle = await crypto.subtle.importKey('raw', unb64(wrap), 'AES-GCM', false, ['decrypt']);
  return exclusive(async () => {
    const envelope = await request('POST', { name, password, remember });
    if (!envelope) throw Error('账号 Key 无效或已撤销');
    try {
      if (envelope.name !== name) throw Error();
      const session = await unlock(envelope, keyHandle);
      await keys((store) => {
        // Under the lock no other tab can have a newer cookie in flight.
        if (navigator.locks) store.clear();
        return store.put(keyHandle, session.binding);
      });
      return session;
    } catch {
      await revoke(envelope.binding);
      throw Error('未能解锁账号或保存会话，请检查 Key 和浏览器的站点数据设置。');
    }
  });
}

export function restore(): Promise<BrowserSession | undefined> {
  return exclusive(async () => {
    const envelope = await request('GET');
    if (!envelope) {
      if (navigator.locks) await keys((store) => store.clear()).catch(() => {});
      return;
    }
    try {
      const key = await keys<CryptoKey | undefined>((store) => store.get(envelope.binding));
      if (!key || key.extractable) throw Error();
      return await unlock(envelope, key);
    } catch {
      await revoke(envelope.binding);
      throw Error('无法恢复本地解密密钥，请重新登录。');
    }
  });
}

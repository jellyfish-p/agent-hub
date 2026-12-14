const utf8 = new TextEncoder(),
  text = new TextDecoder(),
  chunk = 384 * 1024;
function b64(bytes) {
  let str = '';
  for (let i = 0; i < bytes.length; i += 8192)
    str += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(str);
}
function unb64(s) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function hex(bytes) {
  return Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
}
function id() {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}
function join(a, b) {
  const c = new Uint8Array(a.length + b.length);
  c.set(a);
  c.set(b, a.length);
  return c;
}
const aes = (key) =>
  crypto.subtle.importKey('raw', unb64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
async function seal(key, label, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const result = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(label) },
    await aes(key),
    bytes,
  );
  return b64(join(iv, new Uint8Array(result)));
}
async function open(key, label, blob) {
  const data = unb64(blob);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: data.slice(0, 12), additionalData: utf8.encode(label) },
      await aes(key),
      data.slice(12),
    ),
  );
}
const pack = (key, label, o) => seal(key, label, utf8.encode(JSON.stringify(o)));
const unpack = async (key, label, s) => JSON.parse(text.decode(await open(key, label, s)));
async function digest(data) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}
function sizeOK(n) {
  if (!Number.isInteger(n) || n < 1 || n > 64 * 1024 * 1024)
    throw Error('文件大小须在 1 B 到 64 MiB 之间');
}

export class Link {
  constructor(cfg, notify) {
    if (!crypto.subtle) throw Error('请使用受信任的 HTTPS 页面');
    const url = new URL(cfg.url);
    if (
      cfg.v !== 'a1' ||
      cfg.kind !== 'remote' ||
      !cfg.peers ||
      !cfg.password ||
      url.host !== location.host ||
      url.pathname !== '/ws' ||
      (url.protocol !== 'wss:' && !['localhost', '127.0.0.1'].includes(url.hostname))
    )
      throw Error('请选择本服务签发的手机或 Web 遥控配置');
    this.cfg = cfg;
    this.notify = notify;
    this.pending = new Map();
  }
  connect() {
    return new Promise((resolve, reject) => {
      const ws = (this.ws = new WebSocket(this.cfg.url));
      this.ready = false;
      ws.onopen = () => ws.send(JSON.stringify({ name: this.cfg.name, password: this.cfg.password }));
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.ready === this.cfg.name) {
          this.ready = true;
          this.notify(true);
          resolve();
          return;
        }
        const cb = this.pending.get(m.id);
        if (!cb) return;
        this.pending.delete(m.id);
        if (m.error) cb.reject(Error(m.error));
        else cb.resolve(m.data);
      };
      ws.onclose = (e) => {
        if (ws !== this.ws) return;
        this.ready = false;
        const err = Error(
          e.code === 4003 ? '配对失败，请重新选择配置' : '连接已断开。先查看历史再重试任务。',
        );
        this.pending.forEach((p) => p.reject(err));
        this.pending.clear();
        reject(err);
        this.notify(false);
        if (!this.closed && e.code !== 4003)
          this.timer = setTimeout(() => this.connect().catch(() => {}), 4000);
      };
    });
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }
  request(op, fields = {}, rid = id()) {
    if (!this.ready) return Promise.reject(Error('尚未连接'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(Error('请求超时，请查看任务状态'));
      }, 45000);
      this.pending.set(rid, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ op, id: rid, ...fields }));
    });
  }
  async peer(to, action, args = {}) {
    const rid = id(),
      key = this.cfg.peers[to],
      label = ['a1', this.cfg.name, to, rid].join('|');
    if (!key) throw Error('未配对的设备');
    const data = await pack(key, label, { action, args, time: Math.floor(Date.now() / 1000) });
    const raw = await this.request('peer', { to, data }, rid);
    const result = await unpack(key, label + '|reply', raw);
    if (result.error) throw Error(result.error);
    return result.value;
  }
  async send(to, name, bytes, progress = () => {}) {
    sizeOK(bytes.length);
    const meta = { name, size: bytes.length, sha256: await digest(bytes) };
    let r = await this.peer(to, 'file.put', meta);
    while (r.offset < bytes.length) {
      const n = r.offset;
      r = await this.peer(to, 'file.put', { ...meta, offset: n, data: b64(bytes.slice(n, n + chunk)) });
      if (r.offset !== Math.min(n + chunk, bytes.length)) throw Error('接收进度异常');
      progress(r.offset / bytes.length);
    }
    if (r.receipt?.sha256 !== meta.sha256) throw Error('校验不匹配');
    return r.receipt;
  }
  library(op, args = {}) {
    return this.request('library.' + op, { args });
  }
  async publish(name, data, progress = () => {}) {
    sizeOK(data.length);
    const fid = id(),
      key = this.cfg.library,
      meta = { name, size: data.length, sha256: await digest(data) };
    const count = Math.ceil(data.length / chunk);
    await this.library('begin', { id: fid, count, data: await pack(key, fid, meta) });
    try {
      for (let i = 0; i < count; i++) {
        const bytes = data.slice(i * chunk, (i + 1) * chunk);
        await this.library('put', { id: fid, index: i, data: await seal(key, fid + ':' + i, bytes) });
        progress((i + 1) / count);
      }
      return await this.library('finish', { id: fid });
    } catch (e) {
      await this.library('delete', { id: fid }).catch(() => {});
      throw e;
    }
  }
  async listShared() {
    return Promise.all(
      (await this.library('list')).map(async (row) => ({
        ...(await unpack(this.cfg.library, row.id, row.data)),
        id: row.id,
        owner: row.owner,
      })),
    );
  }
  async read(file, device = null) {
    const meta = device ? await this.peer(device, 'file.export', { name: file.name }) : file;
    sizeOK(meta.size);
    const data = new Uint8Array(meta.size);
    for (let i = 0; i * chunk < meta.size; i++) {
      let block;
      if (device)
        block = unb64(
          (await this.peer(device, 'file.export', { name: file.name, offset: i * chunk })).data,
        );
      else
        block = await open(
          this.cfg.library,
          file.id + ':' + i,
          (await this.library('get', { id: file.id, index: i })).data,
        );
      if (block.length !== Math.min(chunk, meta.size - i * chunk)) throw Error('文件分块不完整');
      data.set(block, i * chunk);
    }
    if ((await digest(data)) !== meta.sha256) throw Error('文件校验失败');
    return data;
  }
}

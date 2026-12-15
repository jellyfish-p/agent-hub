import { API, CHUNK, MAX_FILE, b64, digest, id, open, pack, seal, unb64, unpack } from './index.js';

export type Profile = {
  name: string;
  peers: Record<string, string>;
  library: string;
};
type Metadata = { name: string; size: number; sha256: string };
export type Receipt = Metadata & { id: string; path: string; image: boolean };
export type SharedFile = Metadata & { id: string; owner: string };
type Manifest = { id: string; owner: string; data: string };
type Progress = (fraction: number) => void;
export type Request = (op: string, fields?: Record<string, unknown>, rid?: string) => Promise<any>;

function checkSize(size: number) {
  if (!Number.isInteger(size) || size < 1 || size > MAX_FILE)
    throw Error('File size must be 1 byte to 64 MiB');
}

async function metadata(name: string, bytes: Uint8Array): Promise<Metadata> {
  checkSize(bytes.length);
  return { name, size: bytes.length, sha256: await digest(bytes) };
}

export async function download(meta: Metadata, getChunk: (index: number) => Promise<Uint8Array>) {
  checkSize(meta.size);
  const data = new Uint8Array(meta.size);
  for (let index = 0; index * CHUNK < meta.size; index++) {
    const block = await getChunk(index);
    if (block.length !== Math.min(CHUNK, meta.size - index * CHUNK))
      throw Error('Incomplete file chunk');
    data.set(block, index * CHUNK);
  }
  if ((await digest(data)) !== meta.sha256) throw Error('File SHA-256 mismatch');
  return data;
}

class PeerError extends Error {}
export class UnknownOperation extends Error {
  constructor(
    readonly operation_id: string,
    readonly action?: string,
  ) {
    super('结果未知，请先查验操作 ' + (action ? action + ' ' : '') + operation_id);
  }
}

/** Shared controller for browser and MCP. The transport owns timeouts and reconnects. */
export class Remote {
  constructor(
    readonly cfg: Profile,
    readonly request: Request,
  ) {}

  async peer<T = any>(to: string, action: string, args: object = {}): Promise<T> {
    const rid = id();
    const key = this.cfg.peers[to];
    if (!Object.hasOwn(this.cfg.peers, to) || !key) throw Error('Unpaired device');
    const label = [API, this.cfg.name, to, rid].join('|');
    const data = await pack(key, label, { action, args, time: Math.floor(Date.now() / 1000) });
    if (data.length > 1000000) throw new PeerError('Request too large. Use chunked transfer');
    const raw = await this.request('peer', { to, data }, rid);
    const result = await unpack<{ value: T; error?: string }>(key, label + '|reply', raw);
    if (result.error) throw new PeerError(result.error);
    return result.value;
  }

  // Transport failures are ambiguous. Look up the original request, never reissue it.
  async mutate<T = unknown>(to: string, action: string, args: object = {}): Promise<T> {
    const params = { operation_id: id(), ...args };
    let receipt;
    try {
      // Older targets accept control.call but cannot enforce the native development opt-in.
      const envelope =
        action === 'agent.start' || action === 'agent.steer' ? 'control.codex' : 'control.call';
      receipt =
        'binding_id' in params && /^(agent|job)\./.test(action)
          ? await this.peer(to, envelope, { ...params, method: action })
          : await this.peer(to, action === 'agent.steer' ? 'control.steer' : action, params);
    } catch (err) {
      if (err instanceof PeerError) throw err;
      receipt = await this.peer(to, 'control.operation.get', {
        action,
        operation_id: params.operation_id,
      }).catch(() => null);
    }
    if (
      !receipt ||
      receipt.operation_id !== params.operation_id ||
      ['interrupted', 'unknown', 'processing'].includes(receipt.status)
    )
      throw new UnknownOperation(params.operation_id, action);
    if (receipt.error) throw new PeerError(receipt.error);
    return receipt;
  }

  async send(to: string, name: string, bytes: Uint8Array, progress?: Progress): Promise<Receipt> {
    type Ack = { offset: number; receipt?: Receipt };
    const meta = await metadata(name, bytes);
    let r = await this.peer<Ack>(to, 'file.put', meta);
    if (
      !Number.isInteger(r.offset) ||
      r.offset < 0 ||
      r.offset > bytes.length ||
      (r.offset < bytes.length && r.offset % CHUNK !== 0)
    )
      throw Error('Invalid file offset');
    while (r.offset < bytes.length) {
      const offset = r.offset;
      const data = b64(bytes.subarray(offset, offset + CHUNK));
      r = await this.peer<Ack>(to, 'file.put', { ...meta, offset, data });
      if (r.offset !== Math.min(offset + CHUNK, bytes.length))
        throw Error('Missing chunk acknowledgment');
      progress?.(r.offset / bytes.length);
    }
    if (
      r.receipt?.sha256 !== meta.sha256 ||
      r.receipt.size !== meta.size ||
      r.receipt.name !== name ||
      !/^[a-f0-9]{32}$/.test(r.receipt.id)
    )
      throw Error('Wrong file receipt');
    return r.receipt;
  }

  private async readFile(to: string, file: { name: string } | { id: string }) {
    const action = 'name' in file ? 'file.export' : 'file.temp';
    const meta = await this.peer<Metadata & { id?: string }>(to, action, file);
    if ('name' in file ? meta.name !== file.name : meta.id !== file.id)
      throw Error('Wrong file metadata');
    const data = await download(meta, async (i) => {
      const block = await this.peer<{ data: string }>(to, action, { ...file, offset: i * CHUNK });
      return unb64(block.data);
    });
    return { name: meta.name, data };
  }

  async fetch(to: string, name: string) {
    return (await this.readFile(to, { name })).data;
  }

  fetchTemp(to: string, id: string) {
    return this.readFile(to, { id });
  }

  library<T = any>(op: string, args: object = {}): Promise<T> {
    return this.request('library.' + op, { args });
  }

  async publish(name: string, data: Uint8Array, progress?: Progress) {
    const meta = await metadata(name, data);
    const fid = id();
    const key = this.cfg.library;
    const count = Math.ceil(data.length / CHUNK);
    await this.library('begin', { id: fid, count, data: await pack(key, fid, meta) });
    try {
      for (let index = 0; index < count; index++) {
        const bytes = data.subarray(index * CHUNK, (index + 1) * CHUNK);
        await this.library('put', { id: fid, index, data: await seal(key, fid + ':' + index, bytes) });
        progress?.((index + 1) / count);
      }
      await this.library('finish', { id: fid });
      return { id: fid, ...meta };
    } catch (error) {
      await this.library('delete', { id: fid }).catch(() => {});
      throw error;
    }
  }

  async listShared(): Promise<SharedFile[]> {
    const items = await this.library<Manifest[]>('list');
    return Promise.all(
      items.map(async (item) => ({
        ...(await unpack<Metadata>(this.cfg.library, item.id, item.data)),
        id: item.id,
        owner: item.owner,
      })),
    );
  }

  async readShared(fid: string) {
    const meta = (await this.listShared()).find((item) => item.id === fid);
    if (!meta) throw Error('Shared file not found');
    const data = await download(meta, async (index) => {
      const block = await this.library<{ data: string }>('get', { id: fid, index });
      return open(this.cfg.library, fid + ':' + index, block.data);
    });
    return { name: meta.name, data };
  }
}

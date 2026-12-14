import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { CHUNK, MAX_FILE } from '../protocol/index.js';
import type { Receipt } from '../protocol/remote.js';
import { atomic, check, directory, load, sha, validId } from './common.js';

export function filename(name: unknown): string {
  check(
    typeof name === 'string' &&
      name &&
      Buffer.byteLength(name) <= 160 &&
      name !== '.' &&
      name !== '..' &&
      // eslint-disable-next-line no-control-regex -- Reject ASCII control characters in filenames.
      !/[/\\:\x00-\x1f\x7f]/.test(name),
    'Invalid filename',
  );
  return name;
}

function regular(path: string, offset?: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() && stat.size > 0 && stat.size <= MAX_FILE,
      'Expected regular file of 1 byte to 64 MiB',
    );
    const start = offset ?? 0;
    check(Number.isSafeInteger(start) && start >= 0 && start < stat.size, 'Invalid offset');
    const data = Buffer.allocUnsafe(
      offset === undefined ? stat.size : Math.min(CHUNK, stat.size - start),
    );
    let n = 0;
    while (n < data.length) {
      const got = readSync(fd, data, n, data.length - n, start + n);
      check(got, 'File changed while reading');
      n += got;
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

export const bounded = (path: string) => regular(path);

export async function inspect(data: Buffer) {
  check(data.length > 0 && data.length <= 20 * 1024 ** 2, 'Image must be between 1 byte and 20 MiB');
  const { default: sharp } = await import('sharp');
  const img = sharp(data, { limitInputPixels: 40_000_000, failOn: 'warning' });
  const { format, pages } = await img.metadata();
  check(
    ['png', 'jpeg', 'webp'].includes(format) && (pages ?? 1) === 1,
    'Use a static PNG, JPEG or WebP',
  );
  // Fully decode before accepting a receipt, retaining the original uploaded bytes.
  await img.stats();
  return { format, size: data.length, sha256: sha(data) };
}

type Upload = { name: string; size: number; sha256: string; offset?: number; data?: string };

function transferId(sha256: string, name: string) {
  return sha(sha256 + ':' + name).slice(0, 32);
}

export class Files {
  readonly root: string;
  readonly outbox: string;
  private finalizing = new Set<string>();
  constructor(state: string, project: string) {
    this.root = directory(join(state, 'temp'));
    this.outbox = join(project, '.agent-outbox');
    check(!lstatSync(this.outbox, { throwIfNoEntry: false })?.isSymbolicLink(), 'Invalid outbox');
  }
  listing() {
    const temp = readdirSync(this.root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^[a-f0-9]{32}$/.test(d.name))
      .map((d) => join(this.root, d.name, 'receipt.json'))
      .flatMap((file) => {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        return stat?.isFile() ? [{ file, time: stat.mtimeMs }] : [];
      })
      .sort((a, b) => b.time - a.time)
      .slice(0, 150)
      .map((x) => load(x.file));
    const outbox = lstatSync(this.outbox, { throwIfNoEntry: false })?.isDirectory()
      ? readdirSync(this.outbox, { withFileTypes: true })
          .filter((f) => f.isFile() && !f.name.startsWith('.'))
          .slice(0, 150)
          .map((f) => ({ name: f.name, size: lstatSync(join(this.outbox, f.name)).size }))
      : [];
    return { temp, outbox, export_dir: this.outbox };
  }
  private metadata(fid: string): Receipt {
    const d = join(this.root, validId(fid));
    check(
      lstatSync(this.root).isDirectory() &&
        lstatSync(d).isDirectory() &&
        lstatSync(join(d, 'content')).isDirectory(),
      'Invalid transfer folder',
    );
    const r: Receipt = JSON.parse(bounded(join(d, 'receipt.json')).toString('utf8'));
    const path = join(d, 'content', filename(r.name));
    check(r.id === fid && transferId(r.sha256, r.name) === fid, 'Invalid transfer receipt');
    return { ...r, path };
  }
  receipt(fid: string): Receipt {
    const r = this.metadata(fid);
    const bytes = bounded(r.path);
    check(bytes.length === r.size && sha(bytes) === r.sha256, 'Attachment SHA-256 mismatch');
    return r;
  }
  exportTemp(id: string, offset?: number) {
    // Verify the whole file once, then read only the requested block. The receiver
    // verifies the assembled bytes against this digest before forwarding them.
    if (offset === undefined) {
      const { name, size, sha256 } = this.receipt(id);
      return { id, name, size, sha256 };
    }
    const { path, size } = this.metadata(id);
    check(Number.isSafeInteger(offset) && offset < size && offset % CHUNK === 0, 'Invalid offset');
    return { data: regular(path, offset).toString('base64') };
  }
  async put({ name, size, sha256, offset, data }: Upload) {
    filename(name);
    check(
      Number.isInteger(size) &&
        size > 0 &&
        size <= MAX_FILE &&
        typeof sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(sha256),
      'Invalid file metadata',
    );
    const fid = transferId(sha256, name);
    const d = directory(join(this.root, fid));
    const target = directory(join(d, 'content'));
    check(!this.finalizing.has(fid), 'Finishing upload. Retry shortly.');
    const receiptFile = join(d, 'receipt.json');
    if (existsSync(receiptFile)) {
      const receipt = this.receipt(fid);
      check(receipt.size === size, 'File size mismatch');
      return { offset: size, receipt };
    }
    const part = join(d, 'upload.part');
    const existing = lstatSync(part, { throwIfNoEntry: false });
    check(!existing || existing.isFile(), 'Invalid upload');
    let current = existing?.size ?? 0;
    if (current >= size || current % CHUNK) {
      unlinkSync(part);
      current = 0;
    }
    if (data == null) return { offset: current };
    check(typeof data === 'string', 'Invalid block');
    const bytes = Buffer.from(data, 'base64');
    check(
      current === offset &&
        bytes.length === Math.min(CHUNK, size - current) &&
        bytes.toString('base64') === data,
      'Wrong offset or truncated file',
    );
    const fd = openSync(
      part,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, bytes);
      current += bytes.length;
      if (current === size) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (current !== size) return { offset: current };
    this.finalizing.add(fid);
    try {
      const raw = bounded(part);
      check(sha(raw) === sha256, 'File SHA-256 mismatch');
      const image = /\.(png|jpe?g|webp)$/i.test(name);
      if (image) await inspect(raw);
      const path = join(target, name);
      const receipt = { id: fid, name, size, sha256, path, image };
      renameSync(part, path);
      atomic(receiptFile, receipt);
      return { offset: size, receipt };
    } finally {
      this.finalizing.delete(fid);
    }
  }
  export({ name, offset }: { name: string; offset?: number }) {
    const path = join(this.outbox, filename(name));
    check(
      !name.startsWith('.') && lstatSync(this.outbox, { throwIfNoEntry: false })?.isDirectory(),
      'Only published files in .agent-outbox are accessible',
    );
    const data = regular(path, offset);
    return offset === undefined
      ? { name, size: data.length, sha256: sha(data) }
      : { data: data.toString('base64') };
  }
}

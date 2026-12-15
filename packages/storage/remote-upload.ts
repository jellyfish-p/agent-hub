import { isUtf8 } from 'node:buffer';
import { CHUNK, MAX_FILE } from '../protocol/index.js';
import { check, sha, validId } from './common.js';
import { number, type FileBinding, type FileArgs } from './remote-path.js';
import { writable } from './remote-write.js';

type Upload = {
  binding: string;
  bytes: Buffer;
  offset: number;
  timer: NodeJS.Timeout;
};

// Staging is transient and has no target path or approval. Only the completed
// text can be consumed, once, by a normal version-checked write operation.
export class Uploads {
  private parts = new Map<string, Upload>();
  private allocated = 0;

  private discard(key: string) {
    const upload = this.parts.get(key);
    if (!upload) return;
    this.parts.delete(key);
    this.allocated -= upload.bytes.length;
    clearTimeout(upload.timer);
  }

  put(binding: FileBinding, args: FileArgs) {
    writable(binding);
    const size = number(args.size, 1, MAX_FILE);
    const digest = args.sha256;
    check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), 'Invalid SHA-256');
    const transfer = args.transfer_id === undefined ? '' : validId(args.transfer_id);
    const key = sha(JSON.stringify([binding.binding_id, size, digest, transfer])).slice(0, 32);
    let upload = this.parts.get(key);
    const ack = (offset: number) => ({ offset, ...(offset === size && { upload_id: key }) });
    if (args.data === undefined) return ack(upload?.offset ?? 0);
    try {
      const offset = number(args.offset, 0, size - 1);
      check(offset % CHUNK === 0 && typeof args.data === 'string', 'Invalid block');
      const block = Buffer.from(args.data, 'base64');
      check(
        block.length === Math.min(CHUNK, size - offset) && block.toString('base64') === args.data,
        'Invalid chunk length or encoding',
      );
      if (!upload) {
        check(offset === 0, 'Missing first chunk');
        check(this.allocated + size <= MAX_FILE && this.parts.size < 64, 'Staging full');
        const bytes = Buffer.alloc(size);
        const timer = setTimeout(() => this.discard(key), 5 * 60 * 1000).unref();
        upload = { binding: binding.binding_id, bytes, offset: 0, timer };
        this.parts.set(key, upload);
        this.allocated += size;
      }
      const next = offset + block.length;
      if (offset < upload.offset) {
        check(block.equals(upload.bytes.subarray(offset, next)), 'Conflicting duplicate chunk');
        return ack(next);
      }
      check(upload.offset === offset, 'Out-of-order chunk');
      block.copy(upload.bytes, offset);
      upload.offset = next;
      upload.timer.refresh();
      if (next === size) {
        check(sha(upload.bytes) === digest, 'Upload SHA-256 mismatch');
        check(isUtf8(upload.bytes) && !upload.bytes.includes(0), 'Expected UTF-8 text');
      }
      return ack(next);
    } catch (error) {
      this.discard(key);
      throw error;
    }
  }

  consume(binding: FileBinding, id: unknown) {
    const key = validId(id);
    const upload = this.parts.get(key);
    check(
      upload && upload.binding === binding.binding_id && upload.offset === upload.bytes.length,
      'Incomplete or expired upload',
    );
    this.discard(key);
    return upload.bytes.toString();
  }
}

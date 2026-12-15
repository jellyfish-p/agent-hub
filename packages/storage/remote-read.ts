import { isUtf8 } from 'node:buffer';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { CHUNK, MAX_FILE } from '../protocol/index.js';
import { check, sha } from './common.js';
import { inspect } from './files.js';
import { filePath, number, page, type FileArgs, type FileBinding } from './remote-path.js';

export function regularFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size <= MAX_FILE, 'Expected regular file up to 64 MiB');
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let n = 0; n < bytes.length;) {
      const read = readSync(fd, bytes, n, bytes.length - n, n);
      check(read, 'version_conflict');
      n += read;
    }
    const after = fstatSync(fd);
    check(
      stat.size === after.size && stat.ctimeMs === after.ctimeMs && stat.mtimeMs === after.mtimeMs,
      'version_conflict',
    );
    return { bytes, mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

function imageType(path: string, bytes: Buffer) {
  const name = /\.(png|jpe?g|webp)$/i.exec(path)?.[1].toLowerCase().replace('jpg', 'jpeg');
  const type =
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      ? 'png'
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        ? 'jpeg'
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
          ? 'webp'
          : undefined;
  check(!name || type === name, 'Invalid image type');
  return type;
}

export async function readFilePage(binding: FileBinding, args: FileArgs) {
  const path = filePath(binding, args.path);
  const { bytes } = regularFile(path);
  const meta = { path, size: bytes.length, sha256: sha(bytes) };
  check(args.expected_sha256 === undefined || args.expected_sha256 === meta.sha256, 'version_conflict');
  const image = imageType(path, bytes);
  if (image) {
    const oversized = bytes.length > 4 * 1024 * 1024;
    if (args.offset === undefined) {
      if (!oversized) check((await inspect(bytes)).format === image, 'Invalid image type');
      return { ...meta, image, ...(oversized && { oversized: true }) };
    }
    check(
      !oversized && args.expected_sha256 === meta.sha256,
      'Missing image version or oversized image',
    );
    const offset = number(args.offset, 0, bytes.length - 1);
    check(offset % CHUNK === 0, 'Invalid image offset');
    return { ...meta, image, data: bytes.subarray(offset, offset + CHUNK).toString('base64') };
  }
  check(
    args.offset === undefined && isUtf8(bytes) && !bytes.includes(0),
    'Expected UTF-8 text or image',
  );
  const line = args.cursor === undefined ? number(args.line ?? 1, 1) : 1;
  const limit = number(args.limit ?? Number.MAX_SAFE_INTEGER, 1);
  let start = number(args.cursor ?? 0, 0, bytes.length);
  let end = bytes.length;
  let total_lines = 0;
  let count = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 10) continue;
    total_lines++;
    if (total_lines < line) start = i + 1;
    else if (i >= start && ++count === limit) end = i + 1;
  }
  if (bytes.length && bytes[bytes.length - 1] !== 10) total_lines++;
  check(line <= Math.max(1, total_lines), 'Line outside file');
  return { ...meta, total_lines, ...page(bytes, start, end) };
}

import { isUtf8 } from 'node:buffer';
import { readdirSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { check } from './common.js';
import { regularFile } from './remote-read.js';

const { cwd, target, glob, pattern, maxBuffer } = workerData;
const grep = pattern ? new RegExp(pattern, 'u') : null;
let output = '';
let bytes = 0;

function emit(line: string) {
  bytes += Buffer.byteLength(line) + 1;
  check(bytes <= maxBuffer, 'Too many matches. Narrow the query');
  output += line + '\n';
}

function match(path: string) {
  if (glob && !matchesGlob(path, glob.includes('/') ? glob : '**/' + glob)) return;
  if (!grep) return emit(path);
  const { bytes } = regularFile(join(cwd, path));
  if (!isUtf8(bytes) || bytes.includes(0)) return;
  let line = 1;
  for (let i = 0; i < bytes.length; line++) {
    const newline = bytes.indexOf(10, i);
    const text = bytes.toString('utf8', i, newline === -1 ? bytes.length : newline);
    if (grep.test(text)) emit(path + ':' + line + ':' + text);
    if (newline === -1) break;
    i = newline + 1;
  }
}

function walk(dir: string) {
  const entries = readdirSync(join(cwd, dir), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.isFile()) match(path);
  }
}

if (target === '.') walk('');
else match(target);
parentPort!.postMessage(output);

import { createConnection, createServer, type Socket } from 'node:net';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { errorText } from '../storage/common.js';

// One newline-delimited JSON request per local socket. A private directory
// avoids both cross-user access and the Unix socket path limit on long projects.
function receive(socket: Socket, handle: (msg: any) => void) {
  let raw = '';
  socket.setEncoding('utf8');
  socket.setTimeout(35000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk) => {
    raw += chunk;
    if (raw.length > 1024 * 1024) return socket.destroy();
    const end = raw.indexOf('\n');
    if (end === -1) return;
    socket.removeAllListeners('data');
    try {
      handle(JSON.parse(raw.slice(0, end)));
    } catch {
      socket.destroy();
    }
  });
}

export async function listen(handle: (msg: any) => Promise<unknown>) {
  const dir = mkdtempSync('/tmp/agent-hub-');
  const path = join(dir, 'runner.sock');
  const server = createServer((socket) => {
    receive(socket, (msg) => {
      void handle(msg).then(
        (value) => socket.end(JSON.stringify({ value }) + '\n'),
        (err) => socket.end(JSON.stringify({ error: errorText(err) }) + '\n'),
      );
    });
  });
  server.listen(path);
  await once(server, 'listening');
  return {
    path,
    close() {
      server.close(() => rmdirSync(dir));
    },
  };
}

export function contact(path: string, request: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path, () => socket.write(JSON.stringify(request) + '\n'));
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('Runner disconnected. Check the job before retrying.')));
    receive(socket, (msg) => {
      socket.end();
      if (msg.error) reject(new Error(msg.error));
      else resolve(msg.value);
    });
  });
}

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { API } from '../dist/packages/protocol/index.js';
import { connect } from '../dist/packages/transport/socket.js';
import { hostSystem, systemLabel } from '../dist/packages/transport/system.js';

test('device labels use product versions, not kernel versions', () => {
  assert.equal(systemLabel('darwin', '25.0.0', '26.1.2\n'), 'macOS 26');
  assert.equal(systemLabel('darwin', '19.0.0', '10.15.7'), 'macOS 10.15');
  assert.equal(systemLabel('darwin', '25.0.0', ''), 'macOS');
  assert.equal(systemLabel('win32', '10.0.19045', ''), 'Windows 10');
  assert.equal(systemLabel('win32', '10.0.22000', ''), 'Windows 11');
  assert.equal(
    systemLabel('win32', '10.0.26100', 'Windows Server 2025 Standard'),
    'Windows Server 2025',
  );
  assert.equal(systemLabel('win32', '', ''), 'Windows');
  const ubuntu = 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\n';
  assert.equal(systemLabel('linux', '6.8', ubuntu), 'Ubuntu 24.04');
  assert.equal(systemLabel('linux', '6.8', "PRETTY_NAME='Arch Linux'\n"), 'Arch Linux');
  assert.equal(systemLabel('linux', '6.8', 'NAME=Alpine Linux\nVERSION_ID=3.20'), 'Alpine Linux 3.20');
  assert.equal(systemLabel('linux', '6.8', 'NAME=' + 'a'.repeat(49)), 'Linux');
  assert.equal(systemLabel('linux', '6.8', ''), 'Linux');
});

test('only serving hosts report their system to the relay', { timeout: 5000 }, async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  await once(server, 'listening');
  const hellos = [];
  server.on('connection', (socket) => {
    socket.once('message', (data) => {
      const hello = JSON.parse(data.toString());
      hellos.push(hello);
      socket.send(JSON.stringify({ ready: hello.name }));
    });
  });
  const profile = {
    v: API,
    name: 'test-device',
    password: 'test',
    url: 'ws://127.0.0.1:' + server.address().port + '/ws',
  };
  for (const serve of [false, true, true]) {
    const socket = await connect(profile, serve, () => {});
    socket.close();
  }
  assert(!('os' in hellos[0]));
  assert.equal(hellos[1].os, hostSystem());
  assert(hellos[1].os.length);
  assert.equal(hellos[2].os, hellos[1].os);
});

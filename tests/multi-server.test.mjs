import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { profile } from '../dist/packages/transport/profile.js';
import { Controller } from '../dist/packages/transport/socket.js';

async function stop(child) {
  if (child?.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, 'exit');
  }
}

async function until(label, check) {
  const deadline = Date.now() + 15000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + label);
}

test(
  'one client serves independent relays with identical device and command names',
  { timeout: 60000 },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'hub-relays-')));
    const cli = resolve('dist/apps/client/cli.js');
    const env = { HOME: home, PATH: home, SHELL: '/bin/sh' };
    const run = (...args) =>
      execFileSync(process.execPath, [cli, ...args], {
        env,
        cwd: home,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 10000,
      });
    const query = (name, ...args) => JSON.parse(run('query', '--server', name, ...args));
    const history = (name) => query(name, 'job.list', 'desk').map((job) => job.id);

    // Shadow the absolute fallback paths for installed tools and disable the local Ollama API probe.
    for (const name of ['codex', 'claude', 'agy', 'gemini', 'opencode', 'ollama'])
      writeFileSync(join(home, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const client = (...args) =>
      spawn(
        process.execPath,
        ['--import=data:text/javascript,globalThis.fetch=undefined', cli, 'client', ...args],
        { env, cwd: home, stdio: ['ignore', 'ignore', 'inherit'] },
      );
    let worker;
    const relays = [];
    t.after(async () => {
      await stop(worker);
      await Promise.all(relays.map((relay) => relay.close()));
      rmSync(home, { recursive: true, force: true });
    });

    async function add(name) {
      const reservation = createServer().listen(0, '127.0.0.1');
      await once(reservation, 'listening');
      const url = 'wss://127.0.0.1:' + reservation.address().port + '/ws';
      reservation.close();
      await once(reservation, 'close');
      const vault = join(home, name + '-vault');
      const project = join(home, name);
      mkdirSync(project);
      run('init', url, '--out', vault, '--self-signed', '--computers', 'desk', 'remote');
      const settings = [url, '--profile', join(vault, 'desk.secret.json'), '--project', project];
      run('server', 'add', name, ...settings);
      run(
        'register',
        '--server',
        name,
        'report',
        '--',
        process.execPath,
        '-e',
        `console.log('${name}', process.cwd())`,
      );

      const control = new Controller(profile(join(vault, 'remote.secret.json')));
      let proc;
      const relay = {
        settings,
        async start() {
          proc = spawn(
            resolve('bin/agent-hub-server'),
            [join(vault, 'server.secret.json'), '--library', join(home, name + '-library')],
            { stdio: ['ignore', 'pipe', 'inherit'] },
          );
          const [line] = await once(proc.stdout, 'data');
          assert.match(line.toString(), /^Listening on https:/);
        },
        async close() {
          control.close();
          await stop(proc);
        },
        async online(expected) {
          await until(`${name} online=${expected}`, async () => {
            const devices = await control.request('devices');
            return devices.find((d) => d.name === 'desk')?.online === expected;
          });
        },
        async report() {
          const { id } = await control.remote.peer('desk', 'terminal.start', { command: 'report' });
          const page = await until(name + ' report', async () => {
            const job = await control.remote.peer('desk', 'job.read', { id });
            return !['queued', 'running'].includes(job.status.state) && job;
          });
          assert.equal(page.status.state, 'done');
          assert.equal(page.output.trim(), name + ' ' + project);
          return id;
        },
      };
      relays.push(relay);
      await relay.start();
      return relay;
    }

    const east = await add('east');
    const west = await add('west');
    worker = client();
    await Promise.all(relays.map((relay) => relay.online(true)));
    const [eastJob, westJob] = await Promise.all(relays.map((relay) => relay.report()));
    assert.deepEqual(history('east'), [eastJob]);
    assert.deepEqual(history('west'), [westJob]);

    await east.close();
    assert(query('west', 'devices').some((d) => d.name === 'desk' && d.online));
    assert.deepEqual(history('west'), [westJob]);
    await east.start();
    await east.online(true);
    assert.deepEqual(history('east'), [eastJob]);

    run('server', 'remove', 'east');
    await east.online(false);
    assert.deepEqual(history('west'), [westJob]);
    run('server', 'add', 'east', ...east.settings);
    await east.online(true);
    assert.deepEqual(history('east'), [eastJob]);
    assert.deepEqual(history('west'), [westJob]);

    await stop(worker);
    await Promise.all(relays.map((relay) => relay.online(false)));
    worker = client('--server', 'west');
    await west.online(true);
    await east.online(false);
    assert.deepEqual(history('west'), [westJob]);

    // Reusing a local name for another pairing must not give it the previous host's jobs.
    run('server', 'remove', 'east');
    run('server', 'edit', 'west', ...east.settings);
    await east.online(true);
    await west.online(false);
    assert.deepEqual(history('west'), [eastJob]);

    await stop(worker);
    await east.online(false);
    worker = client();
    await east.online(true);
    await west.online(false);
    assert.deepEqual(history('west'), [eastJob]);
  },
);

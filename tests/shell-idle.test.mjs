import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node-pty';
import { shellIsIdle, watchShellIdle } from '../dist/apps/runner/shellIdle.js';

test('release requires 30 idle minutes after the last input, job or inconclusive probe', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const advance = async (minutes) => {
    for (let i = 0; i < minutes; i++) {
      t.mock.timers.tick(60_000);
      await setImmediate();
    }
  };
  let releases = 0;
  let idle = true;
  const watcher = watchShellIdle(
    1,
    'bash',
    () => releases++,
    async () => {
      if (idle === undefined) throw Error('ps failed');
      return idle;
    },
  );
  await advance(29);
  watcher.activity();
  await advance(29);
  idle = false;
  await advance(35);
  idle = undefined;
  await advance(1);
  idle = true;
  await advance(29);
  assert.equal(releases, 0);
  await advance(1);
  assert.equal(releases, 1);
  await advance(31);
  assert.equal(releases, 1);
});

test('input and disposal take precedence over a pending idle probe', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const pending = Promise.withResolvers();
  const watcher = watchShellIdle(
    1,
    'bash',
    () => assert.fail('expired'),
    () => pending.promise,
  );
  t.mock.timers.tick(30 * 60_000);
  watcher.activity();
  pending.resolve(true);
  await setImmediate();
  t.mock.timers.tick(30 * 60_000);
  watcher.dispose();
  await setImmediate();
});

test(
  'a PTY at a prompt differs from read, foreground, background and exec jobs',
  { timeout: 12_000 },
  async (t) => {
    const shell = '/bin/bash';
    const pty = spawn(shell, ['--noprofile', '--norc', '-i'], {
      name: 'xterm-256color',
      env: { HOME: '/var/empty', HISTFILE: '/dev/null', INPUTRC: '/dev/null', PATH: '/bin:/usr/bin' },
    });
    pty.onData(() => {});
    t.after(() => pty.kill());
    async function expectIdle(idle) {
      for (let attempt = 0; attempt < 40; attempt++) {
        await sleep(25);
        if ((await shellIsIdle(pty.pid, shell)) === idle) return;
      }
      assert.fail('Expected shell idle = ' + idle);
    }
    await expectIdle(true);
    pty.write('read answer\r');
    await expectIdle(false);
    pty.write('yes\r');
    await expectIdle(true);
    pty.write('sleep 15\r');
    await expectIdle(false);
    pty.write('\x03');
    await expectIdle(true);
    pty.write('sleep 15 &\r');
    await expectIdle(false);
    pty.write('kill %+\r');
    await expectIdle(true);
    pty.write('exec sleep 15\r');
    await expectIdle(false);
  },
);

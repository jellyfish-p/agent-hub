import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bindings } from '../dist/apps/client/bindings.js';
import { sha } from '../dist/packages/storage/common.js';
test('binding scope follows paired identity, real paths, opt-ins and explicit reviewer consent', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'control-config-')));
  const project = join(dir, 'code'),
    other = project + '2',
    config = join(dir, 'control.json');
  mkdirSync(project);
  mkdirSync(other);
  symlinkSync(other, join(project, 'link'));
  const cfg = { name: 'mac', url: 'relay', password: 'pair', peers: { tz: 'key', second: 'key2' } };
  const store = new Bindings(dir, project, cfg, config);
  t.after(() => {
    store.operations.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = (opts = {}, workspace = project) =>
    store.open(
      {
        orchestrator: 'tz',
        confirmed: true,
        goal: 'test',
        reviewer: 'user',
        control_mode: 'workspace',
        ...opts,
      },
      workspace,
    );
  assert.throws(() => open());
  const set = (allow_yolo = false) =>
    writeFileSync(config, JSON.stringify({ remote_control: true, allow_yolo }));
  set();
  const first = open();
  assert.deepEqual(store.get(first.binding_id, 'tz'), first);
  assert.throws(() => store.get(first.binding_id, 'second'));
  assert.throws(() => open({}, other));
  assert.throws(() => open({}, join(project, 'link')));
  assert.throws(() => open({ reviewer: 'none' }));
  const yolo = { control_mode: 'yolo', reviewer: 'none' };
  assert.throws(() => open(yolo));
  set(true);
  const key = open(yolo, other).binding_id;
  assert.equal(store.get(key).workspace, other);
  set();
  store.recheck();
  set(true);
  assert.throws(() => store.get(key));
  const fingerprint = sha('model');
  store.reviews.service = { model: 'model', provider: 'provider', fingerprint };
  assert.throws(() => open({ reviewer: 'server' }));
  const model = open({ reviewer: 'server', fingerprint });
  store.reviews.service = undefined;
  assert.throws(() => store.get(model.binding_id));
  cfg.peers.tz = 'repaired';
  assert.throws(() => store.get(first.binding_id));
});

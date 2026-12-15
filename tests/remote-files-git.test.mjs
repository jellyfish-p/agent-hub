import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteFiles } from '../dist/packages/storage/remote.js';

function repo(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-git-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: workspace, encoding: 'utf8' },
    );
  git('init', '-q', '-b', 'main');
  const files = new RemoteFiles(root);
  const binding = { binding_id: 'one', workspace, control_mode: 'workspace' };
  const query = (args) => files.query(binding, 'remote.git', args);
  const write = (name, text) => writeFileSync(join(workspace, name), text);
  return { git, workspace, query, write, root };
}

test('Git reports staged, unstaged and untracked files, literal paths and bounded UTF-8 patches', async (t) => {
  const { git, query, write, workspace } = repo(t);
  write('a', 'first\n');
  git('add', 'a');
  git('commit', '-qm', 'first');
  write('a', 'second\n');
  git('add', 'a');
  const message = '长行🧪'.repeat(39000);
  write('a', message + '\n');
  write('b', 'other');
  const status = await query({});
  assert.match(status.text, /MM a/);
  assert.match(status.text, /\?\? b/);
  const staged = await query({ mode: 'diff', staged: true, path: 'a' });
  assert.match(staged.text, /\+second/);
  const diff = { mode: 'diff', path: 'a' };
  const first = await query(diff);
  assert.ok(first.next_cursor);
  const last = await query({ ...diff, cursor: first.next_cursor });
  assert.equal(last.next_cursor, undefined);
  assert.ok((first.text + last.text).includes(message));
  assert.equal((await query({ mode: 'diff', path: ':(top)a' })).text, '');
  await assert.rejects(query({ path: '../other' }), /outside workspace/);
  symlinkSync('..', join(workspace, 'link'));
  await assert.rejects(query({ path: 'link/other' }), /outside workspace/);
});

test('Git queries suppress command helpers and refuse local conversion filters', async (t) => {
  const { git, query, write, workspace } = repo(t);
  write('a', 'first\n');
  git('add', 'a');
  write('a', 'second\n');
  git('config', 'core.fsmonitor', 'touch marker');
  git('config', 'diff.external', 'touch marker');
  await query({ mode: 'diff' });
  await query({});
  git('config', 'filter.custom.clean', 'touch marker');
  write('.gitattributes', '* filter=custom\n');
  await assert.rejects(query({}), /Git filters/);
  assert.equal(existsSync(join(workspace, 'marker')), false);
});

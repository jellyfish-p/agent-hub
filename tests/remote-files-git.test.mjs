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
import { head, headDelta, saveHeadDelta, RemoteFiles } from '../dist/packages/storage/remote.js';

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

test('per-job HEAD delta covers first commit, clean-to-clean changes, branch switches and history edits', async (t) => {
  const { root, workspace, git, query, write } = repo(t);
  const initial = await head(workspace);
  assert.deepEqual(initial, { commit: null, branch: 'main' });
  write('a', 'first\n');
  git('add', 'a');
  git('commit', '-qm', 'first');
  const first = await headDelta(workspace, initial);
  assert.match(first.text, /a\s+\|/);
  assert.equal(first.limitation, undefined);
  assert.equal((await query({})).text, '');
  write('a', 'second\n');
  git('commit', '-qam', 'second');
  const job_id = 'f'.repeat(32);
  const summary = await saveHeadDelta(root, job_id, workspace, first.after);
  assert.equal(summary.limitation, undefined);
  assert.equal(summary.text, undefined);
  assert.equal((await query({})).text, '');
  assert.match((await query({ mode: 'committed', job_id })).text, /1 insertion/);
  git('switch', '-qc', 'other', first.after.commit);
  const next = await headDelta(workspace, summary.after);
  assert.match(next.limitation, /Branch changed/);
  assert.match(next.limitation, /rewritten history/);
  assert.match((await query({ mode: 'committed', job_id, path: 'a' })).text, /\+second/);
  assert.match((await headDelta(root, initial)).limitation, /unavailable/);
});

test('Git returns workspace-relative names even for a nested project and addresses tracked symlinks by name', async (t) => {
  const { root, workspace, git, write } = repo(t);
  mkdirSync(join(workspace, 'sub'));
  write('other', 'outside\n');
  write('sub/example', 'target\n');
  symlinkSync('example', join(workspace, 'sub', 'link'));
  git('add', '.');
  git('config', 'status.relativePaths', 'false');
  const binding = { binding_id: 'one', workspace: join(workspace, 'sub'), control_mode: 'workspace' };
  const files = new RemoteFiles(root);
  const args = { mode: 'diff', staged: true };
  const status = await files.query(binding, 'remote.git', {});
  assert.equal(status.text, 'A  example\nA  link\n');
  const diff = await files.query(binding, 'remote.git', { ...args, path: 'link' });
  assert.match(diff.text, /\+example/);
  assert.doesNotMatch(diff.text, /target/);
});

test('Git rejects unrelated repository redirects and accepts genuine linked worktrees', async (t) => {
  const { root, workspace, git, write, query } = repo(t);
  write('private', 'repository content');
  git('add', 'private');
  git('commit', '-qm', 'first');
  const other = join(root, 'other');
  mkdirSync(other);
  const files = new RemoteFiles(root);
  const binding = { binding_id: 'one', workspace: other, control_mode: 'read-only' };
  const marker = join(other, '.git');
  symlinkSync(join(workspace, '.git'), marker);
  const redirect = () => files.query(binding, 'remote.git', { mode: 'diff' });
  await assert.rejects(redirect(), /Git metadata/);
  assert.ok((await head(other)).error);
  rmSync(marker);
  writeFileSync(marker, 'gitdir: ../project/.git\n');
  await assert.rejects(redirect(), /Git metadata/);
  rmSync(marker);
  git('worktree', 'add', '-qb', 'linked', other);
  writeFileSync(join(other, 'private'), 'changed');
  assert.match((await redirect()).text, /\+changed/);
  assert.equal((await head(other)).branch, 'linked');
  git('config', 'core.worktree', other);
  await assert.rejects(query({}), /Git metadata/);
});

test('spaces, double quotes and long filenames round-trip from status into a staged diff', async (t) => {
  const { workspace, git, write, query } = repo(t);
  const before = await head(workspace);
  const path = 'Folder ' + 'a'.repeat(150) + ' "file".ts';
  write(path, 'test file\n');
  const untracked = await query({});
  assert.equal(untracked.text, '?? ' + path + '\n');
  git('add', '--', path);
  const staged = await query({});
  const reported = staged.text.slice(3, -1);
  assert.equal(reported, path);
  const diff = await query({ mode: 'diff', staged: true, path: reported });
  assert.match(diff.text, /\+test file/);
  git('commit', '-qm', 'first');
  const delta = await headDelta(workspace, before);
  assert.ok(delta.text.includes('a'.repeat(150)));
});

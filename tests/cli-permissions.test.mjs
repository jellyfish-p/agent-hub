import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cliModes, cliPermissionArgs } from '../dist/packages/agents/cliPermissions.js';
import { runAgent } from '../dist/packages/agents/index.js';

test('Gemini and OpenCode expose only supported headless permission modes', () => {
  const help = `--approval-mode     Set the approval mode
                    [choices: "default", "auto_edit", "yolo", "plan"]
  --policy Additional policies`;
  assert.deepEqual(cliModes('gemini', help), ['default', 'auto_edit', 'yolo']);
  assert.deepEqual(cliModes('gemini', '--approval-mode default auto_edit\n--yolo'), [
    'default',
    'auto_edit',
  ]);
  assert.deepEqual(cliModes('gemini', '--yolo'), []);
  assert.deepEqual(cliModes('opencode', '--format json\n  --auto    Auto-approve permissions'), [
    'default',
    'auto',
  ]);
  assert.deepEqual(cliModes('opencode', '--agent --auto-update'), []);
  assert.deepEqual(cliModes('ollama', '--auto'), []);
  for (const agent of ['opencode', 'gemini']) {
    assert.deepEqual(cliPermissionArgs({ agent }), []);
    for (const permission of ['plan', '--auto', 'full', 'ask', '']) {
      assert.throws(() => cliPermissionArgs({ agent, permission }), /Unsupported/);
    }
  }
});

test('Gemini and OpenCode apply per-task permissions on resume without persisting the choice', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-cli-permissions-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const executable = join(cwd, 'cli');
  writeFileSync(
    executable,
    `#!/usr/bin/env node
    const args = process.argv.slice(2);
    require('node:fs').readFileSync(0);
    const text = JSON.stringify(args);
    console.log(JSON.stringify(args[0] === 'run' ? { type: 'text', part: { text } } : { response: text }));
  `,
    { mode: 0o700 },
  );
  const hooks = { signal: AbortSignal.timeout(10000), emit() {}, started() {}, publish() {} };
  const argsFor = async (agent, permission) => {
    const { answer } = await runAgent(
      {
        agent,
        permission,
        executable,
        cwd,
        session: 'previous',
        model: 'sample',
        prompt: 'task',
        images: [],
      },
      hooks,
    );
    return JSON.parse(answer);
  };
  for (const mode of ['auto_edit', 'yolo', 'default']) {
    const args = await argsFor('gemini', mode);
    assert(args.includes('--resume'));
    assert.equal(args[args.indexOf('--approval-mode') + 1], mode);
  }
  assert(!(await argsFor('gemini')).includes('--approval-mode'));
  const auto = await argsFor('opencode', 'auto');
  assert(auto.includes('--session') && auto.includes('--auto'));
  for (const mode of ['default', undefined]) {
    assert.deepEqual(
      await argsFor('opencode', mode),
      auto.filter((arg) => arg !== '--auto'),
    );
  }
});

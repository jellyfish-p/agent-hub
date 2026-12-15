import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server;
let FleetContext;
let ControlPanelMod;
let JobDisplayMod;

test.before(async () => {
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  ({ FleetContext } = await server.ssrLoadModule('/fleet.ts'));
  ControlPanelMod = await server.ssrLoadModule('/ControlPanel.tsx');
  JobDisplayMod = await server.ssrLoadModule('/JobDisplay.tsx');
});

test.after(async () => {
  await server?.close();
});

function makeFleetValue({ targetOnline = true } = {}) {
  const catalogs = {
    tz: {
      project: '/srv/tz',
      commands: [],
      control_v1: {
        enabled: false,
        strict_remote: true,
        allow_yolo: false,
        system_user: 'tz',
        workspace_roots: [],
        workspace_exec: false,
      },
      agents: { claude: { models: ['sonnet'], efforts: ['high'], strict_remote: true } },
    },
    'mac-a': {
      project: '/Users/dev/project',
      commands: [],
      control_v1: {
        enabled: true,
        strict_remote: false,
        allow_yolo: true,
        system_user: 'dev',
        workspace_roots: ['/Users/dev/project'],
        workspace_exec: false,
      },
      agents: { codex: { models: ['gpt-5'], efforts: ['high'] } },
    },
  };
  return {
    overview: false,
    showOverview: () => {},
    devices: [
      { name: 'tz', alias: '调度机', online: true, os: 'linux' },
      { name: 'mac-a', alias: '工作站', online: targetOnline, os: 'darwin' },
    ],
    connected: true,
    target: 'tz',
    remote: { cfg: { name: 'web-phone' } },
    choose: () => {},
    panel: null,
    openPanel: () => {},
    catalog: (name) => catalogs[name],
    status: () => undefined,
    dispatch: async () => {},
    forward: async () => {},
    presets: () => [],
    savePreset: () => {},
    removePreset: () => {},
    updateCatalog: () => {},
    usage: () => undefined,
    quotas: () => undefined,
    refreshUsage: async () => {},
  };
}

function renderWithFleet(element, opts = {}) {
  return renderToStaticMarkup(
    React.createElement(FleetContext.Provider, { value: makeFleetValue(opts) }, element),
  );
}

const sampleBinding = {
  binding_id: 'b'.repeat(32),
  orchestrator: 'tz',
  target: 'mac-a',
  workspace: '/Users/dev/project',
  system_user: 'dev',
  control_mode: 'workspace',
  reviewer: 'user',
  goal: '开发任务',
  expires_at: Math.floor(Date.now() / 1000) + 1800,
};

const sampleSession = {
  remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
  target: 'tz',
  available: true,
  toast: () => {},
};

test('tool activity done state consistently renders 工具已返回 in ControlPanel and JobDisplay', () => {
  const { ControlPanel, activityStateLabel } = ControlPanelMod;
  const { JobDisplay, toolActivityStateLabel } = JobDisplayMod;

  for (const state of ['running', 'done', 'failed', 'unknown']) {
    assert.equal(activityStateLabel(state), toolActivityStateLabel(state));
  }
  assert.equal(activityStateLabel('done'), '工具已返回');
  assert.notEqual(activityStateLabel('done'), '完成');

  const job = {
    id: '1'.repeat(32),
    title: '跨设备任务',
    kind: 'agent',
    agent: 'claude',
    state: 'running',
    pid: 100,
    version: 'v1',
    device: 'tz',
    owner: 'web-phone',
    started: Math.floor(Date.now() / 1000),
    remote_target: sampleBinding,
    activity: [
      {
        tool_use_id: 'tu-approval-receipt',
        tool: 'remote_write',
        state: 'done',
        at: Math.floor(Date.now() / 1000),
      },
    ],
  };

  const activityHtml = renderWithFleet(
    React.createElement(ControlPanel, {
      session: sampleSession,
      job,
      verification: { status: 'valid', binding: sampleBinding },
      revoking: false,
      activeTab: 'activity',
      onTabChange: () => {},
      onRevoke: () => {},
      onRetryVerify: () => {},
    }),
  );
  assert.match(activityHtml, /remote_write/);
  assert.match(activityHtml, /工具已返回/);
  assert.match(activityHtml, /最终结果以子任务与审批状态为准/);
  assert.doesNotMatch(activityHtml, />完成</);

  const jobHtml = renderWithFleet(
    React.createElement(JobDisplay, {
      session: sampleSession,
      displayName: '调度机',
      tab: 'agent',
      job,
      pendingRemoteApprovals: 1,
      onChange: () => {},
      fresh: () => {},
    }),
  );
  assert.match(jobHtml, /data-latest-activity-state="done"/);
  assert.match(jobHtml, /remote_write/);
  assert.match(jobHtml, /工具已返回/);
  assert.doesNotMatch(jobHtml, /·\s*完成/);
});

test('Git workspace status only reports clean after a successful complete current workspace query', () => {
  const { ControlPanel, resolveWorkspaceGitStatus } = ControlPanelMod;
  const scope = 'mac-a\0' + 'b'.repeat(32) + '\0/Users/dev/project';
  const otherScope = 'mac-a\0' + 'c'.repeat(32) + '\0/Users/dev/other';

  // Not queried yet
  const notQueried = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: null,
    entryCount: 0,
  });
  assert.equal(notQueried.kind, 'not_queried');
  assert.equal(notQueried.canShowClean, false);

  // Stale workspace result must not claim clean
  const stale = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: { scope: otherScope, text: '' },
    entryCount: 0,
  });
  assert.equal(stale.kind, 'not_queried');
  assert.equal(stale.canShowClean, false);

  // Offline must not claim clean even if previous result existed
  const offline = resolveWorkspaceGitStatus({
    targetOnline: false,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: { scope, text: '' },
    entryCount: 0,
  });
  assert.equal(offline.kind, 'offline');
  assert.equal(offline.canShowClean, false);

  // Loading (initial and refreshing) must not claim clean
  const loadingInitial = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: true,
    error: '',
    result: null,
    entryCount: 0,
  });
  assert.equal(loadingInitial.kind, 'loading');
  assert.equal(loadingInitial.canShowClean, false);

  const loadingRefresh = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: true,
    error: '',
    result: { scope, text: '' },
    entryCount: 0,
  });
  assert.equal(loadingRefresh.kind, 'loading');
  assert.equal(loadingRefresh.canShowClean, false);

  // Error must not claim clean
  const errored = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: 'External Git filters are unavailable',
    result: { scope, text: '' },
    entryCount: 0,
  });
  assert.equal(errored.kind, 'error');
  assert.equal(errored.canShowClean, false);

  // Unavailable (limitation or unparseable output) must not claim clean
  const limited = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: { scope, text: '', limitation: 'Git HEAD unavailable' },
    entryCount: 0,
  });
  assert.equal(limited.kind, 'unavailable');
  assert.equal(limited.canShowClean, false);

  const unparseable = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: { scope, text: 'fatal: not a git repository' },
    entryCount: 0,
  });
  assert.equal(unparseable.kind, 'unavailable');
  assert.equal(unparseable.canShowClean, false);

  // Truncated (nextCursor present) must not claim clean
  const truncated = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: { scope, text: '', nextCursor: 128 },
    entryCount: 0,
  });
  assert.equal(truncated.kind, 'truncated');
  assert.equal(truncated.canShowClean, false);

  // Dirty workspace
  const dirty = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: { scope, text: ' M README.md\n' },
    entryCount: 1,
  });
  assert.equal(dirty.kind, 'dirty');
  assert.equal(dirty.canShowClean, false);

  // Successful, complete current workspace query with empty porcelain output -> clean
  const clean = resolveWorkspaceGitStatus({
    targetOnline: true,
    workspaceScope: scope,
    loading: false,
    error: '',
    result: { scope, text: '' },
    entryCount: 0,
  });
  assert.equal(clean.kind, 'clean');
  assert.equal(clean.canShowClean, true);
  assert.match(clean.notice, /干净/);

  // SSR render of ControlPanel on Git tab before any query or while offline must NOT claim clean
  const job = {
    id: '2'.repeat(32),
    title: 'Git 检查',
    kind: 'agent',
    agent: 'claude',
    state: 'done',
    pid: null,
    version: 'v1',
    device: 'tz',
    owner: 'web-phone',
    started: Math.floor(Date.now() / 1000),
    remote_target: sampleBinding,
  };

  const onlineInitialHtml = renderWithFleet(
    React.createElement(ControlPanel, {
      session: sampleSession,
      job,
      verification: { status: 'valid', binding: sampleBinding },
      revoking: false,
      activeTab: 'git',
      onTabChange: () => {},
      onRevoke: () => {},
      onRetryVerify: () => {},
    }),
    { targetOnline: true },
  );
  assert.match(onlineInitialHtml, /data-git-status-state="not_queried"/);
  assert.doesNotMatch(onlineInitialHtml, /当前目标工作区干净/);

  const offlineHtml = renderWithFleet(
    React.createElement(ControlPanel, {
      session: sampleSession,
      job,
      verification: { status: 'offline', binding: sampleBinding },
      revoking: false,
      activeTab: 'git',
      onTabChange: () => {},
      onRevoke: () => {},
      onRetryVerify: () => {},
    }),
    { targetOnline: false },
  );
  assert.match(offlineHtml, /data-git-status-state="offline"/);
  assert.doesNotMatch(offlineHtml, /当前目标工作区干净/);
});

test('Git commit comparison scopes to active child and refuses no-changes claim without valid HEAD or with limitations', () => {
  const { resolveCommittedDiffEmpty, selectCommittedGitPage, formatGitHeadLabel } = ControlPanelMod;
  const scope = 'mac-a\0' + 'b'.repeat(32) + '\0/Users/dev/project';
  const validBefore = { commit: 'a'.repeat(40), branch: 'main' };
  const validAfter = { commit: 'a'.repeat(40), branch: 'main' };

  // Scoped strictly to active child and workspace
  const page = { text: '', before: validBefore, after: validAfter };
  const stored = { scope, jobId: 'child-1', page };
  assert.equal(selectCommittedGitPage(stored, scope, 'child-1'), page);
  assert.equal(selectCommittedGitPage(stored, scope, 'child-2'), null);
  assert.equal(selectCommittedGitPage(stored, scope + '/other', 'child-1'), null);
  assert.equal(selectCommittedGitPage(stored, scope, ''), null);

  // Missing HEAD snapshots must not claim no changes
  for (const missingPage of [
    { text: '' },
    { text: '', before: validBefore },
    { text: '', after: validAfter },
    { text: '', before: { commit: null, branch: null }, after: validAfter },
    {
      text: '',
      before: { commit: null, branch: null, error: 'Git HEAD unavailable' },
      after: { commit: null, branch: null, error: 'Git HEAD unavailable' },
      limitation: 'Git HEAD unavailable',
    },
  ]) {
    const res = resolveCommittedDiffEmpty(missingPage);
    assert.equal(res.kind, 'missing_head');
    assert.equal(res.canShowNoChanges, false);
    assert.doesNotMatch(res.notice, /无变更/);
  }

  // Limitations (Commit changes unavailable, history changed, branch changed, save failure) must not claim no changes
  for (const limitation of [
    'Commit changes unavailable',
    'Could not save commit changes',
    'Branch changed',
    'Non-linear or rewritten history',
    'Branch changed. Non-linear or rewritten history',
  ]) {
    const res = resolveCommittedDiffEmpty({
      text: '',
      before: validBefore,
      after: { commit: 'b'.repeat(40), branch: 'feat' },
      limitation,
    });
    assert.equal(res.kind, 'limited');
    assert.equal(res.canShowNoChanges, false);
    assert.match(res.notice, /无法/);
  }

  // Truncated committed summary must not claim no changes
  const truncated = resolveCommittedDiffEmpty({
    text: '',
    before: validBefore,
    after: validAfter,
    next_cursor: 64,
  });
  assert.equal(truncated.kind, 'truncated');
  assert.equal(truncated.canShowNoChanges, false);

  // Genuine no-changes only when valid before/after HEAD snapshots exist, no limitation, not truncated
  const genuine = resolveCommittedDiffEmpty({
    text: '',
    before: validBefore,
    after: validAfter,
  });
  assert.equal(genuine.kind, 'no_changes');
  assert.equal(genuine.canShowNoChanges, true);
  assert.match(genuine.notice, /无变更/);

  // Unborn repo with valid branch and no error/limitation is also a valid HEAD snapshot
  const unborn = resolveCommittedDiffEmpty({
    text: '',
    before: { commit: null, branch: 'main' },
    after: { commit: null, branch: 'main' },
  });
  assert.equal(unborn.kind, 'no_changes');
  assert.equal(unborn.canShowNoChanges, true);

  // HEAD label formatting
  assert.equal(formatGitHeadLabel(undefined, 'before'), 'HEAD 不可用');
  assert.equal(
    formatGitHeadLabel({ commit: null, branch: null, error: 'Git HEAD unavailable' }, 'before'),
    'HEAD 不可用',
  );
  assert.equal(formatGitHeadLabel({ commit: 'abcdef1234', branch: 'main' }, 'before'), 'main@abcdef1');
  assert.equal(formatGitHeadLabel({ commit: 'abcdef1234', branch: null }, 'after'), '分离 HEAD@abcdef1');
  assert.equal(formatGitHeadLabel({ commit: null, branch: 'main' }, 'before'), 'main@空树');
  assert.equal(formatGitHeadLabel({ commit: null, branch: 'main' }, 'after'), 'main@无提交');
});

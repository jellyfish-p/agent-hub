import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server;
let FleetContext;
let RemoteTargetBar;
let ControlPanel;
let ApprovalPanel;
let AgentForm;
let JobDisplay;

test.before(async () => {
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  ({ FleetContext } = await server.ssrLoadModule('/fleet.ts'));
  ({ RemoteTargetBar } = await server.ssrLoadModule('/RemoteTargetBar.tsx'));
  ({ ControlPanel } = await server.ssrLoadModule('/ControlPanel.tsx'));
  ({ ApprovalPanel } = await server.ssrLoadModule('/ApprovalPanel.tsx'));
  ({ AgentForm } = await server.ssrLoadModule('/AgentForm.tsx'));
  ({ JobDisplay } = await server.ssrLoadModule('/JobDisplay.tsx'));
});

test.after(async () => {
  await server?.close();
});

function makeFleetValue(overrides = {}) {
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
        review_v1: { model: 'guardian-1', provider: 'responses', fingerprint: 'fp-abc123456789' },
      },
      agents: { codex: { models: ['gpt-5'], efforts: ['high'] } },
    },
    ...overrides.catalogs,
  };
  return {
    overview: false,
    showOverview: () => {},
    devices: overrides.devices ?? [
      { name: 'tz', alias: '调度机', online: true, os: 'linux' },
      { name: 'mac-a', alias: '工作站', online: true, os: 'darwin' },
    ],
    connected: true,
    target: 'tz',
    remote: { cfg: { name: overrides.accountName ?? 'web-phone' } },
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

function renderWithFleet(element, fleetOverrides = {}) {
  return renderToStaticMarkup(
    React.createElement(FleetContext.Provider, { value: makeFleetValue(fleetOverrides) }, element),
  );
}

test('RemoteTargetBar renders target settings, strict remote warning, and locked YOLO / shared-account banners', () => {
  const session = {
    remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };

  // 1. Fresh Claude draft targeting mac-a in server review mode
  const serverHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: makeFleetValue().catalog('tz'),
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'server',
        scope: 'workspace',
        goal: '',
      },
      setDraft: () => {},
      disabled: false,
    }),
  );
  assert.match(serverHtml, /操控目标/);
  assert.match(serverHtml, /工作区/);
  assert.match(serverHtml, /执行模式/);
  assert.match(serverHtml, /高级设置/);
  assert.match(serverHtml, /guardian-1/);
  assert.match(serverHtml, /受限文件与只读 Git 工具/);

  // 2. Orchestrator missing strict_remote renders explicit blocking error
  const noStrictCatalog = {
    ...makeFleetValue().catalog('tz'),
    control_v1: { ...makeFleetValue().catalog('tz').control_v1, strict_remote: false },
  };
  const noStrictHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: noStrictCatalog,
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'ask',
        scope: 'workspace',
        goal: '',
      },
      setDraft: () => {},
      disabled: false,
    }),
  );
  assert.match(noStrictHtml, /data-strict-remote-error="true"/);
  assert.match(noStrictHtml, /暂不支持严格远程模式/);

  // 3. Locked bound YOLO job viewed from a DIFFERENT trusted Web account
  const yoloBinding = {
    binding_id: 'b'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/project',
    system_user: 'dev',
    control_mode: 'yolo',
    reviewer: 'none',
    goal: '部署检查',
    expires_at: Math.floor(Date.now() / 1000) + 1800,
  };
  const boundHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: makeFleetValue().catalog('tz'),
      job: {
        id: 'a'.repeat(32),
        title: '检查项目',
        kind: 'agent',
        agent: 'claude',
        state: 'done',
        pid: null,
        version: 'v1',
        device: 'tz',
        owner: 'web-desktop',
        started: Math.floor(Date.now() / 1000),
        remote_target: yoloBinding,
      },
      draft: { target: '', workspace: '', mode: 'ask', scope: 'workspace', goal: '' },
      setDraft: () => {},
      verification: { status: 'valid', binding: yoloBinding },
      disabled: false,
      pendingApprovalsCount: 2,
      showDrawerTrigger: true,
      onOpenPanel: () => {},
      onRevoke: () => {},
    }),
  );
  assert.match(boundHtml, /data-yolo-banner="true"/);
  assert.match(boundHtml, /YOLO/);
  assert.match(boundHtml, /dev/);
  assert.match(boundHtml, /发起账号 web-desktop · 共同管理/);
  assert.match(boundHtml, /待审 2/);
  assert.match(boundHtml, /解除绑定/);

  // 4. Unconfirmed offline revoke never shows "已解除" or "已停止"
  const unconfirmedHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: makeFleetValue().catalog('tz'),
      job: {
        id: 'a'.repeat(32),
        title: '检查项目',
        kind: 'agent',
        agent: 'claude',
        state: 'done',
        pid: null,
        version: 'v1',
        device: 'tz',
        owner: 'web-phone',
        started: Math.floor(Date.now() / 1000),
        remote_target: yoloBinding,
      },
      draft: { target: '', workspace: '', mode: 'ask', scope: 'workspace', goal: '' },
      setDraft: () => {},
      verification: {
        status: 'revoke_unconfirmed',
        binding: yoloBinding,
        reason: '目标设备离线，绑定撤销尚未确认',
      },
      disabled: false,
      onRevoke: () => {},
    }),
    {
      devices: [
        { name: 'tz', alias: '调度机', online: true, os: 'linux' },
        { name: 'mac-a', alias: '工作站', online: false, os: 'darwin' },
      ],
    },
  );
  assert.match(unconfirmedHtml, /撤销未确认/);
  assert.match(unconfirmedHtml, /重试解除/);
});

test('ControlPanel renders tabs, Review button, shared trusted web notice, and activity timeline', () => {
  const binding = {
    binding_id: 'c'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/project',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'user',
    goal: '开发任务',
    expires_at: Math.floor(Date.now() / 1000) + 1800,
  };
  const job = {
    id: 'd'.repeat(32),
    title: '跨设备任务',
    kind: 'agent',
    agent: 'claude',
    state: 'running',
    pid: 123,
    version: 'v1',
    device: 'tz',
    owner: 'web-desktop',
    started: Math.floor(Date.now() / 1000),
    remote_target: binding,
    activity: [
      {
        tool_use_id: 'tu-1',
        tool: 'remote_read',
        state: 'done',
        at: Math.floor(Date.now() / 1000),
      },
    ],
  };
  const session = {
    remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };

  const jobsTabHtml = renderWithFleet(
    React.createElement(ControlPanel, {
      session,
      job,
      verification: { status: 'valid', binding },
      revoking: false,
      activeTab: 'jobs',
      onTabChange: () => {},
      onRevoke: () => {},
      onRetryVerify: () => {},
    }),
  );
  assert.match(jobsTabHtml, /工作站 · 联动面板/);
  assert.match(jobsTabHtml, /web-desktop · 共同管理/);
  assert.match(jobsTabHtml, /一键 Review/);
  assert.match(jobsTabHtml, /解除绑定/);

  const activityTabHtml = renderWithFleet(
    React.createElement(ControlPanel, {
      session,
      job,
      verification: { status: 'valid', binding },
      revoking: false,
      activeTab: 'activity',
      onTabChange: () => {},
      onRevoke: () => {},
      onRetryVerify: () => {},
    }),
  );
  assert.match(activityTabHtml, /remote_read/);
  assert.match(activityTabHtml, /工具调用时间线/);
});

test('ApprovalPanel preserves owner-only rule for legacy jobs and allows shared web accounts for bound jobs', () => {
  const session = {
    remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'mac-a',
    available: true,
    toast: () => {},
  };

  const legacyHtml = renderToStaticMarkup(
    React.createElement(ApprovalPanel, {
      session,
      job: {
        id: 'e'.repeat(32),
        title: '普通任务',
        kind: 'agent',
        state: 'running',
        pid: 1,
        version: 'v1',
        device: 'mac-a',
        owner: 'web-desktop',
        started: 1,
        approval_id: 'apr-legacy',
      },
    }),
  );
  assert.match(legacyHtml, /等待 web-desktop 审批/);

  const boundHtml = renderToStaticMarkup(
    React.createElement(ApprovalPanel, {
      session,
      job: {
        id: 'f'.repeat(32),
        title: '绑定子任务',
        kind: 'agent',
        state: 'running',
        pid: 1,
        version: 'v1',
        device: 'mac-a',
        owner: 'web-desktop',
        started: 1,
        approval_id: 'apr-bound',
        binding_id: 'b'.repeat(32),
      },
    }),
  );
  assert.match(boundHtml, /跨设备绑定操作待审批/);
  // Allow button must stay disabled until full material & digest verification completes.
  assert.match(boundHtml, /<button[^>]*disabled=""[^>]*>允许本次<\/button>/);

  // Non-owner trusted Web account CAN act on an orchestrator remote_target prompt (using agent.approval protocol, not binding_id approval.get)
  const remoteTargetParentHtml = renderToStaticMarkup(
    React.createElement(ApprovalPanel, {
      session,
      job: {
        id: '1'.repeat(32),
        title: '调度机任务',
        kind: 'agent',
        state: 'running',
        pid: 1,
        version: 'v1',
        device: 'tz',
        owner: 'web-desktop',
        started: 1,
        approval_id: 'apr-orch',
        remote_target: {
          binding_id: 'b'.repeat(32),
          orchestrator: 'tz',
          target: 'mac-a',
          workspace: '/Users/dev/project',
          system_user: 'dev',
          control_mode: 'workspace',
          reviewer: 'user',
          goal: 'test',
          expires_at: 9999999999,
        },
      },
    }),
  );
  assert.doesNotMatch(remoteTargetParentHtml, /等待 web-desktop 审批/);
  assert.match(remoteTargetParentHtml, /正在获取审批请求/);
});

test('RemoteTargetBar preserves unsupported mode with explicit alert instead of silently downgrading', () => {
  const session = {
    remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };
  const noYoloTarget = {
    ...makeFleetValue().catalog('mac-a'),
    control_v1: {
      ...makeFleetValue().catalog('mac-a').control_v1,
      allow_yolo: false,
    },
  };
  const html = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: makeFleetValue().catalog('tz'),
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'yolo',
        scope: 'full',
        goal: '',
      },
      setDraft: () => {},
      disabled: false,
    }),
    { catalogs: { 'mac-a': noYoloTarget } },
  );
  assert.match(html, /data-unsupported-mode-error="true"/);
  assert.match(html, /data-value="yolo"/);
  assert.match(html, /未启用 YOLO 模式/);
});

test('AgentForm forbids local file uploads and @ reroutes in remote control mode and hides bar without control_v1', () => {
  const session = {
    remote: { cfg: { name: 'web-desktop' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };
  const claudeCatalog = makeFleetValue().catalog('tz');

  // 1. Fresh Claude draft with remote target and leading @mac-a blocks submission and disables FilePicker
  const blockedMentionHtml = renderWithFleet(
    React.createElement(AgentForm, {
      session,
      hidden: false,
      catalog: claudeCatalog,
      selection: { agent: 'claude', model: 'sonnet', effort: 'high' },
      setSelection: () => {},
      attachments: [],
      setAttachments: () => {},
      prompt: '@mac-a 请检查状态',
      setPrompt: () => {},
      mentionMode: 'auto',
      setMentionMode: () => {},
      setDirectPick: () => {},
      controlDraft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'ask',
        scope: 'workspace',
        goal: '',
      },
      setControlDraft: () => {},
      guard: () => () => true,
      select: () => {},
      clearDraft: () => {},
    }),
  );
  assert.match(blockedMentionHtml, /id="remoteStrictGuardBanner"/);
  assert.match(blockedMentionHtml, /切回单机派单/);
  assert.match(blockedMentionHtml, /data-strict-remote-pill="true"/);
  assert.match(blockedMentionHtml, /id="attachments"[^>]*disabled=""/);
  assert.match(blockedMentionHtml, /id="delegate"[^>]*disabled=""/);

  // 2. Fresh Claude draft with local attachment blocks submission and offers quick clear
  const blockedFileHtml = renderWithFleet(
    React.createElement(AgentForm, {
      session,
      hidden: false,
      catalog: claudeCatalog,
      selection: { agent: 'claude', model: 'sonnet', effort: 'high' },
      setSelection: () => {},
      attachments: [{ id: '1', name: 'local.png', size: 10, sha256: 'a', path: '/tmp/a', image: true }],
      setAttachments: () => {},
      prompt: '检查代码',
      setPrompt: () => {},
      mentionMode: 'auto',
      setMentionMode: () => {},
      setDirectPick: () => {},
      controlDraft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'ask',
        scope: 'workspace',
        goal: '',
      },
      setControlDraft: () => {},
      guard: () => () => true,
      select: () => {},
      clearDraft: () => {},
    }),
  );
  assert.match(blockedFileHtml, /清空附件/);
  assert.match(blockedFileHtml, /id="delegate"[^>]*disabled=""/);

  // 3. Legacy fleet without control_v1 keeps AgentForm single-device UI completely clean
  const legacyCatalog = {
    project: '/code',
    commands: [],
    agents: { claude: { models: ['sonnet'], efforts: ['high'], permission_modes: ['default'] } },
  };
  const legacyHtml = renderWithFleet(
    React.createElement(AgentForm, {
      session,
      hidden: false,
      catalog: legacyCatalog,
      selection: { agent: 'claude', model: 'sonnet', effort: 'high', permission: 'default' },
      setSelection: () => {},
      attachments: [],
      setAttachments: () => {},
      prompt: '检查代码',
      setPrompt: () => {},
      mentionMode: 'auto',
      setMentionMode: () => {},
      setDirectPick: () => {},
      guard: () => () => true,
      select: () => {},
      clearDraft: () => {},
    }),
    {
      catalogs: { tz: legacyCatalog, 'mac-a': legacyCatalog },
    },
  );
  assert.doesNotMatch(legacyHtml, /id="remoteControlConfig"/);
  assert.doesNotMatch(legacyHtml, /data-strict-remote-pill="true"/);
});

test('JobDisplay surfaces inline pending remote approvals, activity pill, and child review/reviewing badges', () => {
  const session = {
    remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };
  const binding = {
    binding_id: 'b'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/project',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'user',
    goal: 'test',
    expires_at: Math.floor(Date.now() / 1000) + 600,
  };
  const html = renderWithFleet(
    React.createElement(JobDisplay, {
      session,
      displayName: '调度机',
      tab: 'agent',
      job: {
        id: '1'.repeat(32),
        title: '跨设备修复',
        kind: 'agent',
        agent: 'claude',
        state: 'running',
        pid: 100,
        version: 'v2',
        device: 'tz',
        owner: 'web-desktop',
        started: Math.floor(Date.now() / 1000),
        remote_target: binding,
        activity: [
          {
            tool_use_id: 't-1',
            tool: 'remote_edit',
            state: 'running',
            at: Math.floor(Date.now() / 1000),
          },
        ],
      },
      pendingRemoteApprovals: 1,
      runningRemoteChildren: 2,
      onChange: () => {},
      fresh: () => {},
    }),
  );
  assert.match(html, /id="remoteProgressStrip"/);
  assert.match(html, /目标机有 1 项操作待审批/);
  assert.match(html, /remote_edit/);
  assert.match(html, /2 个子任务运行中/);
});

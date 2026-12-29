import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server;
let MemoryRouter;
let FleetContext;
let RemoteTargetBar;
let ModeConfirmDetails;
let modeConfirmTitle;
let ControlPanel;
let ApprovalPanel;
let ApprovalMaterialDetails;
let AgentForm;
let JobDisplay;
let fileApprovalActionLabel;
let remoteToolLabel;

test.before(async () => {
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  ({ MemoryRouter } = await server.ssrLoadModule('react-router'));
  ({ FleetContext } = await server.ssrLoadModule('/fleet.ts'));
  ({ RemoteTargetBar, ModeConfirmDetails, modeConfirmTitle } =
    await server.ssrLoadModule('/RemoteTargetBar.tsx'));
  ({ ControlPanel } = await server.ssrLoadModule('/ControlPanel.tsx'));
  ({ ApprovalPanel } = await server.ssrLoadModule('/ApprovalPanel.tsx'));
  ({ ApprovalMaterialDetails } = await server.ssrLoadModule('/ApprovalMaterialDetails.tsx'));
  ({ AgentForm } = await server.ssrLoadModule('/AgentForm.tsx'));
  ({ JobDisplay } = await server.ssrLoadModule('/JobDisplay.tsx'));
  ({ fileApprovalActionLabel } = await server.ssrLoadModule('/fileApprovals.ts'));
  ({ remoteToolLabel } = await server.ssrLoadModule('/control.ts'));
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
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(FleetContext.Provider, { value: makeFleetValue(fleetOverrides) }, element),
    ),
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
  assert.match(serverHtml, /id="controlNativeDevOption"/);
  assert.match(serverHtml, /data-native-dev-enabled="false"/);
  assert.match(serverHtml, /允许原生 Codex 开发/);
  assert.match(serverHtml, /默认关闭 · 仅只读 Codex/);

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
  assert.doesNotMatch(boundHtml, /data-native-dev-badge/);
  assert.doesNotMatch(boundHtml, /data-native-dev-banner/);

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

test('RemoteTargetBar and ModeConfirmDetails render native Codex dev opt-in disclosures accurately', () => {
  const session = {
    remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };
  const fleet = makeFleetValue();
  const orchCatalog = fleet.catalog('tz');
  const targetCatalog = fleet.catalog('mac-a');
  const targetDevice = fleet.devices[1];

  // 1. Basic UI before send in ask mode: default off vs explicit opt-in
  const askDefaultHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: orchCatalog,
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'ask',
        scope: 'workspace',
        goal: '',
        allowNativeDev: false,
      },
      setDraft: () => {},
      disabled: false,
    }),
  );
  assert.match(askDefaultHtml, /data-native-dev-enabled="false"/);
  assert.match(askDefaultHtml, /默认仅允许经本人审批的 Hub 直接写入与只读 Codex/);

  const askOptInHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: orchCatalog,
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'ask',
        scope: 'workspace',
        goal: '',
        allowNativeDev: true,
      },
      setDraft: () => {},
      disabled: false,
    }),
  );
  assert.match(askOptInHtml, /data-native-dev-enabled="true"/);
  assert.match(askOptInHtml, /沙箱内免逐次 Hub 审批/);
  assert.match(askOptInHtml, /workspace-write \/ on-request/);
  assert.match(askOptInHtml, /自主修改文件并执行命令/);
  assert.match(askOptInHtml, /不经过逐次 Hub 审批/);
  assert.match(askOptInHtml, /整轮权限始终交本人手动确认/);

  // 2. read-only and yolo drafts keep basic UI unchanged without native dev opt-in
  for (const [mode, scope] of [
    ['read-only', 'workspace'],
    ['yolo', 'full'],
  ]) {
    const html = renderWithFleet(
      React.createElement(RemoteTargetBar, {
        session,
        orchestratorCatalog: orchCatalog,
        draft: {
          target: 'mac-a',
          workspace: '/Users/dev/project',
          mode,
          scope,
          goal: '',
        },
        setDraft: () => {},
        disabled: false,
      }),
    );
    assert.doesNotMatch(html, /id="controlNativeDevOption"/);
  }

  // 3. Bound summary shows read-only Codex badge when allow_native_dev: false and full warning banner when true
  const baseJob = {
    id: 'a'.repeat(32),
    title: '开发任务',
    kind: 'agent',
    agent: 'claude',
    state: 'done',
    pid: null,
    version: 'v1',
    device: 'tz',
    owner: 'web-phone',
    started: Math.floor(Date.now() / 1000),
  };
  const boundDefault = {
    binding_id: 'b'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/project',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'user',
    allow_native_dev: false,
    goal: '检查',
    expires_at: Math.floor(Date.now() / 1000) + 1800,
  };
  const boundDefaultHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: orchCatalog,
      job: { ...baseJob, remote_target: boundDefault },
      draft: { target: '', workspace: '', mode: 'ask', scope: 'workspace', goal: '' },
      setDraft: () => {},
      verification: { status: 'valid', binding: boundDefault },
      disabled: false,
    }),
  );
  assert.match(boundDefaultHtml, /data-binding-native-dev="false"/);
  assert.match(boundDefaultHtml, /data-native-dev-badge="false"/);
  assert.match(boundDefaultHtml, /仅只读 Codex/);
  assert.doesNotMatch(boundDefaultHtml, /data-native-dev-banner="true"/);

  const boundNativeDev = {
    ...boundDefault,
    control_mode: 'full',
    reviewer: 'server',
    allow_native_dev: true,
  };
  const boundNativeDevHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: orchCatalog,
      job: { ...baseJob, remote_target: boundNativeDev },
      draft: { target: '', workspace: '', mode: 'ask', scope: 'workspace', goal: '' },
      setDraft: () => {},
      verification: { status: 'valid', binding: boundNativeDev },
      disabled: false,
    }),
  );
  assert.match(boundNativeDevHtml, /data-binding-native-dev="true"/);
  assert.match(boundNativeDevHtml, /data-native-dev-badge="true"/);
  assert.match(boundNativeDevHtml, /原生 Codex 开发/);
  assert.match(boundNativeDevHtml, /data-native-dev-banner="true"/);
  assert.match(boundNativeDevHtml, /workspace-write \/ on-request/);
  assert.match(boundNativeDevHtml, /不经逐次 Hub 审批/);
  assert.match(boundNativeDevHtml, /代审服务/);
  assert.match(boundNativeDevHtml, /整轮权限始终交本人手动确认/);

  const boundReadOnly = {
    ...boundDefault,
    control_mode: 'read-only',
    reviewer: 'none',
    allow_native_dev: undefined,
  };
  const boundReadOnlyHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: orchCatalog,
      job: { ...baseJob, remote_target: boundReadOnly },
      draft: { target: '', workspace: '', mode: 'ask', scope: 'workspace', goal: '' },
      setDraft: () => {},
      verification: { status: 'valid', binding: boundReadOnly },
      disabled: false,
    }),
  );
  assert.doesNotMatch(boundReadOnlyHtml, /data-native-dev-badge/);
  assert.doesNotMatch(boundReadOnlyHtml, /data-native-dev-banner/);

  // 4. Confirmation dialogs clearly disclose Hub direct vs native Codex sandbox behavior
  const askFullOptInDraft = {
    target: 'mac-a',
    workspace: '/Users/dev/project',
    mode: 'ask',
    scope: 'full',
    goal: '跨目录修改',
    allowNativeDev: true,
  };
  assert.equal(modeConfirmTitle(askFullOptInDraft), '确认启用跨目录访问');
  const askFullOptInHtml = renderToStaticMarkup(
    React.createElement(ModeConfirmDetails, {
      draft: askFullOptInDraft,
      prompt: '修复测试',
      targetDevice,
      targetCatalog,
    }),
  );
  assert.match(askFullOptInHtml, /data-confirm-native-dev="true"/);
  assert.match(askFullOptInHtml, /data-confirm-native-dev-warning="true"/);
  assert.match(askFullOptInHtml, /Hub 直接写入与命令执行仍需逐次经由你审批确认/);
  assert.doesNotMatch(askFullOptInHtml, /所有写入/);
  assert.doesNotMatch(askFullOptInHtml, /进程输入/);
  assert.match(askFullOptInHtml, /workspace-write \/ on-request/);
  assert.match(askFullOptInHtml, /不经过逐次 Hub 审批/);
  assert.match(askFullOptInHtml, /整轮权限始终交本人手动确认/);

  const askWsOptInDraft = {
    target: 'mac-a',
    workspace: '/Users/dev/project',
    mode: 'ask',
    scope: 'workspace',
    goal: '',
    allowNativeDev: true,
  };
  assert.equal(modeConfirmTitle(askWsOptInDraft), '确认开启原生 Codex 开发');

  const serverDefaultHtml = renderToStaticMarkup(
    React.createElement(ModeConfirmDetails, {
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'server',
        scope: 'full',
        goal: '',
        allowNativeDev: false,
      },
      prompt: '检查项目',
      targetDevice,
      targetCatalog,
    }),
  );
  assert.match(serverDefaultHtml, /data-confirm-native-dev="false"/);
  assert.match(serverDefaultHtml, /data-confirm-native-dev-info="true"/);
  assert.match(serverDefaultHtml, /Hub 直接操作可免审读取/);
  assert.match(serverDefaultHtml, /仅允许经审批的 Hub 直接写入与只读 Codex/);

  const serverOptInHtml = renderToStaticMarkup(
    React.createElement(ModeConfirmDetails, {
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'server',
        scope: 'workspace',
        goal: '',
        allowNativeDev: true,
      },
      prompt: '开发新功能',
      targetDevice,
      targetCatalog,
    }),
  );
  assert.match(serverOptInHtml, /data-confirm-native-dev="true"/);
  assert.match(serverOptInHtml, /data-confirm-native-dev-warning="true"/);
  assert.match(serverOptInHtml, /代审服务评估/);

  // YOLO dialog stays unchanged without native dev row
  const yoloDialogHtml = renderToStaticMarkup(
    React.createElement(ModeConfirmDetails, {
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/project',
        mode: 'yolo',
        scope: 'full',
        goal: '',
      },
      prompt: '检查',
      targetDevice,
      targetCatalog,
    }),
  );
  assert.doesNotMatch(yoloDialogHtml, /data-confirm-native-dev/);
  assert.match(yoloDialogHtml, /跳过全部 Hub 审批/);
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
    allow_native_dev: false,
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
          allow_native_dev: false,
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

test('AgentForm preserves remote intent and blocks local dispatch, attachments, and direct @ for non-Claude or missing-Claude fresh drafts', () => {
  const session = {
    remote: { cfg: { name: 'web-desktop' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };
  const dualCatalog = {
    ...makeFleetValue().catalog('tz'),
    agents: {
      claude: { models: ['sonnet'], efforts: ['high'], strict_remote: true },
      codex: { models: ['gpt-5'], efforts: ['high'], permission_modes: ['ask'] },
    },
  };

  // 1. Fresh draft restored with Codex while controlDraft.target is set (even with leading @mac-a)
  const staleCodexHtml = renderWithFleet(
    React.createElement(AgentForm, {
      session,
      hidden: false,
      catalog: dualCatalog,
      selection: { agent: 'codex', model: 'gpt-5', effort: 'high', permission: 'ask' },
      setSelection: () => {},
      attachments: [],
      setAttachments: () => {},
      prompt: '@mac-a 检查代码',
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
    { catalogs: { tz: dualCatalog } },
  );
  assert.match(staleCodexHtml, /id="remoteClaudeGuardBanner"/);
  assert.match(staleCodexHtml, /data-remote-claude-blocked="true"/);
  assert.match(staleCodexHtml, /不会自动回退为单机任务/);
  assert.match(staleCodexHtml, /id="restoreClaudeForRemote"/);
  assert.match(staleCodexHtml, /重新选择 Claude/);
  assert.match(staleCodexHtml, /id="switchToLocalForRemote"/);
  assert.match(staleCodexHtml, /切回单机派单/);
  assert.match(staleCodexHtml, /id="remoteStrictGuardBanner"/);
  assert.match(staleCodexHtml, /data-strict-remote-pill="true"/);
  assert.match(staleCodexHtml, /id="attachments"[^>]*disabled=""/);
  assert.match(staleCodexHtml, /id="delegate"[^>]*disabled=""/);
  assert.doesNotMatch(staleCodexHtml, /aria-label="直达 工作站"/);

  // 2. Catalog refresh removes Claude from orchestrator while remote target draft remains
  const noClaudeCatalog = {
    ...makeFleetValue().catalog('tz'),
    agents: {
      codex: { models: ['gpt-5'], efforts: ['high'], permission_modes: ['ask'] },
    },
  };
  const missingClaudeHtml = renderWithFleet(
    React.createElement(AgentForm, {
      session,
      hidden: false,
      catalog: noClaudeCatalog,
      selection: { agent: 'codex', model: 'gpt-5', effort: 'high', permission: 'ask' },
      setSelection: () => {},
      attachments: [],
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
    { catalogs: { tz: noClaudeCatalog } },
  );
  assert.match(missingClaudeHtml, /id="remoteClaudeGuardBanner"/);
  assert.match(missingClaudeHtml, /未检测到可用 Claude/);
  assert.doesNotMatch(missingClaudeHtml, /id="restoreClaudeForRemote"/);
  assert.match(missingClaudeHtml, /id="switchToLocalForRemote"/);
  assert.match(missingClaudeHtml, /id="attachments"[^>]*disabled=""/);
  assert.match(missingClaudeHtml, /id="delegate"[^>]*disabled=""/);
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
    allow_native_dev: false,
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
  assert.match(html, /编辑文件/);
  assert.match(html, /2 个子任务运行中/);
});

test('ApprovalMaterialDetails, workspace_exec badges, and native tool labels render cleanly', () => {
  assert.equal(fileApprovalActionLabel('remote.delete'), '删除文件');
  assert.equal(fileApprovalActionLabel('remote.move'), '移动 / 重命名');
  assert.equal(fileApprovalActionLabel('job.input'), '发送进程输入');
  assert.equal(remoteToolLabel('remote_list'), '列目录');
  assert.equal(remoteToolLabel('remote_delete'), '删除文件');
  assert.equal(remoteToolLabel('remote_move'), '移动文件');
  assert.equal(remoteToolLabel('job_input'), '进程输入');

  const editHtml = renderToStaticMarkup(
    React.createElement(ApprovalMaterialDetails, {
      action: 'remote.edit',
      parsed: {
        action: 'remote.edit',
        goal: '修复构建',
        workspace: '/Users/dev/project',
        parameters: {
          path: '/Users/dev/project/src/app.ts',
          edits: [{ old_text: 'const a = 1;', new_text: 'const a = 2;' }],
        },
      },
    }),
  );
  assert.match(editHtml, /data-approval-preview="remote.edit"/);
  assert.match(editHtml, /1 处替换/);
  assert.match(editHtml, /- const a = 1;/);
  assert.match(editHtml, /\+ const a = 2;/);

  const deleteHtml = renderToStaticMarkup(
    React.createElement(ApprovalMaterialDetails, {
      action: 'remote.delete',
      parsed: {
        action: 'remote.delete',
        parameters: {
          path: '/Users/dev/project/old.txt',
          expected_sha256: 'a'.repeat(64),
          allow_empty_dir: false,
        },
      },
    }),
  );
  assert.match(deleteHtml, /data-approval-preview="remote.delete"/);
  assert.match(deleteHtml, /删除文件/);
  assert.match(deleteHtml, /old\.txt/);

  const moveHtml = renderToStaticMarkup(
    React.createElement(ApprovalMaterialDetails, {
      action: 'remote.move',
      parsed: {
        action: 'remote.move',
        parameters: {
          from: '/Users/dev/project/a.ts',
          to: '/Users/dev/project/nested/b.ts',
          overwrite: false,
          mkdir: true,
        },
      },
    }),
  );
  assert.match(moveHtml, /data-approval-preview="remote.move"/);
  assert.match(moveHtml, /自动建目录/);
  assert.match(moveHtml, /nested\/b\.ts/);

  const execHtml = renderToStaticMarkup(
    React.createElement(ApprovalMaterialDetails, {
      action: 'remote.exec',
      parsed: {
        action: 'remote.exec',
        parameters: {
          argv: ['/bin/zsh', '-lc', 'pnpm test'],
          cwd: '/Users/dev/project/packages/web',
          login_shell: true,
          run_limit_sec: 120,
        },
      },
    }),
  );
  assert.match(execHtml, /data-approval-preview="remote.exec"/);
  assert.match(execHtml, /Login Shell/);
  assert.match(execHtml, /pnpm test/);
  assert.match(execHtml, /packages\/web/);

  const inputHtml = renderToStaticMarkup(
    React.createElement(ApprovalMaterialDetails, {
      action: 'job.input',
      parsed: {
        action: 'job.input',
        parameters: { id: '1'.repeat(32), data: 'yes\n', eof: true },
      },
    }),
  );
  assert.match(inputHtml, /data-approval-preview="job.input"/);
  assert.match(inputHtml, /附带 EOF/);
  assert.match(inputHtml, /yes/);

  const session = {
    remote: { cfg: { name: 'web-phone' }, peer: async () => ({}), mutate: async () => ({}) },
    target: 'tz',
    available: true,
    toast: () => {},
  };
  const wsExecCatalog = {
    ...makeFleetValue().catalog('mac-a'),
    control_v1: { ...makeFleetValue().catalog('mac-a').control_v1, workspace_exec: true },
  };
  const draftWsExecHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: makeFleetValue().catalog('tz'),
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
    { catalogs: { 'mac-a': wsExecCatalog } },
  );
  assert.match(draftWsExecHtml, /data-workspace-exec-enabled="true"/);
  assert.match(draftWsExecHtml, /目标机已开启工作区命令/);

  const boundWsExec = {
    binding_id: 'b'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/project',
    system_user: 'dev',
    control_mode: 'workspace',
    workspace_exec: true,
    reviewer: 'user',
    allow_native_dev: false,
    goal: 'run tests',
    expires_at: Math.floor(Date.now() / 1000) + 1800,
  };
  const boundWsExecHtml = renderWithFleet(
    React.createElement(RemoteTargetBar, {
      session,
      orchestratorCatalog: makeFleetValue().catalog('tz'),
      job: {
        id: 'a'.repeat(32),
        title: '测试',
        kind: 'agent',
        agent: 'claude',
        state: 'running',
        pid: 1,
        version: 'v1',
        device: 'tz',
        owner: 'web-phone',
        started: Math.floor(Date.now() / 1000),
        remote_target: boundWsExec,
      },
      draft: { target: '', workspace: '', mode: 'ask', scope: 'workspace', goal: '' },
      setDraft: () => {},
      verification: { status: 'valid', binding: boundWsExec },
      disabled: false,
    }),
  );
  assert.match(boundWsExecHtml, /data-workspace-exec-badge="true"/);
  assert.match(boundWsExecHtml, /工作区命令/);
});

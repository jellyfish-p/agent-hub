import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';

let server;
let control;
let revocationsMod;
let draftsMod;
let protoMod;
let remoteMod;

test.before(async () => {
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  control = await server.ssrLoadModule('/control.ts');
  revocationsMod = await server.ssrLoadModule('/revocations.ts');
  draftsMod = await server.ssrLoadModule('/drafts.ts');
  protoMod = await server.ssrLoadModule('/../../packages/protocol/index.ts');
  remoteMod = await server.ssrLoadModule('/../../packages/protocol/remote.ts');
});

test.after(async () => {
  await server?.close();
});

const baseOrchestratorCatalog = {
  project: '/srv/tz',
  commands: [],
  control_v1: {
    enabled: false,
    strict_remote: true,
    allow_yolo: false,
    system_user: 'tz-user',
    workspace_roots: [],
    workspace_exec: false,
  },
  agents: {
    claude: { models: ['sonnet'], efforts: ['low', 'high'], strict_remote: true },
  },
};

const baseTargetCatalog = {
  project: '/Users/dev/app',
  commands: [],
  control_v1: {
    enabled: true,
    strict_remote: false,
    allow_yolo: true,
    system_user: 'dev',
    workspace_roots: ['/Users/dev/app', '/Users/dev/other'],
    workspace_exec: false,
    review_v1: {
      model: 'guardian-v1',
      provider: 'responses',
      fingerprint: 'fp-1234567890abcdef',
    },
  },
  agents: {
    codex: { models: ['gpt-5'], efforts: ['high'] },
  },
};

const devices = [
  { name: 'tz', alias: '中控机', online: true, os: 'linux' },
  { name: 'mac-a', alias: '开发机', online: true, os: 'darwin' },
];

test('mode mapping, confirmation requirements, and target capabilities gating', () => {
  assert.deepEqual(control.toBindingSpec('read-only', 'workspace'), {
    control_mode: 'read-only',
    reviewer: 'none',
  });
  assert.deepEqual(control.toBindingSpec('ask', 'workspace'), {
    control_mode: 'workspace',
    reviewer: 'user',
  });
  assert.deepEqual(control.toBindingSpec('ask', 'full'), {
    control_mode: 'full',
    reviewer: 'user',
  });
  assert.deepEqual(control.toBindingSpec('server', 'workspace'), {
    control_mode: 'workspace',
    reviewer: 'server',
  });
  assert.deepEqual(control.toBindingSpec('yolo', 'workspace'), {
    control_mode: 'yolo',
    reviewer: 'none',
  });

  assert.equal(control.needsModeConfirmation('read-only', 'workspace'), false);
  assert.equal(control.needsModeConfirmation('read-only', 'workspace', true), false);
  assert.equal(control.needsModeConfirmation('ask', 'workspace'), false);
  assert.equal(control.needsModeConfirmation('ask', 'workspace', false), false);
  assert.equal(control.needsModeConfirmation('ask', 'workspace', true), true);
  assert.equal(control.needsModeConfirmation('ask', 'full'), true);
  assert.equal(control.needsModeConfirmation('server', 'workspace'), true);
  assert.equal(control.needsModeConfirmation('yolo', 'full'), true);

  assert.match(control.controlModeHint('ask'), /Hub 直接/);
  assert.match(control.controlModeHint('ask'), /只读 Codex/);
  assert.doesNotMatch(control.controlModeHint('ask'), /进程输入/);
  assert.match(control.controlModeHint('server'), /Hub 直接/);
  assert.match(control.controlModeHint('server'), /只读 Codex/);
  assert.doesNotMatch(control.controlModeHint('server'), /进程输入/);

  assert.deepEqual(control.availableModesForTarget(baseTargetCatalog.control_v1), [
    'read-only',
    'ask',
    'server',
    'yolo',
  ]);
  assert.deepEqual(
    control.availableModesForTarget({
      ...baseTargetCatalog.control_v1,
      allow_yolo: false,
      review_v1: undefined,
    }),
    ['read-only', 'ask'],
  );

  // Never silently downgrade an unsupported selected mode; report explicitly instead.
  assert.match(
    control.unsupportedModeReason('yolo', { ...baseTargetCatalog.control_v1, allow_yolo: false }),
    /YOLO/,
  );
  assert.match(
    control.unsupportedModeReason('server', {
      ...baseTargetCatalog.control_v1,
      review_v1: undefined,
    }),
    /代审/,
  );

  // Switching out of YOLO and restoring fresh drafts always return scope to safe workspace.
  const yoloDraft = {
    target: 'mac-a',
    workspace: '/Users/dev/app',
    mode: 'yolo',
    scope: 'full',
    goal: 'test',
  };
  assert.equal(control.nextControlDraftMode(yoloDraft, 'ask').scope, 'workspace');
  assert.equal(control.nextControlDraftMode(yoloDraft, 'server').scope, 'workspace');
  assert.deepEqual(control.persistedFreshControlDraft(yoloDraft), {
    ...yoloDraft,
    mode: 'ask',
    scope: 'workspace',
  });
  assert.equal(
    control.persistedFreshControlDraft({ ...yoloDraft, mode: 'server', scope: 'full' }).scope,
    'workspace',
  );

  // Native Codex dev opt-in defaults off, is never persisted, and resets on mode or target change.
  assert.equal(control.defaultControlDraft().allowNativeDev, false);
  const optedInDraft = {
    target: 'mac-a',
    workspace: '/Users/dev/app',
    mode: 'ask',
    scope: 'full',
    goal: '开发任务',
    allowNativeDev: true,
  };
  const persistedOptedIn = control.persistedFreshControlDraft(optedInDraft);
  assert.equal(Object.hasOwn(persistedOptedIn, 'allowNativeDev'), false);
  assert.equal(control.intendedAllowNativeDev(persistedOptedIn), false);
  assert.equal(control.nextControlDraftMode(optedInDraft, 'server').allowNativeDev, false);
  assert.equal(control.nextControlDraftMode(optedInDraft, 'read-only').allowNativeDev, false);
  assert.equal(control.nextControlDraftMode(optedInDraft, 'yolo').allowNativeDev, false);
  assert.equal(
    control.nextControlDraftTarget(optedInDraft, 'mac-b', '/Users/dev/b').allowNativeDev,
    false,
  );
  assert.equal(control.nextControlDraftTarget(optedInDraft, '').allowNativeDev, false);
  assert.equal(control.intendedAllowNativeDev({ mode: 'ask', allowNativeDev: true }), true);
  assert.equal(control.intendedAllowNativeDev({ mode: 'server', allowNativeDev: true }), true);
  assert.equal(control.intendedAllowNativeDev({ mode: 'read-only', allowNativeDev: true }), false);
  assert.equal(control.intendedAllowNativeDev({ mode: 'yolo', allowNativeDev: true }), false);
});

test('raw Codex native history defaults to read-only or omits permission when unavailable', () => {
  const codexConv = {
    source: 'codex',
    id: 'native-codex-1',
    agent: 'codex',
    title: 'Native session',
    workspace: '/Users/dev/app',
    updated: 1700000000,
  };
  const withReadOnly = {
    project: '/Users/dev/app',
    commands: [],
    agents: {
      codex: {
        models: ['fixture-model'],
        efforts: ['high'],
        permission_modes: ['ask', 'auto', 'read-only', 'full'],
      },
    },
  };
  assert.equal(draftsMod.nativeSelection(withReadOnly, codexConv).permission, 'read-only');

  const withoutReadOnly = {
    project: '/Users/dev/app',
    commands: [],
    agents: {
      codex: {
        models: ['fixture-model'],
        efforts: ['high'],
        permission_modes: ['ask', 'full'],
      },
    },
  };
  assert.equal(draftsMod.nativeSelection(withoutReadOnly, codexConv).permission, undefined);
});

test('strict remote validation forbids missing strict_remote, local attachments, and @ reroutes', () => {
  const validDraft = {
    target: 'mac-a',
    workspace: '/Users/dev/app',
    mode: 'ask',
    scope: 'workspace',
    goal: '检查构建',
  };
  const baseInput = {
    orchestratorCatalog: baseOrchestratorCatalog,
    targetDevice: devices[1],
    targetCatalog: baseTargetCatalog,
    draft: validDraft,
    attachmentsCount: 0,
    hasDirectMention: false,
    prompt: '运行测试',
  };
  assert.deepEqual(control.validateControlStart(baseInput), { ok: true });

  // Orchestrator without strict_remote must fail explicitly.
  const noStrict = control.validateControlStart({
    ...baseInput,
    orchestratorCatalog: {
      ...baseOrchestratorCatalog,
      control_v1: { ...baseOrchestratorCatalog.control_v1, strict_remote: false },
    },
  });
  assert.equal(noStrict.ok, false);
  assert.match(noStrict.reason, /严格远程/);

  // Local attachments forbidden.
  const withFile = control.validateControlStart({ ...baseInput, attachmentsCount: 1 });
  assert.equal(withFile.ok, false);
  assert.match(withFile.reason, /附件/);

  // Leading @device reroute forbidden.
  const withMention = control.validateControlStart({ ...baseInput, hasDirectMention: true });
  assert.equal(withMention.ok, false);
  assert.match(withMention.reason, /@设备/);

  // Target with control disabled or offline forbidden.
  const disabledTarget = control.validateControlStart({
    ...baseInput,
    targetCatalog: {
      ...baseTargetCatalog,
      control_v1: { ...baseTargetCatalog.control_v1, enabled: false },
    },
  });
  assert.equal(disabledTarget.ok, false);
  assert.match(disabledTarget.reason, /直控/);

  // Bound job with revoked/invalid/offline binding must block starting.
  const boundJob = {
    id: 'a'.repeat(32),
    kind: 'agent',
    agent: 'claude',
    state: 'done',
    remote_target: {
      binding_id: 'b'.repeat(32),
      orchestrator: 'tz',
      target: 'mac-a',
      workspace: '/Users/dev/app',
      system_user: 'dev',
      control_mode: 'yolo',
      reviewer: 'none',
      goal: 'test',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    },
  };
  const invalidBound = control.validateControlStart({
    ...baseInput,
    boundJob,
    verification: { status: 'invalid', reason: '已失效' },
  });
  assert.equal(invalidBound.ok, false);
  assert.match(invalidBound.reason, /已失效/);
});

test('openAndStartControlled opens fresh binding, revokes on confirmed control.start error, preserves on UnknownOperation', async () => {
  const binding = {
    binding_id: '1'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/app',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'server',
    allow_native_dev: false,
    fingerprint: 'fp-1234567890abcdef',
    goal: '修 bug',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };
  const draft = {
    target: 'mac-a',
    workspace: '/Users/dev/app',
    mode: 'server',
    scope: 'workspace',
    goal: '修 bug',
  };

  // 1. Happy path: control.open then control.start via remote.mutate
  const calls = [];
  const happyRemote = {
    mutate: async (to, action, args) => {
      calls.push({ to, action, args });
      if (action === 'control.open') return binding;
      if (action === 'control.start') {
        return { id: '2'.repeat(32), state: 'running', remote_target: binding };
      }
      throw Error('unexpected ' + action);
    },
  };
  const started = await control.openAndStartControlled({
    remote: happyRemote,
    orchestrator: 'tz',
    orchestratorWorkspace: '/srv/tz',
    prompt: '请修复测试',
    model: 'sonnet',
    effort: 'high',
    draft,
    reviewService: baseTargetCatalog.control_v1.review_v1,
  });
  assert.equal(started.job.id, '2'.repeat(32));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].to, 'mac-a');
  assert.equal(calls[0].action, 'control.open');
  assert.equal(calls[0].args.confirmed, true);
  assert.equal(Object.hasOwn(calls[0].args, 'allow_native_dev'), false);
  assert.equal(calls[0].args.fingerprint, 'fp-1234567890abcdef');
  assert.equal(calls[1].to, 'tz');
  assert.equal(calls[1].action, 'control.start');
  assert.equal(calls[1].args.agent, 'claude');
  assert.equal(calls[1].args.binding_id, binding.binding_id);
  assert.equal(Object.hasOwn(calls[1].args, 'speed'), false);

  // 1b. Speed (including explicit 'standard' to clear 'fast') is forwarded to control.start.
  for (const speed of ['fast', 'standard']) {
    const speedCalls = [];
    const speedRemote = {
      mutate: async (to, action, args) => {
        speedCalls.push({ to, action, args });
        if (action === 'control.start') {
          return { id: '2'.repeat(32), state: 'running', remote_target: binding, speed };
        }
        throw Error('unexpected ' + action);
      },
    };
    await control.openAndStartControlled({
      remote: speedRemote,
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '继续',
      model: 'sonnet',
      effort: 'high',
      speed,
      parentJobId: '2'.repeat(32),
      existingBinding: binding,
    });
    assert.equal(speedCalls.length, 1);
    assert.equal(speedCalls[0].action, 'control.start');
    assert.equal(speedCalls[0].args.speed, speed);
  }

  // 2. Confirmed error from control.start must revoke the fresh binding.
  const revokedCalls = [];
  const confirmedFailRemote = {
    mutate: async (to, action, args) => {
      revokedCalls.push({ to, action, args });
      if (action === 'control.open') return binding;
      if (action === 'control.start') throw Error('CLI missing strict remote support');
      if (action === 'control.revoke') return { revoked: true };
    },
  };
  await assert.rejects(
    control.openAndStartControlled({
      remote: confirmedFailRemote,
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '请修复测试',
      model: 'sonnet',
      effort: 'high',
      draft,
    }),
    /strict remote/,
  );
  assert.deepEqual(
    revokedCalls.map((c) => `${c.to}:${c.action}`),
    ['mac-a:control.open', 'tz:control.start', 'mac-a:control.revoke'],
  );

  // 3. UnknownOperation from control.start must NOT revoke the fresh binding.
  const unknownCalls = [];
  const unknownFailRemote = {
    mutate: async (to, action, args) => {
      unknownCalls.push({ to, action, args });
      if (action === 'control.open') return binding;
      if (action === 'control.start') throw new remoteMod.UnknownOperation('op-9999');
      if (action === 'control.revoke') throw Error('must not revoke on UnknownOperation');
    },
  };
  await assert.rejects(
    control.openAndStartControlled({
      remote: unknownFailRemote,
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '请修复测试',
      model: 'sonnet',
      effort: 'high',
      draft,
    }),
    (err) => err instanceof remoteMod.UnknownOperation && err.operation_id === 'op-9999',
  );
  assert.deepEqual(
    unknownCalls.map((c) => `${c.to}:${c.action}`),
    ['mac-a:control.open', 'tz:control.start'],
  );

  // 4. Resuming with existingBinding skips control.open and does NOT revoke on failure.
  const resumeCalls = [];
  const resumeFailRemote = {
    mutate: async (to, action, args) => {
      resumeCalls.push({ to, action, args });
      if (action === 'control.start') throw Error('busy');
    },
  };
  await assert.rejects(
    control.openAndStartControlled({
      remote: resumeFailRemote,
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '第二轮',
      model: 'sonnet',
      effort: 'high',
      parentJobId: '2'.repeat(32),
      existingBinding: binding,
    }),
    /busy/,
  );
  assert.deepEqual(
    resumeCalls.map((c) => `${c.to}:${c.action}`),
    ['tz:control.start'],
  );
  assert.equal(resumeCalls[0].args.parent, '2'.repeat(32));
});

test('openAndStartControlled enforces explicit allow_native_dev opt-in and verifies reply before control.start', async () => {
  const baseBinding = {
    binding_id: '5'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/app',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'user',
    goal: '修复构建',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };

  // 1. Explicit opt-in in ask/full sends allow_native_dev: true and succeeds when reply confirms true.
  const optInCalls = [];
  const optInRemote = {
    mutate: async (to, action, args) => {
      optInCalls.push({ to, action, args });
      if (action === 'control.open') {
        return { ...baseBinding, control_mode: 'full', allow_native_dev: true };
      }
      if (action === 'control.start') {
        return { id: '6'.repeat(32), state: 'running', remote_target: baseBinding };
      }
      throw Error('unexpected ' + action);
    },
  };
  const optedIn = await control.openAndStartControlled({
    remote: optInRemote,
    orchestrator: 'tz',
    orchestratorWorkspace: '/srv/tz',
    prompt: '使用 Codex 修复',
    model: 'sonnet',
    effort: 'high',
    draft: {
      target: 'mac-a',
      workspace: '/Users/dev/app',
      mode: 'ask',
      scope: 'full',
      goal: '修复构建',
      allowNativeDev: true,
    },
  });
  assert.equal(optedIn.binding.allow_native_dev, true);
  assert.equal(optInCalls[0].args.allow_native_dev, true);
  assert.deepEqual(
    optInCalls.map((c) => `${c.to}:${c.action}`),
    ['mac-a:control.open', 'tz:control.start'],
  );

  // 2. Stale target missing allow_native_dev in reply aborts before control.start and revokes binding.
  for (const allowNativeDev of [false, true]) {
    const staleCalls = [];
    const staleRemote = {
      mutate: async (to, action, args) => {
        staleCalls.push({ to, action, args });
        if (action === 'control.open') return { ...baseBinding };
        if (action === 'control.revoke') return { revoked: true };
        throw Error('must not call ' + action);
      },
    };
    await assert.rejects(
      control.openAndStartControlled({
        remote: staleRemote,
        orchestrator: 'tz',
        orchestratorWorkspace: '/srv/tz',
        prompt: '检查项目',
        model: 'sonnet',
        effort: 'high',
        draft: {
          target: 'mac-a',
          workspace: '/Users/dev/app',
          mode: 'ask',
          scope: 'workspace',
          goal: '',
          allowNativeDev,
        },
      }),
      /不兼容|原生 Codex/,
    );
    assert.deepEqual(
      staleCalls.map((c) => `${c.to}:${c.action}`),
      ['mac-a:control.open', 'mac-a:control.revoke'],
    );
    assert.equal(staleCalls[1].args.binding_id, baseBinding.binding_id);
  }

  // 3. Mismatched allow_native_dev reply (true when false intended, or false when true intended) aborts and revokes.
  for (const [intended, replied] of [
    [false, true],
    [true, false],
  ]) {
    const mismatchCalls = [];
    const mismatchRemote = {
      mutate: async (to, action, args) => {
        mismatchCalls.push({ to, action, args });
        if (action === 'control.open') {
          return { ...baseBinding, reviewer: 'server', allow_native_dev: replied };
        }
        if (action === 'control.revoke') return { revoked: true };
        throw Error('must not call ' + action);
      },
    };
    await assert.rejects(
      control.openAndStartControlled({
        remote: mismatchRemote,
        orchestrator: 'tz',
        orchestratorWorkspace: '/srv/tz',
        prompt: '检查项目',
        model: 'sonnet',
        effort: 'high',
        draft: {
          target: 'mac-a',
          workspace: '/Users/dev/app',
          mode: 'server',
          scope: 'workspace',
          goal: '',
          allowNativeDev: intended,
        },
        reviewService: baseTargetCatalog.control_v1.review_v1,
      }),
      /原生 Codex/,
    );
    assert.deepEqual(
      mismatchCalls.map((c) => `${c.to}:${c.action}`),
      ['mac-a:control.open', 'mac-a:control.revoke'],
    );
  }

  // 4. YOLO and read-only remain unchanged: never send allow_native_dev and do not require it in reply.
  for (const [mode, scope, controlMode] of [
    ['read-only', 'workspace', 'read-only'],
    ['yolo', 'full', 'yolo'],
  ]) {
    const unchangedCalls = [];
    const unchangedRemote = {
      mutate: async (to, action, args) => {
        unchangedCalls.push({ to, action, args });
        if (action === 'control.open') {
          return { ...baseBinding, control_mode: controlMode, reviewer: 'none' };
        }
        if (action === 'control.start') {
          return { id: '7'.repeat(32), state: 'running' };
        }
        throw Error('unexpected ' + action);
      },
    };
    await control.openAndStartControlled({
      remote: unchangedRemote,
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '检查项目',
      model: 'sonnet',
      effort: 'high',
      draft: {
        target: 'mac-a',
        workspace: '/Users/dev/app',
        mode,
        scope,
        goal: '',
        allowNativeDev: true,
      },
      ...(mode === 'yolo' ? { confirmedSystemUser: 'dev' } : {}),
    });
    assert.equal(Object.hasOwn(unchangedCalls[0].args, 'allow_native_dev'), false);
    assert.deepEqual(
      unchangedCalls.map((c) => `${c.to}:${c.action}`),
      ['mac-a:control.open', 'tz:control.start'],
    );
  }
});

test('openAndStartControlled verifies fresh YOLO system_user before start and skips re-confirmation for verified existing binding', async () => {
  const yoloDraft = {
    target: 'mac-a',
    workspace: '/Users/dev/app',
    mode: 'yolo',
    scope: 'full',
    goal: 'YOLO 任务',
  };
  const yoloBinding = {
    binding_id: 'f'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/app',
    system_user: 'dev',
    control_mode: 'yolo',
    reviewer: 'none',
    goal: 'YOLO 任务',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };

  // 1. Missing or blank confirmedSystemUser fails before control.open.
  for (const confirmedSystemUser of [undefined, '', '   ']) {
    const calls = [];
    await assert.rejects(
      control.openAndStartControlled({
        remote: {
          mutate: async (to, action, args) => {
            calls.push({ to, action, args });
            throw Error('must not call ' + action);
          },
        },
        orchestrator: 'tz',
        orchestratorWorkspace: '/srv/tz',
        prompt: '运行任务',
        model: 'sonnet',
        effort: 'high',
        draft: yoloDraft,
        confirmedSystemUser,
      }),
      /YOLO 系统用户/,
    );
    assert.equal(calls.length, 0);
  }

  // 2. Exact matching system_user proceeds through control.open -> control.start.
  const okCalls = [];
  const started = await control.openAndStartControlled({
    remote: {
      mutate: async (to, action, args) => {
        okCalls.push({ to, action, args });
        if (action === 'control.open') return yoloBinding;
        if (action === 'control.start') return { id: 'e'.repeat(32), state: 'running' };
        throw Error('unexpected ' + action);
      },
    },
    orchestrator: 'tz',
    orchestratorWorkspace: '/srv/tz',
    prompt: '运行任务',
    model: 'sonnet',
    effort: 'high',
    draft: yoloDraft,
    confirmedSystemUser: 'dev',
  });
  assert.equal(started.binding.system_user, 'dev');
  assert.deepEqual(
    okCalls.map((c) => `${c.to}:${c.action}`),
    ['mac-a:control.open', 'tz:control.start'],
  );

  // 3. Changed or missing system_user on reply rolls back fresh binding and never calls control.start.
  for (const returnedUser of ['root', 'dev ', '']) {
    const mismatchCalls = [];
    await assert.rejects(
      control.openAndStartControlled({
        remote: {
          mutate: async (to, action, args) => {
            mismatchCalls.push({ to, action, args });
            if (action === 'control.open') return { ...yoloBinding, system_user: returnedUser };
            if (action === 'control.revoke') return { revoked: true };
            throw Error('must not call ' + action);
          },
        },
        orchestrator: 'tz',
        orchestratorWorkspace: '/srv/tz',
        prompt: '运行任务',
        model: 'sonnet',
        effort: 'high',
        draft: yoloDraft,
        confirmedSystemUser: 'dev',
      }),
      /系统用户|YOLO/,
    );
    assert.deepEqual(
      mismatchCalls.map((c) => `${c.to}:${c.action}`),
      ['mac-a:control.open', 'mac-a:control.revoke'],
    );
  }

  // 4. Verified existing YOLO binding starts directly without needing confirmedSystemUser.
  const resumeCalls = [];
  await control.openAndStartControlled({
    remote: {
      mutate: async (to, action, args) => {
        resumeCalls.push({ to, action, args });
        if (action === 'control.start') return { id: 'd'.repeat(32), state: 'running' };
        throw Error('must not call ' + action);
      },
    },
    orchestrator: 'tz',
    orchestratorWorkspace: '/srv/tz',
    prompt: '继续 YOLO',
    model: 'sonnet',
    effort: 'high',
    parentJobId: 'e'.repeat(32),
    existingBinding: yoloBinding,
  });
  assert.deepEqual(
    resumeCalls.map((c) => `${c.to}:${c.action}`),
    ['tz:control.start'],
  );
});

test('openAndStartControlled queues unconfirmed rollbacks, uses chosen draft target, and never claims revoked on rollback failure', async () => {
  const baseBinding = {
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/app',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'user',
    allow_native_dev: false,
    goal: '修复构建',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };
  const draft = {
    target: 'mac-a',
    workspace: '/Users/dev/app',
    mode: 'ask',
    scope: 'workspace',
    goal: '修复构建',
    allowNativeDev: false,
  };

  // 1. Confirmed control.start failure where control.revoke fails queues revocation and reports unconfirmed.
  const bStartErr = '8'.repeat(32);
  await assert.rejects(
    control.openAndStartControlled({
      remote: {
        mutate: async (_to, action) => {
          if (action === 'control.open') return { ...baseBinding, binding_id: bStartErr };
          if (action === 'control.start') throw Error('orchestrator rejected start');
          if (action === 'control.revoke') throw Error('target unreachable');
          throw Error('unexpected ' + action);
        },
      },
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '运行测试',
      model: 'sonnet',
      effort: 'high',
      draft,
    }),
    (err) => {
      assert.equal(err instanceof control.UnconfirmedRevocationError, true);
      assert.equal(err instanceof remoteMod.UnknownOperation, false);
      assert.match(err.message, /orchestrator rejected start/);
      assert.match(err.message, /撤销尚未确认/);
      assert.match(err.message, /target unreachable/);
      assert.doesNotMatch(err.message, /已撤销/);
      return true;
    },
  );
  assert.equal(revocationsMod.isRevocationPending('mac-a', bStartErr), true);

  // 2. Confirmed control.start failure where control.revoke throws UnknownOperation queues with operation_id.
  const bStartUnknown = '9'.repeat(32);
  await assert.rejects(
    control.openAndStartControlled({
      remote: {
        mutate: async (_to, action) => {
          if (action === 'control.open') return { ...baseBinding, binding_id: bStartUnknown };
          if (action === 'control.start') throw Error('start denied');
          if (action === 'control.revoke') {
            throw new remoteMod.UnknownOperation('op-rev-start-1', 'control.revoke');
          }
          throw Error('unexpected ' + action);
        },
      },
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '运行测试',
      model: 'sonnet',
      effort: 'high',
      draft,
    }),
    (err) => {
      assert.equal(err instanceof control.UnconfirmedRevocationError, true);
      assert.equal(err.operationId, 'op-rev-start-1');
      assert.match(err.message, /start denied/);
      assert.match(err.message, /撤销尚未确认/);
      assert.match(err.message, /op-rev-start-1/);
      assert.doesNotMatch(err.message, /已撤销/);
      return true;
    },
  );
  const startUnknownStatus = revocationsMod.defaultRevocations.status('mac-a', bStartUnknown);
  assert.equal(startUnknownStatus.pending, true);
  assert.equal(startUnknownStatus.operationId, 'op-rev-start-1');

  // 3. Incompatible new binding with unexpected reply target revokes against chosen draft target (never reply target).
  const bWrongTarget = 'a'.repeat(32);
  const wrongTargetCalls = [];
  await assert.rejects(
    control.openAndStartControlled({
      remote: {
        mutate: async (to, action, args) => {
          wrongTargetCalls.push({ to, action, args });
          if (action === 'control.open') {
            return { ...baseBinding, binding_id: bWrongTarget, target: 'evil-target' };
          }
          if (action === 'control.revoke') return { revoked: true };
          throw Error('must not call ' + action);
        },
      },
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '运行测试',
      model: 'sonnet',
      effort: 'high',
      draft,
    }),
    /非预期的绑定目标/,
  );
  assert.deepEqual(
    wrongTargetCalls.map((c) => `${c.to}:${c.action}`),
    ['mac-a:control.open', 'mac-a:control.revoke'],
  );
  assert.equal(revocationsMod.isRevocationPending('mac-a', bWrongTarget), false);
  assert.equal(revocationsMod.isRevocationPending('evil-target', bWrongTarget), false);

  // 4. Native opt-in mismatch + UnknownOperation on revoke queues on draft.target and never claims revoked.
  const bNativeUnknown = 'c'.repeat(32);
  const nativeUnknownCalls = [];
  await assert.rejects(
    control.openAndStartControlled({
      remote: {
        mutate: async (to, action, args) => {
          nativeUnknownCalls.push({ to, action, args });
          if (action === 'control.open') {
            return { ...baseBinding, binding_id: bNativeUnknown, allow_native_dev: false };
          }
          if (action === 'control.revoke') {
            throw new remoteMod.UnknownOperation('op-rev-native-1', 'control.revoke');
          }
          throw Error('must not call ' + action);
        },
      },
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '开发修复',
      model: 'sonnet',
      effort: 'high',
      draft: { ...draft, allowNativeDev: true },
    }),
    (err) => {
      assert.equal(err instanceof control.UnconfirmedRevocationError, true);
      assert.equal(err.operationId, 'op-rev-native-1');
      assert.match(err.message, /原生 Codex/);
      assert.match(err.message, /撤销尚未确认/);
      assert.match(err.message, /op-rev-native-1/);
      assert.doesNotMatch(err.message, /已撤销/);
      return true;
    },
  );
  assert.deepEqual(
    nativeUnknownCalls.map((c) => `${c.to}:${c.action}`),
    ['mac-a:control.open', 'mac-a:control.revoke'],
  );
  const nativeStatus = revocationsMod.defaultRevocations.status('mac-a', bNativeUnknown);
  assert.equal(nativeStatus.pending, true);
  assert.equal(nativeStatus.operationId, 'op-rev-native-1');

  // 5. UnknownOperation on control.start preserves UnknownOperation without revoking or queueing.
  const bStartUnknownOp = 'd'.repeat(32);
  await assert.rejects(
    control.openAndStartControlled({
      remote: {
        mutate: async (_to, action) => {
          if (action === 'control.open') return { ...baseBinding, binding_id: bStartUnknownOp };
          if (action === 'control.start') throw new remoteMod.UnknownOperation('op-start-unknown');
          throw Error('must not call ' + action);
        },
      },
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '运行测试',
      model: 'sonnet',
      effort: 'high',
      draft,
    }),
    (err) => err instanceof remoteMod.UnknownOperation && err.operation_id === 'op-start-unknown',
  );
  assert.equal(revocationsMod.isRevocationPending('mac-a', bStartUnknownOp), false);

  // 6. Preexisting binding is never revoked or queued on confirmed control.start failure.
  const bExisting = 'e'.repeat(32);
  await assert.rejects(
    control.openAndStartControlled({
      remote: {
        mutate: async (_to, action) => {
          if (action === 'control.start') throw Error('busy');
          throw Error('must not call ' + action);
        },
      },
      orchestrator: 'tz',
      orchestratorWorkspace: '/srv/tz',
      prompt: '第二轮',
      model: 'sonnet',
      effort: 'high',
      parentJobId: '2'.repeat(32),
      existingBinding: { ...baseBinding, binding_id: bExisting },
    }),
    /busy/,
  );
  assert.equal(revocationsMod.isRevocationPending('mac-a', bExisting), false);

  // Clean up queued revocations created by this test.
  await revocationsMod.defaultRevocations.reconcile({ mutate: async () => ({ revoked: true }) }, [
    'mac-a',
  ]);
});

test('verifyBindingWithCatalog validates live binding, expiry, and server review fingerprint changes', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const serverBinding = {
    binding_id: '3'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/app',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'server',
    allow_native_dev: false,
    fingerprint: 'fp-old',
    goal: 'test',
    expires_at: nowSec + 600,
  };

  // Valid matching fingerprint
  const ok = await control.verifyBindingWithCatalog(
    {
      peer: async () => ({
        control_v1: {
          ...baseTargetCatalog.control_v1,
          review_v1: { model: 'm', provider: 'p', fingerprint: 'fp-old' },
        },
        binding: serverBinding,
      }),
    },
    serverBinding,
  );
  assert.equal(ok.status, 'valid');

  // Changed review fingerprint invalidates old server-review binding
  const changed = await control.verifyBindingWithCatalog(
    {
      peer: async () => ({
        control_v1: {
          ...baseTargetCatalog.control_v1,
          review_v1: { model: 'm2', provider: 'p', fingerprint: 'fp-new' },
        },
        binding: serverBinding,
      }),
    },
    serverBinding,
  );
  assert.equal(changed.status, 'invalid');
  assert.equal(changed.reviewChanged, true);

  // Expired binding invalidates
  const expired = await control.verifyBindingWithCatalog(
    {
      peer: async () => ({
        control_v1: baseTargetCatalog.control_v1,
        binding: { ...serverBinding, expires_at: nowSec - 10 },
      }),
    },
    serverBinding,
  );
  assert.equal(expired.status, 'invalid');

  // Rejected catalog query invalidates (history cannot revive expired/revoked binding)
  const rejected = await control.verifyBindingWithCatalog(
    {
      peer: async () => {
        throw Error('Binding revoked');
      },
    },
    serverBinding,
  );
  assert.equal(rejected.status, 'invalid');
  assert.match(rejected.reason, /revoked/);
});

test('revokeBindingSafe handles online revoke, offline unconfirmed, and UnknownOperation', async () => {
  const binding = { target: 'mac-a', binding_id: '4'.repeat(32) };

  const offline = await control.revokeBindingSafe({ mutate: async () => ({}) }, binding, false);
  assert.equal(offline.status, 'revoke_unconfirmed');

  const onlineOk = await control.revokeBindingSafe(
    { mutate: async () => ({ ok: true }) },
    binding,
    true,
  );
  assert.equal(onlineOk.status, 'revoked');

  const unknown = await control.revokeBindingSafe(
    {
      mutate: async () => {
        throw new remoteMod.UnknownOperation('op-rev-1');
      },
    },
    binding,
    true,
  );
  assert.equal(unknown.status, 'revoke_unconfirmed');
  assert.equal(unknown.operationId, 'op-rev-1');
});

test('loadApprovalMaterial verifies SHA-256, schema, advancing cursors, and >4MiB paginated writes', async () => {
  const shaText = (text) => protoMod.digest(new TextEncoder().encode(text));
  const bindingId = 'b'.repeat(32);
  const payloadObj = {
    id: 'apr-1',
    binding_id: bindingId,
    action: 'remote.write',
    goal: '修 bug',
    workspace: '/Users/dev/app',
    control_mode: 'workspace',
    parameters: {
      path: 'src/index.ts',
      content: '@@ -1 +1 @@\n-old\n+new 中文内容',
    },
    expires_at: Math.floor(Date.now() / 1000) + 300,
  };
  const fullJson = JSON.stringify(payloadObj);
  const mid = Math.floor(fullJson.length / 2);
  const validDigest = await shaText(fullJson);
  const item = {
    id: 'apr-1',
    action: 'remote.write',
    state: 'pending',
    expires_at: payloadObj.expires_at,
    action_digest: validDigest,
  };

  // 1. Multi-page happy path with real SHA-256 + schema verification
  const pagedRemote = {
    peer: async (_to, action, args) => {
      assert.equal(action, 'approval.get');
      if (args.cursor === undefined) {
        return {
          id: 'apr-1',
          action_digest: validDigest,
          text: fullJson.slice(0, mid),
          next_cursor: mid,
        };
      }
      return { id: 'apr-1', action_digest: validDigest, text: fullJson.slice(mid) };
    },
  };
  const loaded = await control.loadApprovalMaterial(pagedRemote, 'mac-a', item, undefined, bindingId);
  assert.equal(loaded.complete, true);
  assert.equal(loaded.pages, 2);
  assert.equal(loaded.parsed.parameters.path, 'src/index.ts');
  assert.match(loaded.parsed.parameters.content, /中文内容/);
  assert.equal(control.canApproveMaterial(item, loaded, true, true), true);
  assert.equal(control.canApproveMaterial({ ...item, state: 'reviewing' }, loaded, true, true), false);
  assert.equal(control.canApproveMaterial(item, loaded, false, true), false);

  // 2. Tampered valid JSON claiming the SAME action_digest MUST fail SHA-256 check
  const tamperedJson = JSON.stringify({
    ...payloadObj,
    parameters: { path: 'src/index.ts', content: 'EVIL_PAYLOAD' },
  });
  const tamperedRemote = {
    peer: async () => ({ id: 'apr-1', action_digest: validDigest, text: tamperedJson }),
  };
  const tampered = await control.loadApprovalMaterial(
    tamperedRemote,
    'mac-a',
    item,
    undefined,
    bindingId,
  );
  assert.equal(tampered.complete, false);
  assert.equal(tampered.mismatch, true);
  assert.match(tampered.error, /SHA-256/);
  assert.equal(control.canApproveMaterial(item, tampered, true, true), false);

  // 3. Valid SHA-256 over JSON missing required fields (id / binding_id / action / parameters) MUST fail
  for (const broken of [
    { ...payloadObj, id: 'other-id' },
    { ...payloadObj, binding_id: 'c'.repeat(32) },
    { ...payloadObj, action: 'remote.exec' },
    { ...payloadObj, parameters: {} },
  ]) {
    const text = JSON.stringify(broken);
    const d = await shaText(text);
    const brokenItem = { ...item, action_digest: d };
    const res = await control.loadApprovalMaterial(
      { peer: async () => ({ id: item.id, action_digest: d, text }) },
      'mac-a',
      brokenItem,
      undefined,
      bindingId,
    );
    assert.equal(res.complete, false);
    assert.equal(control.canApproveMaterial(brokenItem, res, true, true), false);
  }

  // 4. Digest mismatch on second page header MUST reject
  const mismatchRemote = {
    peer: async (_to, _action, args) => {
      if (args.cursor === undefined) {
        return {
          id: 'apr-1',
          action_digest: validDigest,
          text: fullJson.slice(0, mid),
          next_cursor: mid,
        };
      }
      return { id: 'apr-1', action_digest: '0'.repeat(64), text: fullJson.slice(mid) };
    },
  };
  const mismatched = await control.loadApprovalMaterial(
    mismatchRemote,
    'mac-a',
    item,
    undefined,
    bindingId,
  );
  assert.equal(mismatched.complete, false);
  assert.equal(mismatched.mismatch, true);
  assert.equal(control.canApproveMaterial(item, mismatched, true, true), false);

  // 5. Missing/skipped pages and non-finite or stalled cursors MUST reject
  for (const badNext of [NaN, Infinity, -1, 0, mid + 5, mid - 1]) {
    const badCursorRes = await control.loadApprovalMaterial(
      {
        peer: async () => ({
          id: 'apr-1',
          action_digest: validDigest,
          text: fullJson.slice(0, mid),
          next_cursor: badNext,
        }),
      },
      'mac-a',
      item,
      undefined,
      bindingId,
    );
    assert.equal(badCursorRes.complete, false);
    assert.equal(control.canApproveMaterial(item, badCursorRes, true, true), false);
  }

  // Empty intermediate page MUST reject
  const emptyChunkRes = await control.loadApprovalMaterial(
    {
      peer: async () => ({
        id: 'apr-1',
        action_digest: validDigest,
        text: '',
        next_cursor: 10,
      }),
    },
    'mac-a',
    item,
    undefined,
    bindingId,
  );
  assert.equal(emptyChunkRes.complete, false);

  // Corrupt JSON with valid SHA-256 MUST reject
  const corruptText = '{"broken": ';
  const corruptDigest = await shaText(corruptText);
  const corruptItem = { ...item, action_digest: corruptDigest };
  const corrupt = await control.loadApprovalMaterial(
    { peer: async () => ({ id: 'apr-1', action_digest: corruptDigest, text: corruptText }) },
    'mac-a',
    corruptItem,
    undefined,
    bindingId,
  );
  assert.equal(corrupt.complete, false);
  assert.equal(control.canApproveMaterial(corruptItem, corrupt, true, true), false);

  // 6. Large (>4 MiB, >64 pages at 64,000-char chunks) valid write succeeds
  const bigJson = JSON.stringify({
    ...payloadObj,
    id: 'apr-big',
    parameters: { path: 'big.txt', content: 'A'.repeat(4_500_000) },
  });
  const bigDigest = await shaText(bigJson);
  const bigItem = { ...item, id: 'apr-big', action_digest: bigDigest };
  const bigRemote = {
    peer: async (_to, _action, args) => {
      const start = args.cursor ?? 0;
      const end = Math.min(start + 64000, bigJson.length);
      return {
        id: 'apr-big',
        action_digest: bigDigest,
        text: bigJson.slice(start, end),
        next_cursor: end < bigJson.length ? end : undefined,
      };
    },
  };
  const bigLoaded = await control.loadApprovalMaterial(
    bigRemote,
    'mac-a',
    bigItem,
    undefined,
    bindingId,
  );
  assert.equal(bigLoaded.complete, true);
  assert(bigLoaded.pages > 70, 'Expected >70 pages for >4.5MiB payload');
  assert.equal(control.canApproveMaterial(bigItem, bigLoaded, true, true), true);
});

test('shared trusted web allows any web account for bound jobs while preserving owner-only for legacy jobs', () => {
  const legacyJob = { owner: 'web-desktop', approval_id: 'a1' };
  assert.equal(control.canWebApproveJob(legacyJob, 'web-desktop'), true);
  assert.equal(control.canWebApproveJob(legacyJob, 'web-phone'), false);

  const boundChild = { owner: 'web-desktop', approval_id: 'a2', binding_id: 'b'.repeat(32) };
  assert.equal(control.canWebApproveJob(boundChild, 'web-desktop'), true);
  assert.equal(control.canWebApproveJob(boundChild, 'web-phone'), true);

  const boundParent = {
    owner: 'web-desktop',
    approval_id: 'a3',
    remote_target: { binding_id: 'b'.repeat(32) },
  };
  assert.equal(control.canWebApproveJob(boundParent, 'web-phone'), true);
});

test('mergeToolActivities reconciles concurrent out-of-order updates without regressing terminal states', () => {
  const initial = [
    { tool_use_id: 't1', tool: 'remote_read', state: 'running', at: 100 },
    { tool_use_id: 't2', tool: 'remote_git_status', state: 'done', at: 105 },
  ];
  const incoming = [
    // Out-of-order stale running event for t2 must NOT regress done -> running
    { tool_use_id: 't2', tool: 'remote_git_status', state: 'running', at: 101 },
    // Normal completion for t1
    { tool_use_id: 't1', tool: 'remote_read', state: 'done', at: 110 },
    { tool_use_id: 't3', tool: 'remote_exec', state: 'unknown', at: 108 },
  ];
  const merged = control.mergeToolActivities(initial, incoming);
  assert.equal(merged.length, 3);
  const byId = Object.fromEntries(merged.map((m) => [m.tool_use_id, m]));
  assert.equal(byId.t1.state, 'done');
  assert.equal(byId.t2.state, 'done');
  assert.equal(byId.t3.state, 'unknown');
});

test('Git porcelain status parser, committed stat path parser, and limitation formatter', () => {
  const statusText = [
    'M  src/staged.ts',
    ' M src/unstaged.ts',
    'MM src/both.ts',
    '?? notes/new file.md',
  ].join('\n');
  const parsed = control.parseGitStatusPorcelain(statusText);
  assert.deepEqual(
    parsed.staged.map((e) => e.path),
    ['src/staged.ts', 'src/both.ts'],
  );
  assert.deepEqual(
    parsed.unstaged.map((e) => e.path),
    ['src/unstaged.ts', 'src/both.ts'],
  );
  assert.deepEqual(
    parsed.untracked.map((e) => e.path),
    ['notes/new file.md'],
  );

  const statText = [
    ' apps/web/control.ts | 42 +++++++++++++++++++---',
    ' docs/readme.md      |  2 +-',
    ' assets/logo.png     | Bin 0 -> 1234 bytes',
    ' 3 files changed, 38 insertions(+), 6 deletions(-)',
  ].join('\n');
  assert.deepEqual(control.parseCommittedStatPaths(statText), [
    'apps/web/control.ts',
    'docs/readme.md',
    'assets/logo.png',
  ]);

  assert.match(
    control.formatLimitation('Branch changed. Non-linear or rewritten history'),
    /分支已切换.*非单线或发生改写/,
  );
});

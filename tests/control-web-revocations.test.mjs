import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { createServer } from 'vite';

let server;
let revocations;
let control;
let remoteMod;
let FleetContext;
let TooltipProvider;
let WorkspaceMod;

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function makeDeniedStorage() {
  const deny = () => {
    throw Error('SecurityError: localStorage denied');
  };
  return { getItem: deny, setItem: deny, removeItem: deny };
}

test.before(async () => {
  // Minimal browser stubs so Workspace.tsx can be loaded and SSR-tested in Node.
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      matchMedia: () => ({
        matches: true,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout,
      clearTimeout,
    };
  }
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  revocations = await server.ssrLoadModule('/revocations.ts');
  control = await server.ssrLoadModule('/control.ts');
  remoteMod = await server.ssrLoadModule('/../../packages/protocol/remote.ts');
  ({ FleetContext } = await server.ssrLoadModule('/fleet.ts'));
  ({ TooltipProvider } = await server.ssrLoadModule('/components/ui/tooltip.tsx'));
  WorkspaceMod = await server.ssrLoadModule('/Workspace.tsx');
});

test.after(async () => {
  await server?.close();
});

test('records durable queue before network call, scoped by relay origin, with minimal fields only', async () => {
  const storage = makeMemoryStorage();
  const bindingId = 'a'.repeat(32);
  const managerA = revocations.createRevocationManager({
    scope: 'https://relay-a.example',
    storage,
    listenStorage: false,
  });
  const managerB = revocations.createRevocationManager({
    scope: 'https://relay-b.example',
    storage,
    listenStorage: false,
  });

  // 1. Offline revoke records durably without calling network
  let mutateCalls = 0;
  const offlineOutcome = await managerA.revoke(
    {
      mutate: async () => {
        mutateCalls++;
        return { revoked: true };
      },
    },
    'mac-a',
    bindingId,
    false,
  );
  assert.equal(mutateCalls, 0);
  assert.equal(offlineOutcome.status, 'revoke_unconfirmed');
  assert.equal(offlineOutcome.persisted, true);
  assert.equal(managerA.isPending('mac-a', bindingId), true);
  assert.equal(managerB.isPending('mac-a', bindingId), false);

  const keyA = revocations.revocationStorageKey('https://relay-a.example');
  const storedRaw = storage.getItem(keyA);
  assert.ok(storedRaw, 'expected persisted queue in localStorage');
  const stored = JSON.parse(storedRaw);
  assert.equal(stored.length, 1);
  assert.deepEqual(Object.keys(stored[0]).sort(), ['binding_id', 'operation_id', 'target']);
  assert.equal(stored[0].target, 'mac-a');
  assert.equal(stored[0].binding_id, bindingId);
  assert.match(stored[0].operation_id, /^[0-9a-f]{32}$/);

  // 2. Online revoke writes to storage BEFORE network call and clears only after confirmation
  const binding2 = 'b'.repeat(32);
  let sawPersistedBeforeReply = false;
  const onlineOutcome = await managerA.revoke(
    {
      mutate: async (to, action, args) => {
        assert.equal(to, 'mac-a');
        assert.equal(action, 'control.revoke');
        assert.equal(args.binding_id, binding2);
        const midFlight = JSON.parse(storage.getItem(keyA));
        sawPersistedBeforeReply = midFlight.some(
          (item) => item.binding_id === binding2 && item.operation_id === args.operation_id,
        );
        return { revoked: true, operation_id: args.operation_id };
      },
    },
    'mac-a',
    binding2,
    true,
  );
  assert.equal(sawPersistedBeforeReply, true);
  assert.equal(onlineOutcome.status, 'revoked');
  assert.equal(managerA.isPending('mac-a', binding2), false);
  assert.equal(managerA.isConfirmed('mac-a', binding2), true);
  // First offline entry must still be preserved
  assert.equal(managerA.isPending('mac-a', bindingId), true);
});

test('survives reload, reuses stable operation_id across network errors and UnknownOperation, clears only on confirmation', async () => {
  const storage = makeMemoryStorage();
  const bindingId = 'c'.repeat(32);
  let currentTime = 10_000;
  const clock = () => currentTime;

  // Tab 1 requests revoke while target offline
  const tab1 = revocations.createRevocationManager({
    scope: 'https://hub.example',
    storage,
    now: clock,
    listenStorage: false,
  });
  const initial = await tab1.revoke({ mutate: async () => ({}) }, 'mac-a', bindingId, false);
  assert.equal(initial.status, 'revoke_unconfirmed');
  const stableOpId = initial.operationId;

  // Simulate full page reload (new manager reading same storage)
  const tab2 = revocations.createRevocationManager({
    scope: 'https://hub.example',
    storage,
    now: clock,
    listenStorage: false,
  });
  assert.equal(tab2.isPending('mac-a', bindingId), true);

  // Reconciling while only another device is online must not call or clear mac-a
  const calls = [];
  const otherDelay = await tab2.reconcile(
    {
      mutate: async (to, action, args) => {
        calls.push({ to, action, args });
        return { revoked: true };
      },
    },
    ['other-box'],
  );
  assert.equal(otherDelay, null);
  assert.equal(calls.length, 0);
  assert.equal(tab2.isPending('mac-a', bindingId), true);

  // Target comes online but network fails -> never infer success, keep queue & operation_id
  const delay1 = await tab2.reconcile(
    {
      mutate: async (to, action, args) => {
        calls.push({ to, action, args });
        throw Error('连接已断开');
      },
    },
    ['mac-a'],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.operation_id, stableOpId);
  assert.equal(tab2.isPending('mac-a', bindingId), true);
  assert.equal(tab2.isConfirmed('mac-a', bindingId), false);
  assert.equal(delay1, 5000);

  // Calling reconcile before backoff expires must not loop rapidly
  currentTime += 1000;
  const skippedDelay = await tab2.reconcile(
    {
      mutate: async () => {
        calls.push({ unexpected: true });
        return { revoked: true };
      },
    },
    ['mac-a'],
  );
  assert.equal(calls.length, 1);
  assert.equal(skippedDelay, 4000);

  // After backoff expires, UnknownOperation must still keep queue & reuse same operation_id
  currentTime += 4000;
  const delay2 = await tab2.reconcile(
    {
      mutate: async (to, action, args) => {
        calls.push({ to, action, args });
        throw new remoteMod.UnknownOperation(args.operation_id, action);
      },
    },
    ['mac-a'],
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.operation_id, stableOpId);
  assert.equal(tab2.isPending('mac-a', bindingId), true);
  assert.equal(delay2, 10000);

  // Simulate another reload after UnknownOperation, then target confirms
  const tab3 = revocations.createRevocationManager({
    scope: 'https://hub.example',
    storage,
    now: clock,
    listenStorage: false,
  });
  const confirmedEntries = [];
  const finalDelay = await tab3.reconcile(
    {
      mutate: async (to, action, args) => {
        calls.push({ to, action, args });
        return {
          status: 'done',
          binding_id: args.binding_id,
          revoked: true,
          operation_id: args.operation_id,
        };
      },
    },
    ['mac-a'],
    { onConfirmed: (entry) => confirmedEntries.push(entry) },
  );
  assert.equal(finalDelay, null);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args.operation_id, stableOpId);
  assert.equal(confirmedEntries.length, 1);
  assert.equal(confirmedEntries[0].binding_id, bindingId);
  assert.equal(tab3.isPending('mac-a', bindingId), false);
  assert.equal(tab3.isConfirmed('mac-a', bindingId), true);
  assert.equal(storage.getItem(revocations.revocationStorageKey('https://hub.example')), null);
});

test('caps exponential backoff, supports manual retry, deduplicates in-flight, and handles storage denial', async () => {
  let currentTime = 1_000;
  const bindingId = 'd'.repeat(32);

  // 1. Storage denial still tracks pending revocation in memory and reconciles
  const deniedManager = revocations.createRevocationManager({
    scope: 'https://private.example',
    storage: makeDeniedStorage(),
    now: () => currentTime,
    baseDelayMs: 5000,
    maxDelayMs: 60000,
    listenStorage: false,
  });
  const offlineRes = await deniedManager.revoke({ mutate: async () => ({}) }, 'mac-a', bindingId, false);
  assert.equal(offlineRes.status, 'revoke_unconfirmed');
  assert.equal(offlineRes.persisted, false);
  assert.equal(deniedManager.status('mac-a', bindingId).storageDenied, true);
  assert.equal(deniedManager.isPending('mac-a', bindingId), true);

  // Repeated failures back off exponentially and cap at 60s
  const expectedDelays = [5000, 10000, 20000, 40000, 60000, 60000];
  const seenOpIds = new Set();
  for (const expected of expectedDelays) {
    const delay = await deniedManager.reconcile(
      {
        mutate: async (_to, _action, args) => {
          seenOpIds.add(args.operation_id);
          throw Error('timeout');
        },
      },
      ['mac-a'],
    );
    assert.equal(delay, expected);
    currentTime += expected;
  }
  assert.equal(seenOpIds.size, 1);

  // Manual retry bypasses backoff immediately and reuses the same operation_id
  currentTime -= 30000; // Still inside backoff window
  let manualOpId;
  const manualRes = await deniedManager.revoke(
    {
      mutate: async (_to, _action, args) => {
        manualOpId = args.operation_id;
        return { revoked: true };
      },
    },
    'mac-a',
    bindingId,
    true,
  );
  assert.equal(manualRes.status, 'revoked');
  assert.equal(manualOpId, offlineRes.operationId);
  assert.equal(deniedManager.isPending('mac-a', bindingId), false);
  assert.equal(deniedManager.isConfirmed('mac-a', bindingId), true);

  // 2. Concurrent revoke + reconcile deduplicates in-flight network call
  const storage = makeMemoryStorage();
  const mgr = revocations.createRevocationManager({
    scope: 'https://dedup.example',
    storage,
    listenStorage: false,
  });
  let resolveMutate;
  let callCount = 0;
  const slowRemote = {
    mutate: () => {
      callCount++;
      return new Promise((resolve) => {
        resolveMutate = resolve;
      });
    },
  };
  const p1 = mgr.revoke(slowRemote, 'mac-a', 'e'.repeat(32), true);
  const p2 = mgr.reconcile(slowRemote, ['mac-a']);
  assert.equal(callCount, 1);
  assert.equal(mgr.status('mac-a', 'e'.repeat(32)).inFlight, true);
  resolveMutate({ revoked: true });
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.status, 'revoked');
  assert.equal(res2, null);
  assert.equal(callCount, 1);
});

test('preserves concurrent cross-tab queues and requires positive target confirmation per tab', async () => {
  const storage = makeMemoryStorage();
  const b1 = '1'.repeat(32);
  const b2 = '2'.repeat(32);

  const tabA = revocations.createRevocationManager({
    scope: 'https://tabs.example',
    storage,
    listenStorage: false,
  });
  const tabB = revocations.createRevocationManager({
    scope: 'https://tabs.example',
    storage,
    listenStorage: false,
  });

  const { entry: b1Entry } = tabA.enqueue('mac-a', b1);
  tabB.enqueue('mac-b', b2);

  // Tab B's enqueue must read-merge-write and preserve Tab A's b1
  const stored = JSON.parse(storage.getItem(revocations.revocationStorageKey('https://tabs.example')));
  assert.equal(stored.length, 2);

  const appliedOps = new Set();
  let sideEffects = 0;
  const calls = [];
  const targetRemote = {
    mutate: async (to, action, args) => {
      assert.equal(to, 'mac-a');
      assert.equal(action, 'control.revoke');
      calls.push({ to, action, args });
      if (!appliedOps.has(args.operation_id)) {
        appliedOps.add(args.operation_id);
        sideEffects++;
      }
      return {
        status: 'done',
        binding_id: args.binding_id,
        revoked: true,
        operation_id: args.operation_id,
      };
    },
  };

  // Tab A confirms b1 -> b2 remains in storage, while Tab B never treats disappearance as confirmation
  await tabA.reconcile(targetRemote, ['mac-a']);
  assert.equal(tabA.isConfirmed('mac-a', b1), true);
  assert.equal(tabA.isPending('mac-b', b2), true);

  tabB.syncFromStorage();
  assert.equal(tabB.isPending('mac-a', b1), true);
  assert.equal(tabB.isConfirmed('mac-a', b1), false);
  assert.equal(tabB.isPending('mac-b', b2), true);

  // Tab B reconciles against a positive target reply using the same operation_id (idempotent, no duplicate side effect)
  await tabB.reconcile(targetRemote, ['mac-a']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.operation_id, b1Entry.operation_id);
  assert.equal(calls[1].args.operation_id, b1Entry.operation_id);
  assert.equal(calls[1].args.binding_id, b1);
  assert.equal(sideEffects, 1);
  assert.equal(tabB.isPending('mac-a', b1), false);
  assert.equal(tabB.isConfirmed('mac-a', b1), true);
  assert.equal(tabB.isPending('mac-b', b2), true);
  assert.equal(tabB.isConfirmed('mac-b', b2), false);
});

test('exported enqueueRevocation helper persists optional operation_id and disables YOLO reuse in Workspace', async () => {
  const origStorage = globalThis.localStorage;
  const origLocation = globalThis.location;
  const storage = makeMemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://helper.example' },
    configurable: true,
    writable: true,
  });

  try {
    const bindingId = 'f'.repeat(32);
    const customOp = '9'.repeat(32);
    const first = revocations.enqueueRevocation('mac-a', bindingId, customOp);
    assert.equal(first.persisted, true);
    assert.equal(first.entry.operation_id, customOp);
    assert.equal(revocations.isRevocationPending('mac-a', bindingId), true);

    // Re-enqueuing without operation_id preserves the stable operation_id
    const second = revocations.enqueueRevocation('mac-a', bindingId);
    assert.equal(second.entry.operation_id, customOp);

    // Verify Workspace renders revoke_unconfirmed and disables reuse for a pending YOLO binding even when online
    const yoloBinding = {
      binding_id: bindingId,
      orchestrator: 'tz',
      target: 'mac-a',
      workspace: '/Users/dev/app',
      system_user: 'dev',
      control_mode: 'yolo',
      reviewer: 'none',
      goal: 'secret-goal-never-stored',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    const storedText = storage.getItem(revocations.revocationStorageKey('https://helper.example'));
    assert.doesNotMatch(storedText, /secret-goal-never-stored/);

    const yoloJob = {
      id: '7'.repeat(32),
      title: 'YOLO 任务',
      kind: 'agent',
      agent: 'claude',
      state: 'done',
      pid: null,
      version: 'v1',
      device: 'tz',
      owner: 'web-desktop',
      started: Math.floor(Date.now() / 1000),
      remote_target: yoloBinding,
    };
    const memory = new Map([
      [
        'tz',
        {
          tab: 'agent',
          job: yoloJob,
          historySource: 'hub',
          railView: 'conversations',
          drafts: new Map([[yoloJob.id, { prompt: '继续执行', attachments: [], mentionMode: 'auto' }]]),
        },
      ],
    ]);
    const devices = [
      { name: 'tz', alias: '调度机', online: true, os: 'linux' },
      { name: 'mac-a', alias: '工作站', online: true, os: 'darwin' },
    ];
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
        project: '/Users/dev/app',
        commands: [],
        control_v1: {
          enabled: true,
          strict_remote: false,
          allow_yolo: true,
          system_user: 'dev',
          workspace_roots: ['/Users/dev/app'],
          workspace_exec: false,
        },
        agents: { codex: { models: ['gpt-5'], efforts: ['high'] } },
      },
    };
    const remote = {
      cfg: { name: 'web-desktop', peers: {}, library: '' },
      peer: async () => ({}),
      mutate: async () => ({}),
    };
    const fleetValue = {
      overview: false,
      showOverview: () => {},
      devices,
      connected: true,
      target: 'tz',
      remote,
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

    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(
          MemoryRouter,
          { initialEntries: [`/device/tz/task/${yoloJob.id}`] },
          React.createElement(
            FleetContext.Provider,
            { value: fleetValue },
            React.createElement(WorkspaceMod.Workspace, {
              memory,
              tab: 'agent',
              itemId: yoloJob.id,
              target: 'tz',
              devices,
              connected: true,
              online: true,
              remote,
              toast: () => {},
              choose: () => {},
              refreshDevices: () => {},
              logout: () => {},
            }),
          ),
        ),
      ),
    );
    assert.match(html, /撤销未确认/);
    assert.match(html, /重试解除/);
    assert.match(html, /id="delegate"[^>]*disabled=""/);

    // Direct control validation also blocks YOLO reuse while revoke_unconfirmed
    const validation = control.validateControlStart({
      orchestratorCatalog: catalogs.tz,
      targetDevice: devices[1],
      targetCatalog: catalogs['mac-a'],
      draft: control.defaultControlDraft(),
      boundJob: yoloJob,
      verification: { status: 'revoke_unconfirmed', binding: yoloBinding },
      attachmentsCount: 0,
      hasDirectMention: false,
      prompt: '继续执行',
    });
    assert.equal(validation.ok, false);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      value: origStorage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'location', {
      value: origLocation,
      configurable: true,
      writable: true,
    });
  }
});

test('Workspace mergeJobRead hydrates stripped summaries once without churning same-version reads', () => {
  const hydrated = new WeakSet();
  const strippedRow = {
    id: 'a'.repeat(32),
    title: '任务',
    kind: 'agent',
    state: 'running',
    pid: 10,
    version: 'v1',
    device: 'tz',
    owner: 'web-desktop',
    started: 1,
    remote_target: { binding_id: 'b'.repeat(32), target: 'mac-a', goal: '' },
  };
  const firstRead = {
    ...strippedRow,
    activity: [{ tool_use_id: 't1', tool: 'remote_read', state: 'done', at: 10 }],
    remote_target: { binding_id: 'b'.repeat(32), target: 'mac-a', goal: '修复测试' },
  };
  const secondSameVersionRead = {
    ...firstRead,
  };
  const nextVersionRead = {
    ...firstRead,
    version: 'v2',
    state: 'done',
  };

  // 1. First job.read replaces stripped summary even with identical version
  const afterFirst = WorkspaceMod.mergeJobRead(strippedRow, firstRead, hydrated);
  assert.equal(afterFirst, firstRead);
  assert.equal(afterFirst.activity.length, 1);
  assert.equal(afterFirst.remote_target.goal, '修复测试');

  // 2. Subsequent same-version job.read returns exact previous reference (no verify/render churn)
  const afterSecond = WorkspaceMod.mergeJobRead(afterFirst, secondSameVersionRead, hydrated);
  assert.equal(afterSecond, firstRead);

  // 3. New version replaces hydrated job
  const afterThird = WorkspaceMod.mergeJobRead(afterSecond, nextVersionRead, hydrated);
  assert.equal(afterThird, nextVersionRead);

  // 4. Mismatched job ID is ignored
  const otherJob = { ...nextVersionRead, id: '9'.repeat(32) };
  assert.equal(WorkspaceMod.mergeJobRead(afterThird, otherJob, hydrated), afterThird);
});

test('Workspace fleetHasApproval detects pending FleetStatus.file_approvals on online devices', () => {
  const onlineDevices = [
    { name: 'tz', alias: '调度机', online: true, os: 'linux' },
    { name: 'mac-a', alias: '工作站', online: true, os: 'darwin' },
  ];
  const fileApprovalStatus = {
    project: '/Users/dev/app',
    jobs: [],
    file_approvals: [
      {
        id: 'fa-1',
        binding_id: 'b'.repeat(32),
        action: 'remote.write',
        action_digest: '0'.repeat(64),
        expires_at: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  };

  assert.equal(
    WorkspaceMod.fleetHasApproval(
      onlineDevices,
      (name) => (name === 'mac-a' ? fileApprovalStatus : { project: '/srv/tz', jobs: [] }),
      'web-phone',
    ),
    true,
  );

  // Offline device with stale file_approvals does not count
  assert.equal(
    WorkspaceMod.fleetHasApproval(
      [
        { name: 'tz', alias: '调度机', online: true, os: 'linux' },
        { name: 'mac-a', alias: '工作站', online: false, os: 'darwin' },
      ],
      (name) => (name === 'mac-a' ? fileApprovalStatus : { project: '/srv/tz', jobs: [] }),
      'web-phone',
    ),
    false,
  );

  // Empty file_approvals and no approvable jobs -> false
  assert.equal(
    WorkspaceMod.fleetHasApproval(
      onlineDevices,
      () => ({ project: '/srv/tz', jobs: [], file_approvals: [] }),
      'web-phone',
    ),
    false,
  );
});

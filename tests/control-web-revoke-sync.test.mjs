import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';

let server;
let revocationsMod;
let controlPanelMod;

test.before(async () => {
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  revocationsMod = await server.ssrLoadModule('/revocations.ts');
  controlPanelMod = await server.ssrLoadModule('/ControlPanel.tsx');
});

test.after(async () => {
  await server?.close();
});

function createTrackedStorage() {
  const data = new Map();
  let setCalls = 0;
  let removeCalls = 0;
  return {
    data,
    get setCalls() {
      return setCalls;
    },
    get removeCalls() {
      return removeCalls;
    },
    resetCounts() {
      setCalls = 0;
      removeCalls = 0;
    },
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      setCalls++;
      data.set(key, String(value));
    },
    removeItem(key) {
      removeCalls++;
      data.delete(key);
    },
    clear() {
      data.clear();
    },
  };
}

test('syncFromStorage preserves and re-persists pending revocations after storage clear without confirming or looping', async () => {
  const { createRevocationManager, revocationStorageKey } = revocationsMod;
  const storage = createTrackedStorage();
  const scope = 'https://relay.example.test';
  const storageKey = revocationStorageKey(scope);
  let seq = 0;
  const manager = createRevocationManager({
    scope,
    storage,
    listenStorage: false,
    generateId: () => `op-${++seq}`,
  });

  const outcome = await manager.revoke(
    {
      mutate: async () => {
        throw Error('offline should not mutate');
      },
    },
    'mac-a',
    'binding-1',
    false,
  );
  assert.equal(outcome.status, 'revoke_unconfirmed');
  assert.equal(outcome.operationId, 'op-1');
  assert.equal(outcome.persisted, true);
  assert.equal(manager.isPending('mac-a', 'binding-1'), true);
  assert.equal(manager.isConfirmed('mac-a', 'binding-1'), false);

  // External clear/removal must NOT mark confirmed or drop local pending.
  storage.clear();
  storage.resetCounts();

  manager.syncFromStorage();
  assert.equal(manager.isPending('mac-a', 'binding-1'), true);
  assert.equal(manager.isConfirmed('mac-a', 'binding-1'), false);
  assert.equal(manager.status('mac-a', 'binding-1').operationId, 'op-1');
  assert.equal(storage.setCalls, 1);
  assert.deepEqual(JSON.parse(storage.getItem(storageKey)), [
    { target: 'mac-a', binding_id: 'binding-1', operation_id: 'op-1' },
  ]);

  // Repeated syncFromStorage calls must not rewrite storage (no rapid loop).
  for (let i = 0; i < 5; i++) {
    manager.syncFromStorage();
  }
  assert.equal(storage.setCalls, 1);

  // Failed remote.mutate still keeps pending; only a positive reply confirms and clears storage.
  let failCalls = 0;
  await manager.reconcile(
    {
      mutate: async () => {
        failCalls++;
        throw Error('temporary timeout');
      },
    },
    ['mac-a'],
  );
  assert.equal(failCalls, 1);
  assert.equal(manager.isPending('mac-a', 'binding-1'), true);
  assert.equal(manager.isConfirmed('mac-a', 'binding-1'), false);

  manager.resetBackoffForTarget('mac-a');
  const sent = [];
  await manager.reconcile(
    {
      mutate: async (to, action, args) => {
        sent.push({ to, action, args });
        return { revoked: true };
      },
    },
    ['mac-a'],
  );
  assert.deepEqual(sent, [
    {
      to: 'mac-a',
      action: 'control.revoke',
      args: { binding_id: 'binding-1', operation_id: 'op-1' },
    },
  ]);
  assert.equal(manager.isPending('mac-a', 'binding-1'), false);
  assert.equal(manager.isConfirmed('mac-a', 'binding-1'), true);
  assert.equal(storage.getItem(storageKey), null);
});

test('syncFromStorage preserves pending items and heals corrupted JSON without rapid loops', async () => {
  const { createRevocationManager, revocationStorageKey } = revocationsMod;
  const storage = createTrackedStorage();
  const scope = 'https://relay.corrupt.test';
  const storageKey = revocationStorageKey(scope);
  const manager = createRevocationManager({
    scope,
    storage,
    listenStorage: false,
    generateId: () => 'op-corrupt-1',
  });

  manager.enqueue('mac-a', 'binding-corrupt');
  storage.data.set(storageKey, '{not valid json');
  storage.resetCounts();

  manager.syncFromStorage();
  assert.equal(manager.isPending('mac-a', 'binding-corrupt'), true);
  assert.equal(manager.isConfirmed('mac-a', 'binding-corrupt'), false);
  assert.equal(storage.setCalls, 1);
  assert.deepEqual(JSON.parse(storage.getItem(storageKey)), [
    { target: 'mac-a', binding_id: 'binding-corrupt', operation_id: 'op-corrupt-1' },
  ]);

  // Repeated sync after healing produces zero extra writes.
  manager.syncFromStorage();
  manager.syncFromStorage();
  assert.equal(storage.setCalls, 1);

  // Non-array JSON is also treated as corrupt and healed once.
  storage.data.set(storageKey, '{"bad":true}');
  manager.syncFromStorage();
  assert.equal(manager.isPending('mac-a', 'binding-corrupt'), true);
  assert.equal(manager.isConfirmed('mac-a', 'binding-corrupt'), false);
  assert.equal(storage.setCalls, 2);
  assert.deepEqual(JSON.parse(storage.getItem(storageKey)), [
    { target: 'mac-a', binding_id: 'binding-corrupt', operation_id: 'op-corrupt-1' },
  ]);

  // An empty manager must not write on corrupt storage.
  const emptyStorage = createTrackedStorage();
  emptyStorage.data.set(storageKey, '{corrupt');
  const emptyManager = createRevocationManager({
    scope,
    storage: emptyStorage,
    listenStorage: false,
  });
  emptyStorage.resetCounts();
  emptyManager.syncFromStorage();
  assert.equal(emptyStorage.setCalls, 0);
  assert.equal(emptyStorage.removeCalls, 0);
});

test('multi-tab sync recovers concurrent overwrites, handles clear events, and avoids confirm ping-pong loops', async () => {
  const { createRevocationManager, revocationStorageKey } = revocationsMod;
  const scope = 'https://relay.tabs.test';
  const storageKey = revocationStorageKey(scope);
  const shared = createTrackedStorage();
  const tabListeners = new Map();
  let activeWindowTab = null;

  function makeTabStorage(tabId) {
    return {
      getItem: (key) => shared.getItem(key),
      setItem: (key, value) => {
        shared.setItem(key, value);
        for (const [otherId, listeners] of tabListeners) {
          if (otherId === tabId) continue;
          for (const fn of listeners) fn({ key, newValue: String(value) });
        }
      },
      removeItem: (key) => {
        shared.removeItem(key);
        for (const [otherId, listeners] of tabListeners) {
          if (otherId === tabId) continue;
          for (const fn of listeners) fn({ key, newValue: null });
        }
      },
    };
  }

  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener(type, fn) {
      if (type !== 'storage') return;
      const set = tabListeners.get(activeWindowTab) ?? new Set();
      set.add(fn);
      tabListeners.set(activeWindowTab, set);
    },
    removeEventListener(type, fn) {
      if (type !== 'storage') return;
      for (const set of tabListeners.values()) set.delete(fn);
    },
  };

  let tabA;
  let tabB;
  try {
    activeWindowTab = 'tabA';
    tabA = createRevocationManager({
      scope,
      storage: makeTabStorage('tabA'),
      generateId: () => 'op-tab-a',
    });
    activeWindowTab = 'tabB';
    tabB = createRevocationManager({
      scope,
      storage: makeTabStorage('tabB'),
      generateId: () => 'op-tab-b',
    });

    // 1. Simulate concurrent array overwrite race: Tab A has b1, Tab B overwrites disk with only [b2].
    tabA.enqueue('mac-a', 'b1');
    shared.resetCounts();

    // Direct overwrite simulating Tab B's stale read-modify-write, then notify Tab A.
    const staleB = [{ target: 'mac-a', binding_id: 'b2', operation_id: 'op-tab-b' }];
    shared.data.set(storageKey, JSON.stringify(staleB));
    for (const fn of tabListeners.get('tabA') ?? []) {
      fn({ key: storageKey, newValue: JSON.stringify(staleB) });
    }

    // Tab A merged b2 and re-persisted [b1, b2]; Tab B saw [b1, b2] and did NOT write again.
    assert.equal(shared.setCalls, 1);
    assert.equal(tabA.isPending('mac-a', 'b1'), true);
    assert.equal(tabA.isPending('mac-a', 'b2'), true);
    assert.equal(tabB.isPending('mac-a', 'b1'), true);
    assert.equal(tabB.isPending('mac-a', 'b2'), true);
    assert.equal(JSON.parse(shared.getItem(storageKey)).length, 2);

    // 2. Cross-tab localStorage.clear() delivers event.key === null: both tabs preserve and recover.
    shared.clear();
    shared.resetCounts();
    for (const listeners of tabListeners.values()) {
      for (const fn of listeners) fn({ key: null, newValue: null });
    }
    assert.equal(tabA.isPending('mac-a', 'b1'), true);
    assert.equal(tabB.isPending('mac-a', 'b1'), true);
    assert.equal(tabA.isConfirmed('mac-a', 'b1'), false);
    assert.equal(tabB.isConfirmed('mac-a', 'b1'), false);
    assert.equal(shared.setCalls, 1);
    assert.equal(JSON.parse(shared.getItem(storageKey)).length, 2);

    // 3. Tab A confirms b1 via positive remote.mutate reply while Tab B has not yet confirmed b1.
    shared.resetCounts();
    const callsA = [];
    await tabA.reconcile(
      {
        mutate: async (to, action, args) => {
          callsA.push({ to, action, args });
          if (args.binding_id === 'b1') return { revoked: true };
          throw Error('still offline for b2');
        },
      },
      ['mac-a'],
    );
    assert.equal(callsA.length, 2);
    assert.equal(tabA.isConfirmed('mac-a', 'b1'), true);
    assert.equal(tabA.isPending('mac-a', 'b1'), false);

    // Tab B must NOT confirm b1 solely from disk disappearance; it re-persists b1 once.
    // Tab A ignores b1 (already confirmed) and does NOT write back -> no ping-pong loop!
    assert.equal(tabB.isPending('mac-a', 'b1'), true);
    assert.equal(tabB.isConfirmed('mac-a', 'b1'), false);
    assert.equal(tabB.status('mac-a', 'b1').operationId, 'op-tab-a');
    assert.equal(tabA.isConfirmed('mac-a', 'b1'), true);
    assert.equal(tabA.isPending('mac-a', 'b1'), false);
    // Only 2 writes total: Tab A's confirm write ([b2]) + Tab B's single re-persist ([b1, b2]).
    assert.equal(shared.setCalls, 2);

    // 4. Tab B repeats control.revoke with the same operation_id and confirms on positive reply.
    const callsB = [];
    await tabB.reconcile(
      {
        mutate: async (to, action, args) => {
          callsB.push({ to, action, args });
          if (args.binding_id === 'b1') return { revoked: true };
          throw Error('still offline for b2');
        },
      },
      ['mac-a'],
    );
    const b1Call = callsB.find((c) => c.args.binding_id === 'b1');
    assert.equal(b1Call?.args.operation_id, 'op-tab-a');
    assert.equal(tabB.isConfirmed('mac-a', 'b1'), true);
    assert.equal(tabB.isPending('mac-a', 'b1'), false);
    assert.deepEqual(
      JSON.parse(shared.getItem(storageKey)).map((i) => i.binding_id),
      ['b2'],
    );
  } finally {
    tabA?.dispose();
    tabB?.dispose();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('ControlPanel child continuation scopes selection and draft clearing to the original child', () => {
  const { resolveSelectedChildOnCreate, shouldClearChildDraftOnSettle } = controlPanelMod;

  // Still viewing child A when A's continuation resolves -> select new child A2.
  assert.equal(resolveSelectedChildOnCreate('child-a', 'child-a', 'child-a2'), 'child-a2');

  // Switched from A to B while A's resume request was pending -> keep B selected.
  assert.equal(resolveSelectedChildOnCreate('child-b', 'child-a', 'child-a2'), 'child-b');

  // Navigated back to jobs list while A's resume was pending -> stay on list (null).
  assert.equal(resolveSelectedChildOnCreate(null, 'child-a', 'child-a2'), null);

  // Launched one-click review from list: stays on list -> selects new child; opened B -> keeps B.
  assert.equal(resolveSelectedChildOnCreate(null, null, 'review-1'), 'review-1');
  assert.equal(resolveSelectedChildOnCreate('child-b', null, 'review-1'), 'child-b');

  // Draft input clearing is strictly scoped to mounted + same binding + same child.
  assert.equal(shouldClearChildDraftOnSettle(true, 'bind-1', 'bind-1', 'child-a', 'child-a'), true);
  assert.equal(shouldClearChildDraftOnSettle(true, 'bind-1', 'bind-1', 'child-b', 'child-a'), false);
  assert.equal(shouldClearChildDraftOnSettle(false, 'bind-1', 'bind-1', 'child-a', 'child-a'), false);
  assert.equal(shouldClearChildDraftOnSettle(true, 'bind-2', 'bind-1', 'child-a', 'child-a'), false);
});

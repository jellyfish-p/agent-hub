import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from 'react';
import { id } from '../../packages/protocol/index.js';
import { UnknownOperation, type Remote } from '../../packages/protocol/remote.js';
import type { Device } from './types';

export const REVOCATION_STORAGE_PREFIX = 'agent-hub:pending-revocations:v1:';
const DEFAULT_BASE_DELAY_MS = 5_000;
const DEFAULT_MAX_DELAY_MS = 60_000;

export type PendingRevocation = {
  target: string;
  binding_id: string;
  operation_id: string;
};

export type RevocationOutcome = {
  status: 'revoked' | 'revoke_unconfirmed';
  operationId: string;
  error?: string;
  persisted: boolean;
};

export type RevocationStatus = {
  pending: boolean;
  confirmed: boolean;
  inFlight: boolean;
  operationId?: string;
  error?: string;
  storageDenied: boolean;
};

export type RevocationSnapshot = {
  pending: ReadonlyMap<string, PendingRevocation>;
  confirmed: ReadonlySet<string>;
  inFlight: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
  storageDenied: boolean;
};

export type RevocationStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type RevocationManagerOptions = {
  scope?: string | (() => string);
  storage?: RevocationStorage | null | (() => RevocationStorage | null);
  now?: () => number;
  generateId?: () => string;
  baseDelayMs?: number;
  maxDelayMs?: number;
  listenStorage?: boolean;
};

export function defaultRelayScope(): string {
  try {
    if (
      typeof location !== 'undefined' &&
      typeof location.origin === 'string' &&
      location.origin &&
      location.origin !== 'null'
    ) {
      return location.origin;
    }
  } catch {
    /* Location may be unavailable in restricted contexts. */
  }
  return 'default';
}

export function revocationStorageKey(scope = defaultRelayScope()): string {
  return REVOCATION_STORAGE_PREFIX + scope;
}

export function revocationKey(target: string, binding_id: string): string {
  return JSON.stringify([target, binding_id]);
}

function browserStorage(): RevocationStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function normalizeOperationId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function sanitizeStored(raw: unknown, generateId: () => string): PendingRevocation[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const items: PendingRevocation[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const target = typeof record.target === 'string' ? record.target.trim() : '';
    const binding_id = typeof record.binding_id === 'string' ? record.binding_id.trim() : '';
    if (!target || !binding_id) continue;
    const key = revocationKey(target, binding_id);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      target,
      binding_id,
      operation_id: normalizeOperationId(record.operation_id) ?? generateId(),
    });
  }
  return items;
}

function formatRevokeError(error: unknown, operationId: string): string {
  if (error instanceof UnknownOperation) {
    const idText = error.operation_id || operationId;
    return `撤销结果未知（操作 ID：${idText}），请勿盲目认为已停止，恢复连接后将自动核对`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function createRevocationManager(options: RevocationManagerOptions = {}) {
  const resolveScope =
    typeof options.scope === 'function'
      ? options.scope
      : typeof options.scope === 'string'
        ? () => options.scope as string
        : defaultRelayScope;
  const resolveStorage =
    typeof options.storage === 'function'
      ? options.storage
      : options.storage !== undefined
        ? () => options.storage as RevocationStorage | null
        : browserStorage;
  const now = options.now ?? (() => Date.now());
  const generateId = options.generateId ?? id;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;

  const pending = new Map<string, PendingRevocation>();
  const persistedKeys = new Set<string>();
  const confirmed = new Set<string>();
  const inFlight = new Map<string, Promise<RevocationOutcome>>();
  const errors = new Map<string, string>();
  const backoff = new Map<string, { attempts: number; nextAttemptAt: number }>();
  const listeners = new Set<() => void>();
  let storageDenied = false;
  let activeScope = resolveScope();

  function buildSnapshot(): RevocationSnapshot {
    return {
      pending: new Map(pending),
      confirmed: new Set(confirmed),
      inFlight: new Set(inFlight.keys()),
      errors: new Map(errors),
      storageDenied,
    };
  }

  let snapshot = buildSnapshot();

  function emit() {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  }

  function getStorageKey() {
    return revocationStorageKey(activeScope);
  }

  function readFromStorage(): {
    accessible: boolean;
    items: PendingRevocation[];
    corrupt: boolean;
  } {
    let raw: string | null;
    try {
      const store = resolveStorage();
      if (!store) return { accessible: false, items: [], corrupt: false };
      raw = store.getItem(getStorageKey());
    } catch {
      return { accessible: false, items: [], corrupt: false };
    }
    if (!raw) return { accessible: true, items: [], corrupt: false };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return { accessible: true, items: [], corrupt: true };
      return { accessible: true, items: sanitizeStored(parsed, generateId), corrupt: false };
    } catch {
      return { accessible: true, items: [], corrupt: true };
    }
  }

  function writeToStorage(items: PendingRevocation[]): boolean {
    try {
      const store = resolveStorage();
      if (!store) return false;
      const key = getStorageKey();
      if (items.length === 0) {
        store.removeItem(key);
      } else {
        // Persist only relay-scoped target, binding_id, and operation_id (never credentials or goal).
        const minimal = items.map(({ target, binding_id, operation_id }) => ({
          target,
          binding_id,
          operation_id,
        }));
        store.setItem(key, JSON.stringify(minimal));
      }
      return true;
    } catch {
      return false;
    }
  }

  let syncingStorage = false;

  function syncFromStorage(notify: boolean, repersist = true): boolean {
    if (syncingStorage) return false;
    syncingStorage = true;
    try {
      const { accessible, items, corrupt } = readFromStorage();
      let changed = false;
      if (!accessible) {
        if (!storageDenied) {
          storageDenied = true;
          changed = true;
        }
        if (changed && notify) emit();
        return changed;
      }
      const diskMap = new Map<string, PendingRevocation>();
      for (const item of items) {
        diskMap.set(revocationKey(item.target, item.binding_id), item);
      }
      // Never mark confirmed or remove local pending solely on disappearance from disk;
      // a positive remote.mutate reply in confirm() is required.
      for (const [key, item] of diskMap) {
        if (confirmed.has(key)) continue;
        persistedKeys.add(key);
        if (!pending.has(key)) {
          pending.set(key, item);
          changed = true;
        }
      }
      let missingFromDisk = false;
      for (const key of pending.keys()) {
        if (!diskMap.has(key)) {
          missingFromDisk = true;
          break;
        }
      }
      if (repersist && pending.size > 0 && (missingFromDisk || corrupt)) {
        const persisted = writeToStorage([...pending.values()]);
        if (persisted) {
          if (storageDenied) {
            storageDenied = false;
            changed = true;
          }
          for (const key of pending.keys()) persistedKeys.add(key);
        } else {
          if (!storageDenied) {
            storageDenied = true;
            changed = true;
          }
          for (const key of pending.keys()) {
            if (!diskMap.has(key)) persistedKeys.delete(key);
          }
        }
      }
      if (changed && notify) emit();
      return changed;
    } finally {
      syncingStorage = false;
    }
  }

  function ensureScope() {
    const nextScope = resolveScope();
    if (nextScope === activeScope) return;
    activeScope = nextScope;
    pending.clear();
    persistedKeys.clear();
    confirmed.clear();
    inFlight.clear();
    errors.clear();
    backoff.clear();
    storageDenied = false;
    syncFromStorage(false);
    snapshot = buildSnapshot();
  }

  function enqueue(
    target: string,
    binding_id: string,
    operation_id?: string,
  ): { entry: PendingRevocation; persisted: boolean } {
    const cleanTarget = target.trim();
    const cleanBinding = binding_id.trim();
    if (!cleanTarget || !cleanBinding) {
      throw Error('Invalid revocation target or binding_id');
    }
    ensureScope();
    syncFromStorage(false, false);
    const key = revocationKey(cleanTarget, cleanBinding);
    let entry = pending.get(key);
    if (!entry) {
      entry = {
        target: cleanTarget,
        binding_id: cleanBinding,
        operation_id: normalizeOperationId(operation_id) ?? generateId(),
      };
      pending.set(key, entry);
      confirmed.delete(key);
    }
    const persisted = writeToStorage([...pending.values()]);
    if (persisted) {
      storageDenied = false;
      for (const k of pending.keys()) persistedKeys.add(k);
    } else {
      storageDenied = true;
    }
    emit();
    return { entry, persisted };
  }

  function confirm(target: string, binding_id: string) {
    ensureScope();
    const key = revocationKey(target, binding_id);
    pending.delete(key);
    persistedKeys.delete(key);
    backoff.delete(key);
    errors.delete(key);
    confirmed.add(key);
    const { accessible, items } = readFromStorage();
    if (accessible) {
      const merged = new Map<string, PendingRevocation>();
      for (const item of items) {
        const k = revocationKey(item.target, item.binding_id);
        if (confirmed.has(k)) continue;
        merged.set(k, item);
        if (!pending.has(k)) pending.set(k, item);
      }
      for (const [k, item] of pending) {
        if (!merged.has(k)) merged.set(k, item);
      }
      const persisted = writeToStorage([...merged.values()]);
      if (persisted) {
        storageDenied = false;
        for (const k of merged.keys()) persistedKeys.add(k);
      } else {
        storageDenied = true;
      }
    } else {
      storageDenied = true;
    }
    emit();
  }

  function attempt(
    remote: Pick<Remote, 'mutate'>,
    entry: PendingRevocation,
    persisted: boolean,
  ): Promise<RevocationOutcome> {
    const key = revocationKey(entry.target, entry.binding_id);
    const existing = inFlight.get(key);
    if (existing) return existing;
    const run = (async (): Promise<RevocationOutcome> => {
      try {
        await remote.mutate(entry.target, 'control.revoke', {
          binding_id: entry.binding_id,
          operation_id: entry.operation_id,
        });
        inFlight.delete(key);
        confirm(entry.target, entry.binding_id);
        return {
          status: 'revoked',
          operationId: entry.operation_id,
          persisted,
        };
      } catch (error) {
        inFlight.delete(key);
        const attempts = (backoff.get(key)?.attempts ?? 0) + 1;
        const delay = Math.min(baseDelayMs * 2 ** (attempts - 1), maxDelayMs);
        backoff.set(key, { attempts, nextAttemptAt: now() + delay });
        const errorText = formatRevokeError(error, entry.operation_id);
        errors.set(key, errorText);
        emit();
        return {
          status: 'revoke_unconfirmed',
          operationId: entry.operation_id,
          error: errorText,
          persisted,
        };
      } finally {
        if (inFlight.delete(key)) emit();
      }
    })();
    inFlight.set(key, run);
    emit();
    return run;
  }

  async function revoke(
    remote: Pick<Remote, 'mutate'>,
    target: string,
    binding_id: string,
    targetOnline: boolean,
  ): Promise<RevocationOutcome> {
    // Always record durably BEFORE any network call or online check.
    const { entry, persisted } = enqueue(target, binding_id);
    if (!targetOnline) {
      return {
        status: 'revoke_unconfirmed',
        operationId: entry.operation_id,
        error: '目标设备离线，撤销尚未确认，恢复连接后将自动重发解除请求',
        persisted,
      };
    }
    return attempt(remote, entry, persisted);
  }

  function nextRetryDelayMs(onlineTargets: ReadonlySet<string>): number | null {
    ensureScope();
    const currentNow = now();
    let earliest: number | null = null;
    for (const [key, entry] of pending) {
      if (!onlineTargets.has(entry.target)) continue;
      if (inFlight.has(key)) continue;
      const nextAt = backoff.get(key)?.nextAttemptAt ?? currentNow + baseDelayMs;
      if (earliest === null || nextAt < earliest) earliest = nextAt;
    }
    if (earliest === null) return null;
    return Math.max(50, earliest - currentNow);
  }

  async function reconcile(
    remote: Pick<Remote, 'mutate'>,
    onlineTargets: Iterable<string>,
    reconcileOptions?: { onConfirmed?: (entry: PendingRevocation) => void },
  ): Promise<number | null> {
    ensureScope();
    syncFromStorage(true);
    const onlineSet = new Set(onlineTargets);
    if (onlineSet.size === 0 || pending.size === 0) return null;

    const currentNow = now();
    const tasks: Promise<unknown>[] = [];
    for (const [key, entry] of [...pending.entries()]) {
      if (!onlineSet.has(entry.target)) continue;
      const existing = inFlight.get(key);
      if (existing) {
        // Join existing attempt without duplicating network calls so we can schedule backoff if it fails.
        tasks.push(existing);
        continue;
      }
      const state = backoff.get(key);
      if (state && currentNow < state.nextAttemptAt) continue;
      tasks.push(
        attempt(remote, entry, persistedKeys.has(key)).then((outcome) => {
          if (outcome.status === 'revoked') {
            reconcileOptions?.onConfirmed?.(entry);
          }
        }),
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
    return nextRetryDelayMs(onlineSet);
  }

  function resetBackoffForTarget(target: string) {
    ensureScope();
    for (const [key, entry] of pending) {
      if (entry.target === target) backoff.delete(key);
    }
  }

  function isPending(target: string, binding_id: string): boolean {
    ensureScope();
    if (!target || !binding_id) return false;
    return pending.has(revocationKey(target, binding_id));
  }

  function isConfirmed(target: string, binding_id: string): boolean {
    ensureScope();
    if (!target || !binding_id) return false;
    return confirmed.has(revocationKey(target, binding_id));
  }

  function status(target: string, binding_id: string): RevocationStatus {
    ensureScope();
    if (!target || !binding_id) {
      return {
        pending: false,
        confirmed: false,
        inFlight: false,
        storageDenied: snapshot.storageDenied,
      };
    }
    const key = revocationKey(target, binding_id);
    const entry = snapshot.pending.get(key);
    return {
      pending: Boolean(entry),
      confirmed: snapshot.confirmed.has(key),
      inFlight: snapshot.inFlight.has(key),
      operationId: entry?.operation_id,
      error: snapshot.errors.get(key),
      storageDenied: snapshot.storageDenied,
    };
  }

  function listPending(): PendingRevocation[] {
    ensureScope();
    return [...pending.values()];
  }

  function getSnapshot(): RevocationSnapshot {
    ensureScope();
    return snapshot;
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  let disposeStorageListener: (() => void) | undefined;
  if (
    options.listenStorage !== false &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    const onStorage = (event: StorageEvent) => {
      ensureScope();
      if (event.key === null || event.key === getStorageKey()) {
        syncFromStorage(true);
      }
    };
    window.addEventListener('storage', onStorage);
    disposeStorageListener = () => window.removeEventListener('storage', onStorage);
  }

  syncFromStorage(false);
  snapshot = buildSnapshot();

  return {
    enqueue,
    revoke,
    reconcile,
    nextRetryDelayMs,
    resetBackoffForTarget,
    syncFromStorage: () => {
      ensureScope();
      return syncFromStorage(true);
    },
    isPending,
    isConfirmed,
    status,
    listPending,
    getSnapshot,
    subscribe,
    dispose: () => disposeStorageListener?.(),
  };
}

export type RevocationManager = ReturnType<typeof createRevocationManager>;

export const defaultRevocations = createRevocationManager();

/**
 * Record a pending revocation durably in localStorage (scoped by relay origin, target, and binding_id)
 * before or after a failed/unconfirmed revoke so it survives reload and reconciles when online.
 */
export function enqueueRevocation(
  target: string,
  binding_id: string,
  operation_id?: string,
): { entry: PendingRevocation; persisted: boolean } {
  return defaultRevocations.enqueue(target, binding_id, operation_id);
}

export function revokeBinding(
  remote: Pick<Remote, 'mutate'>,
  target: string,
  binding_id: string,
  targetOnline: boolean,
): Promise<RevocationOutcome> {
  return defaultRevocations.revoke(remote, target, binding_id, targetOnline);
}

export function isRevocationPending(target: string, binding_id: string): boolean {
  return defaultRevocations.isPending(target, binding_id);
}

export function isRevocationConfirmed(target: string, binding_id: string): boolean {
  return defaultRevocations.isConfirmed(target, binding_id);
}

export function useRevocationStatus(target: string, binding_id: string): RevocationStatus {
  const snap = useSyncExternalStore(
    defaultRevocations.subscribe,
    defaultRevocations.getSnapshot,
    defaultRevocations.getSnapshot,
  );
  if (!target || !binding_id) {
    return {
      pending: false,
      confirmed: false,
      inFlight: false,
      storageDenied: snap.storageDenied,
    };
  }
  const key = revocationKey(target, binding_id);
  const entry = snap.pending.get(key);
  return {
    pending: Boolean(entry),
    confirmed: snap.confirmed.has(key),
    inFlight: snap.inFlight.has(key),
    operationId: entry?.operation_id,
    error: snap.errors.get(key),
    storageDenied: snap.storageDenied,
  };
}

export function useRevocationReconciler(
  remote: Pick<Remote, 'mutate'>,
  connected: boolean,
  devices: Device[],
  onConfirmed?: (entry: PendingRevocation) => void,
) {
  const snap = useSyncExternalStore(
    defaultRevocations.subscribe,
    defaultRevocations.getSnapshot,
    defaultRevocations.getSnapshot,
  );
  const onlineKey = connected
    ? devices
        .filter((d) => d.online)
        .map((d) => d.name)
        .sort()
        .join('\0')
    : '';
  const pendingKey = [...snap.pending.keys()].sort().join('\0');
  const prevOnline = useRef<Set<string>>(new Set());
  const notifyConfirmed = useEffectEvent((entry: PendingRevocation) => {
    onConfirmed?.(entry);
  });

  useEffect(() => {
    const onlineSet = new Set(onlineKey ? onlineKey.split('\0') : []);
    for (const target of onlineSet) {
      if (!prevOnline.current.has(target)) {
        defaultRevocations.resetBackoffForTarget(target);
      }
    }
    prevOnline.current = onlineSet;
    if (!connected || onlineSet.size === 0 || !pendingKey) return;

    let cancelled = false;
    let timer: number | undefined;

    const run = async () => {
      if (cancelled) return;
      clearTimeout(timer);
      const nextDelay = await defaultRevocations.reconcile(remote, onlineSet, {
        onConfirmed: (entry) => {
          if (!cancelled) notifyConfirmed(entry);
        },
      });
      if (!cancelled && nextDelay !== null) {
        timer = window.setTimeout(() => {
          void run();
        }, nextDelay);
      }
    };

    void run();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [remote, connected, onlineKey, pendingKey]);
}

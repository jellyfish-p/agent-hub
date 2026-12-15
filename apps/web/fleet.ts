import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useLocation } from 'react-router';
import type { WorkspaceMemory } from './drafts';
import { paths, usePageNavigation, workspacePath } from './routes';
import {
  speeds,
  usagePeriods,
  type FileApproval,
  type FleetStatus,
  type Selection,
  type HarnessQuota,
  type UsageSummary,
} from '../../packages/protocol/jobs.js';
import type { Remote } from '../../packages/protocol/remote.js';
import { canWebApproveJob } from './control';
import {
  collectPendingFileApprovals,
  fileApprovalActionLabel,
  fileApprovalsForDevice,
  fileApprovalToastId,
  type ActiveFileApproval,
} from './fileApprovals';
import { settingsText, type Catalog, type Device, type Job } from './types';
import { dispatchJob, forwardFile, type DispatchRequest, type TransferFile } from './dispatch';
import type { QuickIntent } from './QuickPanel';
import { watch } from './watch';

export type { DispatchRequest, TransferFile };
export type Preset = { label: string } & Pick<
  Selection,
  'agent' | 'model' | 'effort' | 'speed' | 'swarm'
>;
type Choose = (name: string, job?: Job) => void;
type Snapshot = { status?: FleetStatus; catalog?: Catalog };
type Metrics = { summary?: UsageSummary; quotas?: Record<string, HarnessQuota> };

function usePresets(account: string) {
  const key = 'agent-hub:presets:' + account;
  const [saved, setSaved] = useState(() => {
    const map = new Map<string, Preset[]>();
    try {
      const rows: [string, Preset[]][] = JSON.parse(localStorage.getItem(key) ?? '[]');
      for (const [name, presets] of rows) {
        // Discard unexpected fields, especially permission, on read and write.
        map.set(
          name,
          presets
            .filter((p) => [p.label, p.agent, p.model, p.effort].every((x) => typeof x === 'string'))
            .map(({ label, agent, model, effort, speed, swarm }) => ({
              label,
              agent,
              model,
              effort,
              ...(speed && speeds.includes(speed) && { speed }),
              ...(agent === 'agy' && swarm === true && { swarm }),
            })),
        );
      }
    } catch {
      /* Storage may be blocked in private windows. */
    }
    return map;
  });
  function update(name: string, label: string, selection?: Selection) {
    label = label.trim();
    if (!label) return;
    const next = new Map(saved);
    const list = (saved.get(name) ?? []).filter((p) => p.label !== label);
    if (selection) {
      const { agent, model, effort, speed, swarm } = selection;
      list.push({ label, agent, model, effort, speed, swarm });
    }
    next.set(name, list);
    setSaved(next);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
    } catch {
      toast('浏览器未允许存储，预设仅在当前页面可用');
    }
  }
  return {
    presets: (name: string) => saved.get(name) ?? [],
    savePreset: (name: string, label: string, selection: Selection) => update(name, label, selection),
    removePreset: (name: string, label: string) => update(name, label),
  };
}

function useSnapshots(remote: Remote, devices: Device[], refresh: number) {
  const [snapshots, setSnapshots] = useState(new Map<string, Snapshot>());
  const statusWatchers = useRef(new Map<string, ReturnType<typeof watch>>());
  const names = devices
    .filter((d) => d.online)
    .map((d) => d.name)
    .join(',');
  const update = useCallback((name: string, patch: Snapshot) => {
    setSnapshots((prev) => new Map(prev).set(name, { ...prev.get(name), ...patch }));
  }, []);
  useEffect(() => {
    const watchers = statusWatchers.current;
    watchers.clear();
    const online = new Set(names.split(','));
    setSnapshots((previous) => new Map([...previous].filter(([name]) => online.has(name))));
    if (!names) return;
    // Separate loops let approvals arrive even if one computer stops replying.
    const close = names.split(',').flatMap((name) => {
      const statusWatcher = watch(
        async (signal) => {
          const status = await remote.peer<FleetStatus>(name, 'fleet.status');
          if (!signal.aborted) update(name, { status });
          return 3000;
        },
        () => update(name, { status: undefined }),
      );
      watchers.set(name, statusWatcher);
      const catalogWatcher = watch(
        async (signal) => {
          const catalog = await remote.peer<Catalog>(name, 'catalog');
          if (!signal.aborted) update(name, { catalog });
          return 60000;
        },
        () => update(name, { catalog: undefined }),
      );
      return [statusWatcher, catalogWatcher];
    });
    return () => {
      watchers.clear();
      close.forEach((stop) => stop());
    };
  }, [names, remote, refresh, update]);
  const refreshStatus = useCallback(async (name?: string) => {
    const selected = name
      ? [statusWatchers.current.get(name)].filter((item): item is ReturnType<typeof watch> =>
          Boolean(item),
        )
      : [...statusWatchers.current.values()];
    await Promise.all(selected.map((stop) => stop.refresh()));
  }, []);
  return { snapshots, update, refreshStatus };
}

function useMetrics(
  remote: Remote,
  devices: Device[],
  snapshots: Map<string, Snapshot>,
  overview: boolean,
) {
  const [data, setData] = useState(new Map<string, Metrics>());
  const watchers = useRef(new Map<string, { name: string; stop: ReturnType<typeof watch> }>());
  const sources = JSON.stringify(
    devices
      .filter((d) => d.online)
      .map(({ name }) => [name, Object.keys(snapshots.get(name)?.catalog?.agents ?? {})]),
  );
  useEffect(() => {
    const current = watchers.current;
    return () => {
      for (const { stop } of current.values()) stop();
      current.clear();
    };
  }, [remote]);
  useEffect(() => {
    // Reconcile individual subscriptions. A slow provider stays in flight when
    // another device announces its catalog, or when leaving the overview.
    const current = watchers.current;
    const obsolete = new Set(current.keys());
    const online: [string, string[]][] = JSON.parse(sources);
    setData(
      (previous) =>
        new Map(
          online.map(([name, agents]) => {
            const prev = previous.get(name);
            const quotas = Object.fromEntries(
              Object.entries(prev?.quotas ?? {}).filter(([agent]) => agents.includes(agent)),
            );
            return [name, { summary: prev?.summary, quotas }];
          }),
        ),
    );
    for (const [name, agents] of online) {
      const update = (patch: (previous: Metrics) => Metrics) =>
        setData((prev) => new Map(prev).set(name, patch(prev.get(name) ?? {})));
      function subscribe(metric: string, task: Parameters<typeof watch>[0]) {
        const key = JSON.stringify([name, metric]);
        obsolete.delete(key);
        if (!current.has(key)) current.set(key, { name, stop: watch(task, (reason) => toast(reason)) });
      }
      if (overview)
        subscribe('summary', async (signal) => {
          const summary = await remote
            .peer<UsageSummary>(name, 'usage.summary', { periods: usagePeriods() })
            .catch(() => undefined);
          if (!signal.aborted) update((prev) => ({ ...prev, summary }));
          return 15000;
        });
      for (const agent of agents) {
        subscribe('quota/' + agent, async (signal, refresh) => {
          const value = await remote
            .peer<HarnessQuota>(name, 'usage.quota', { agent, refresh })
            .catch(() => undefined);
          if (!signal.aborted)
            update((prev) => ({
              ...prev,
              quotas: {
                ...prev.quotas,
                [agent]: value ?? { windows: [], ...prev.quotas?.[agent], stale: true },
              },
            }));
          return 30000;
        });
      }
    }
    for (const key of obsolete) {
      current.get(key)?.stop();
      current.delete(key);
    }
  }, [remote, sources, overview]);
  const refreshUsage = useCallback(async (name?: string) => {
    const selected = [...watchers.current.values()].filter((item) => !name || item.name === name);
    await Promise.all(selected.map(({ stop }) => stop.refresh()));
  }, []);
  return {
    usage: (name: string) => data.get(name)?.summary,
    quotas: (name: string) => data.get(name)?.quotas,
    refreshUsage,
  };
}

function useApprovals(
  remote: Remote,
  devices: Device[],
  snapshots: Map<string, Snapshot>,
  choose: Choose,
  openFileApproval: (target: string, approval: FileApproval) => void,
  activeFileApproval: ActiveFileApproval | null,
) {
  const notified = useRef(new Set<string>());
  useEffect(() => {
    const nowMs = Date.now();
    const pending = new Set<string>();
    for (const device of devices) {
      if (!device.online) continue;
      const status = snapshots.get(device.name)?.status;
      if (!status) continue;
      for (const job of status.jobs) {
        if (!canWebApproveJob(job, remote.cfg.name)) continue;
        const id = device.name + '/' + job.approval_id;
        pending.add(id);
        if (notified.current.has(id)) continue;
        toast((device.alias || device.name) + ' 有任务等待审批', {
          id,
          description: job.title,
          duration: 12000,
          action: { label: '去审批', onClick: () => choose(device.name, job) },
        });
      }
      for (const approval of fileApprovalsForDevice(device, status, nowMs)) {
        const id = fileApprovalToastId(device.name, approval.id);
        pending.add(id);
        if (notified.current.has(id)) continue;
        if (
          activeFileApproval &&
          activeFileApproval.target === device.name &&
          activeFileApproval.approval.id === approval.id
        ) {
          continue;
        }
        toast((device.alias || device.name) + ' 有文件操作等待审批', {
          id,
          description: fileApprovalActionLabel(approval.action),
          duration: 10000,
          action: { label: '去审批', onClick: () => openFileApproval(device.name, approval) },
        });
      }
    }
    for (const id of notified.current) {
      if (!pending.has(id)) toast.dismiss(id);
    }
    notified.current = pending;
  }, [remote, devices, snapshots, choose, openFileApproval, activeFileApproval]);
}

export function useFleetController(
  remote: Remote,
  connected: boolean,
  list: Device[],
  target: string,
  overview: boolean,
  memory: WorkspaceMemory,
  refresh: number,
) {
  const devices = connected ? list : list.map((d) => ({ ...d, online: false }));
  const navigate = usePageNavigation();
  const { pathname } = useLocation();
  const showOverview = useCallback(() => {
    if (!overview) navigate(paths.overview);
  }, [navigate, overview]);
  const choose = useCallback<Choose>(
    (name, job) => {
      const saved = memory.get(name);
      const tab = job ? (job.interactive ? 'terminal' : 'agent') : saved?.tab;
      const item = job ?? (tab === 'terminal' ? saved?.shell : saved?.job);
      const path = workspacePath(name, tab, item?.id);
      navigate(path);
    },
    [memory, navigate],
  );
  const [intent, setIntent] = useState<{ source: string; panel: QuickIntent } | null>(null);
  const panel = intent?.source === target ? intent.panel : null;
  const openPanel = useCallback(
    (panel: QuickIntent | null) => {
      setIntent(panel ? { source: target, panel } : null);
    },
    [target],
  );
  useEffect(() => {
    setIntent(null);
  }, [target, pathname]);
  const [activeFileApproval, setActiveFileApproval] = useState<ActiveFileApproval | null>(null);
  const fileDialogHosts = useRef(0);
  const registerFileApprovalHost = useCallback(() => {
    fileDialogHosts.current += 1;
    return () => {
      fileDialogHosts.current = Math.max(0, fileDialogHosts.current - 1);
    };
  }, []);
  const openFileApproval = useCallback(
    (approvalTarget: string, approval: FileApproval) => {
      toast.dismiss(fileApprovalToastId(approvalTarget, approval.id));
      setActiveFileApproval({ target: approvalTarget, approval });
      if (fileDialogHosts.current === 0 && !overview) {
        navigate(paths.overview);
      }
    },
    [navigate, overview],
  );
  const closeFileApproval = useCallback(() => {
    setActiveFileApproval(null);
  }, []);
  const { snapshots, update, refreshStatus } = useSnapshots(remote, devices, refresh);
  const metrics = useMetrics(remote, devices, snapshots, overview);
  const catalog = (name: string) => snapshots.get(name)?.catalog;
  const fileApprovals = useMemo(
    () => collectPendingFileApprovals(devices, (name) => snapshots.get(name)?.status),
    [devices, snapshots],
  );
  useApprovals(remote, devices, snapshots, choose, openFileApproval, activeFileApproval);
  function online(name: string) {
    const device = devices.find((d) => d.name === name);
    if (!device?.online) throw Error('目标设备离线');
    return device;
  }
  async function dispatch(req: DispatchRequest) {
    const device = online(req.target);
    const caps = catalog(req.target);
    if (!caps) throw Error('正在获取目标设备能力，请稍后重试');
    const job = await dispatchJob(remote, target, device, caps, req);
    const details = job.agent && [job.agent, settingsText(job, true)].join(' · ');
    toast('已派发到 ' + (device.alias || device.name), {
      description: details || job.title,
      duration: 6500,
      action: { label: '查看', onClick: () => choose(device.name, job) },
    });
    return job;
  }
  async function forward(name: string, file: TransferFile) {
    online(target);
    online(name);
    return forwardFile(remote, target, name, file);
  }
  return {
    overview,
    showOverview,
    ...metrics,
    devices,
    connected,
    target,
    remote,
    choose,
    panel,
    openPanel,
    catalog,
    status: (name: string) => snapshots.get(name)?.status,
    fileApprovals,
    activeFileApproval,
    openFileApproval,
    closeFileApproval,
    refreshStatus,
    registerFileApprovalHost,
    dispatch,
    forward,
    ...usePresets(remote.cfg.name),
    updateCatalog: (name: string, catalog: Catalog) => update(name, { catalog }),
  };
}

export const FleetContext = createContext<ReturnType<typeof useFleetController> | null>(null);
export function useFleet() {
  const fleet = useContext(FleetContext);
  if (!fleet) throw Error('Missing fleet context');
  return fleet;
}

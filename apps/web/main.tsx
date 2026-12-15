import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useNavigate, useParams } from 'react-router';
import { paths } from './routes';
import { Connection } from './connection';
import { forget, restore, signIn, signOut, type BrowserSession } from './session';
import { Login } from './Login';
import { message, type Tab, type Device } from './types';
import { watch } from './watch';
import { FleetContext, useFleetController } from './fleet';
import { useRevocationReconciler } from './revocations';
import type { WorkspaceMemory } from './drafts';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { toast } from 'sonner';
import './style.css';

const Overview = lazy(() => import('./Overview').then(({ Overview }) => ({ default: Overview })));
const QuickPanel = lazy(() =>
  import('./QuickPanel').then(({ QuickPanel }) => ({ default: QuickPanel })),
);
const FileApprovalDialog = lazy(() =>
  import('./FileApprovalDialog').then(({ FileApprovalDialog }) => ({
    default: FileApprovalDialog,
  })),
);
const Workspace = lazy(() => import('./Workspace').then(({ Workspace }) => ({ default: Workspace })));

function Loading({ children }: { children: string }) {
  return (
    <main
      className="grid min-h-dvh place-items-center bg-muted text-sm text-muted-foreground"
      role="status"
    >
      {children}
    </main>
  );
}

function App() {
  const navigate = useNavigate();
  const current = useRef<Connection | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [pending, setPending] = useState(false);
  const [connection, setConnection] = useState<Connection>();
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');

  function connect(session: BrowserSession) {
    const link = new Connection(session, (state, text) => {
      if (current.current !== link) return;
      setConnected(state === 'online');
      setError(text);
      if (state === 'denied') {
        current.current = null;
        link.close();
        setConnection(undefined);
        void forget(link.binding).catch(() => {});
      }
    });
    current.current = link;
    link.connect();
    setConnection(link);
  }

  useEffect(() => {
    let active = true;
    void restore()
      .then((session) => {
        if (active && session) connect(session);
      })
      .catch((error) => {
        if (active) setError(message(error));
      })
      .finally(() => {
        if (active) setRestoring(false);
      });
    return () => {
      active = false;
      current.current?.close();
      current.current = null;
    };
  }, []);

  async function login(key: string, remember: boolean) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      connect(await signIn(key, remember));
    } catch (error) {
      setError(message(error));
    } finally {
      setPending(false);
    }
  }

  async function logout() {
    const link = current.current;
    if (!link) return;
    current.current = null;
    link.close();
    void navigate(paths.overview, { replace: true });
    setConnection(undefined);
    setConnected(false);
    setError('');
    setPending(true);
    try {
      await signOut(link.binding);
    } catch (error) {
      setError(message(error));
    } finally {
      setPending(false);
    }
  }

  if (restoring) return <Loading>正在恢复登录…</Loading>;
  if (!connection) return <Login error={error} pending={pending} onLogin={login} />;
  const page = (tab?: Tab) => (
    <Devices connection={connection} connected={connected} tab={tab} logout={logout} />
  );
  return (
    <TooltipProvider delayDuration={350}>
      <Suspense fallback={<Loading>正在打开控制台…</Loading>}>
        <Routes>
          <Route path={paths.overview} element={page()} />
          <Route path={paths.device} element={page('agent')} />
          <Route path={paths.task} element={page('agent')} />
          <Route path={paths.terminal} element={page('terminal')} />
          <Route path={paths.window} element={page('terminal')} />
          <Route path={paths.files} element={page('files')} />
          <Route path="*" element={<Navigate replace to={paths.overview} />} />
        </Routes>
      </Suspense>
      <Toaster position="top-center" duration={3200} />
    </TooltipProvider>
  );
}

function Devices({
  connection,
  connected,
  tab,
  logout,
}: {
  connection: Connection;
  connected: boolean;
  tab?: Tab;
  logout: () => void;
}) {
  const { device, id } = useParams();
  const [devices, setDevices] = useState<Device[]>();
  const [memory] = useState<WorkspaceMemory>(() => new Map());
  const selected = devices?.find((d) => d.name === device);
  const target = device ?? devices?.find((d) => d.online)?.name ?? devices?.[0]?.name ?? '';
  const [refresh, setRefresh] = useState(0);
  const { remote } = connection;
  useEffect(() => {
    if (!connected) return;
    return watch(async (signal) => {
      const list: Device[] = await remote.request('devices');
      if (signal.aborted) return;
      setDevices(list);
      return list.some((d) => d.online) ? 6000 : 2100;
    }, toast);
  }, [connected, remote, refresh]);

  const fleet = useFleetController(remote, connected, devices ?? [], target, !tab, memory, refresh);
  useRevocationReconciler(remote, connected, fleet.devices, () => {
    toast('已确认解除跨设备绑定');
  });
  // A deep link can arrive before the session or the paired-device list.
  // Never silently execute against the first online computer instead.
  if (tab && !devices) return <Loading>正在连接设备…</Loading>;
  if (tab && !selected) return <Navigate replace to={paths.overview} />;
  if (tab && id && !/^[a-f0-9]{32}$/.test(id)) return <Navigate replace to={paths.overview} />;

  return (
    <FleetContext.Provider value={fleet}>
      <QuickPanel />
      <FileApprovalDialog />
      {!tab ? (
        <Overview
          connected={connected}
          refreshDevices={() => setRefresh((n) => n + 1)}
          logout={logout}
        />
      ) : (
        <Workspace
          key={target}
          tab={tab}
          itemId={id}
          memory={memory}
          remote={remote}
          connected={connected}
          online={connected && !!selected?.online}
          target={target}
          devices={fleet.devices}
          choose={fleet.choose}
          refreshDevices={() => setRefresh((n) => n + 1)}
          toast={toast}
          logout={logout}
        />
      )}
    </FleetContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(
  <BrowserRouter useTransitions={false}>
    <App />
  </BrowserRouter>,
);

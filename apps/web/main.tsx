import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Connection } from './connection';
import { forget, restore, signIn, signOut, type BrowserSession } from './session';
import { Login } from './Login';
import { message, type Device } from './types';
import { watch } from './watch';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { toast } from 'sonner';
import './style.css';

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
  return (
    <TooltipProvider delayDuration={350}>
      <Suspense fallback={<Loading>正在打开控制台…</Loading>}>
        <Devices connection={connection} connected={connected} toast={toast} logout={logout} />
      </Suspense>
      <Toaster position="top-center" duration={3200} />
    </TooltipProvider>
  );
}

function Devices({
  connection,
  connected,
  toast,
  logout,
}: {
  connection: Connection;
  connected: boolean;
  toast: (value: string) => void;
  logout: () => void;
}) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [target, setTarget] = useState('');
  const [refresh, setRefresh] = useState(0);
  const { remote } = connection;
  useEffect(() => {
    if (!connected) return;
    return watch(async (signal) => {
      const list: Device[] = await remote.request('devices');
      if (signal.aborted) return;
      setDevices(list);
      const selected = list.find((d) => d.name === target) ?? list.find((d) => d.online) ?? list[0];
      setTarget(selected?.name ?? '');
      return selected?.online ? 6000 : 2100;
    }, toast);
  }, [connected, remote, target, refresh, toast]);

  const online = connected && devices.some((d) => d.name === target && d.online);
  // A target switch remounts the workspace to isolate drafts, offsets and pending uploads.
  return (
    <Workspace
      key={target}
      remote={remote}
      connected={connected}
      online={online}
      target={target}
      devices={devices}
      choose={setTarget}
      refreshDevices={() => setRefresh((n) => n + 1)}
      toast={toast}
      logout={logout}
    />
  );
}

createRoot(document.getElementById('root')!).render(<App />);

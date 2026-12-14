import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Connection } from './connection';
import { Login } from './Login';
import { Workspace } from './Workspace';
import { message, type Device } from './types';
import { watch } from './watch';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { toast } from 'sonner';
import './style.css';

function App() {
  const current = useRef<Connection | null>(null);
  const pairing = useRef(0);
  const [connection, setConnection] = useState<Connection>();
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  async function pair(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const attempt = ++pairing.current;
    current.current?.close();
    setError('正在配对…');
    try {
      const config = JSON.parse(await file.text());
      if (attempt !== pairing.current) return;
      const link = new Connection(config, (online, text) => {
        setConnected(online);
        setError(text);
        if (online) setConnection(link);
      });
      current.current = link;
      link.connect();
    } catch (error) {
      if (attempt === pairing.current) setError(message(error));
    }
  }
  useEffect(() => () => current.current?.close(), []);
  if (!connection) return <Login error={error} onFile={pair} />;
  return (
    <TooltipProvider delayDuration={350}>
      <Devices connection={connection} connected={connected} toast={toast} />
      <Toaster position="top-center" duration={3200} />
    </TooltipProvider>
  );
}

function Devices({
  connection,
  connected,
  toast,
}: {
  connection: Connection;
  connected: boolean;
  toast: (value: string) => void;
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
    />
  );
}

createRoot(document.getElementById('root')!).render(<App />);

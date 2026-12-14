import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Button } from '@/components/ui/button';
import { live, message, type Job, type JobPage, type Session } from './types';
import { watch } from './watch';

const keys = [
  ['Esc', '\x1b'],
  ['Tab', '\t'],
  ['Ctrl+C', '\x03'],
  ['←', '\x1b[D'],
  ['↑', '\x1b[A'],
  ['↓', '\x1b[B'],
  ['→', '\x1b[C'],
];

type Props = { session: Session; id: string; onChange: (job: Job) => void };

export default function ShellScreen({ session, id, onChange }: Props) {
  const { available, remote, target, toast } = session;
  const screen = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const offset = useRef(0);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const element = screen.current!;
    const term = new Terminal({
      cursorBlink: true,
      cursorInactiveStyle: 'none',
      disableStdin: true,
      scrollback: 10000,
      fontFamily: 'Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 14,
      lineHeight: 1.25,
      theme: {
        background: '#10241f',
        foreground: '#e9f6ef',
        cursor: '#defa85',
        selectionBackground: '#415f55',
        green: '#9de6b3',
        blue: '#83bcff',
        red: '#fe9185',
      },
    });
    const fit = new FitAddon();
    terminal.current = term;
    term.loadAddon(fit);
    term.open(element);
    if (term.textarea) term.textarea.readOnly = true;
    function resize() {
      const size = fit.proposeDimensions();
      if (size && element.clientHeight && element.clientWidth)
        term.resize(Math.min(600, size.cols), Math.min(300, size.rows));
    }
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => {
      observer.disconnect();
      term.dispose();
      terminal.current = null;
    };
  }, []);

  useEffect(() => {
    const term = terminal.current!;
    if (!available) return;
    let writable = false;
    let disposed = false;
    let pending = '';
    let sending = false;
    let version: string | undefined;

    // One encrypted input request at a time. Coalesce fast typing while the
    // previous request is in flight, and never replay a failed write.
    async function flush() {
      if (sending) return;
      sending = true;
      try {
        while (writable && pending) {
          let length = Math.min(16384, pending.length);
          if (length < pending.length && /[\uD800-\uDBFF]/.test(pending[length - 1])) length--;
          const data = pending.slice(0, length);
          pending = pending.slice(length);
          await remote.peer(target, 'shell.write', { id, data });
        }
      } catch (error) {
        pending = '';
        if (!disposed) toast(message(error));
      } finally {
        sending = false;
      }
    }
    const input = term.onData((text) => {
      if (!writable) return;
      pending += text;
      void flush();
    });
    let resizing = false;
    async function resize() {
      if (!writable || resizing) return;
      resizing = true;
      const { cols, rows } = term;
      try {
        await remote.peer(target, 'shell.resize', { id, cols, rows });
      } catch (error) {
        if (!disposed && writable) toast(message(error));
      } finally {
        resizing = false;
        if (cols !== term.cols || rows !== term.rows) void resize();
      }
    }
    const sizes = term.onResize(resize);

    function enable(value: boolean) {
      if (writable === value) return;
      writable = value;
      term.options.disableStdin = !value;
      if (term.textarea) term.textarea.readOnly = !value;
      setReady(value);
      if (value) {
        void resize();
        term.focus();
      } else {
        pending = '';
        term.blur();
      }
    }
    const stop = watch(async (signal) => {
      const page = await remote.peer<JobPage>(target, 'shell.read', {
        id,
        offset: offset.current,
        version,
        wait_ms: 5000,
      });
      if (signal.aborted) return;
      const running = page.status.state === 'running' && !!page.status.pid;
      if (!running) enable(false);
      onChange(page.status);
      if (page.truncated) {
        term.reset();
        term.writeln('[仅保留最近的终端输出]');
      }
      // Keep stdin disabled while replaying old escape sequences. Await the
      // parser so a slow browser cannot accumulate unbounded output.
      if (page.output) await new Promise<void>((done) => term.write(page.output, done));
      offset.current = page.offset;
      if (signal.aborted) return;
      version = page.status.version;
      if (page.more) return 0;
      if (running) enable(true);
      if (live(page.status)) return 0;
    }, toast);
    return () => {
      disposed = true;
      stop();
      input.dispose();
      sizes.dispose();
      if (terminal.current === term) enable(false);
      writable = false;
    };
  }, [id, available, remote, target, toast, onChange]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl bg-[#10241f] text-white">
      <div className="relative min-h-0 flex-1">
        <div
          id="shellScreen"
          ref={screen}
          data-ready={available && ready}
          aria-label="终端窗口"
          className="absolute inset-3 overflow-hidden sm:inset-4"
        />
      </div>
      {ready && (
        <div
          className="grid grid-cols-[1fr_1fr_1.6fr_repeat(4,.85fr)] items-center gap-1 overflow-x-auto border-t border-white/15 px-2 py-1.5 sm:hidden"
          aria-label="终端快捷键"
        >
          {keys.map(([label, key]) => (
            <Button
              key={label}
              variant="ghost"
              size="sm"
              className="h-8 min-w-7 rounded-md bg-white/7 px-1 font-mono text-xs hover:bg-white/15 hover:text-white"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const term = terminal.current;
                if (!term) return;
                term.focus();
                term.input(
                  term.modes.applicationCursorKeysMode ? key.replace('\x1b[', '\x1bO') : key,
                  true,
                );
              }}
            >
              {label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

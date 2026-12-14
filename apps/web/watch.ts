import { message } from './types';

// One request per watcher, pausing hidden tabs. Late replies are ignored after
// the view changes. Only read operations belong here, never start/stop/steer.
export function watch(
  task: (signal: AbortSignal, manual: boolean) => Promise<number | void>,
  onError: (text: string) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let pending: Promise<void> | undefined;
  let done = false;

  async function run(manual: boolean) {
    if (signal.aborted || document.hidden || done) return;
    clearTimeout(timer);
    try {
      const delay = await task(signal, manual);
      if (delay == null) done = true;
      else if (!signal.aborted) timer = window.setTimeout(tick, delay);
    } catch (error) {
      if (!signal.aborted) {
        onError(message(error));
        timer = window.setTimeout(tick, 2400);
      }
    }
  }
  function read(manual: boolean) {
    return (pending ??= run(manual).finally(() => {
      pending = undefined;
    }));
  }
  function tick() {
    void read(false);
  }
  function stop() {
    controller.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', tick);
  }
  document.addEventListener('visibilitychange', tick);
  tick();
  return Object.assign(stop, { refresh: () => read(true) });
}

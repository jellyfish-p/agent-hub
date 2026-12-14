import { message } from './types';

// One request per watcher, pausing hidden tabs. Late replies are ignored after
// the view changes. Only read operations belong here, never start/stop/steer.
export function watch(
  task: (signal: AbortSignal) => Promise<number | void>,
  onError: (text: string) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let running = false;
  let done = false;

  async function read() {
    if (signal.aborted || document.hidden || running || done) return;
    clearTimeout(timer);
    running = true;
    try {
      const delay = await task(signal);
      if (delay == null) done = true;
      else if (!signal.aborted) timer = window.setTimeout(read, delay);
    } catch (error) {
      if (!signal.aborted) {
        onError(message(error));
        timer = window.setTimeout(read, 2400);
      }
    } finally {
      running = false;
    }
  }
  document.addEventListener('visibilitychange', read);
  void read();
  return () => {
    controller.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', read);
  };
}

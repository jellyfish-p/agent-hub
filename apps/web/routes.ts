import { useCallback } from 'react';
import { generatePath, useNavigate, type NavigateOptions } from 'react-router';
import type { Tab } from './types';

const device = '/devices/:device';
export const paths = {
  overview: '/',
  device,
  task: device + '/tasks/:id',
  terminal: device + '/terminal',
  window: device + '/terminal/:id',
  files: device + '/files',
} as const;

// Only stable device and record identifiers belong in the URL. Neither
// aliases nor task payloads, file paths or credentials go into history.state.
export function workspacePath(device: string, tab: Tab = 'agent', id?: string) {
  if (tab === 'files') return generatePath(paths.files, { device });
  if (tab === 'terminal')
    return id ? generatePath(paths.window, { device, id }) : generatePath(paths.terminal, { device });
  return id ? generatePath(paths.task, { device, id }) : generatePath(paths.device, { device });
}

// A single Radix tab click can fire both pointer and focus events before
// React commits. The browser URL already reflects the first navigation.
export function usePageNavigation() {
  const navigate = useNavigate();
  return useCallback(
    (path: string, options?: NavigateOptions) => {
      const current = window.location.pathname.replace(/\/$/, '') || '/';
      if (path !== current) void navigate(path, options);
    },
    [navigate],
  );
}

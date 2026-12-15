import { harnessName } from './harnesses';
import type { Catalog, HistorySource, NativeSource } from './types';
import { nativeSources } from './types';

export function basenameOf(path?: string) {
  if (!path) return '';
  const trimmed = path.replace(/[\\/]+$/, '');
  if (!trimmed) return path;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function installedNativeSources(catalog?: Catalog): NativeSource[] {
  if (!catalog) return [];
  return nativeSources.filter((src) => Object.hasOwn(catalog.agents, src));
}

export function sourceLabel(source: HistorySource) {
  if (source === 'hub') return 'Hub';
  return harnessName(source);
}

const shortLabels: Record<HistorySource, string> = {
  hub: 'Hub',
  codex: 'Codex',
  agy: 'agy',
  claude: 'Claude',
  gemini: 'Gemini',
  opencode: 'OpenCode',
};

export function shortSourceLabel(source: HistorySource) {
  return shortLabels[source] ?? harnessName(source);
}

const sameYearTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

const fullDateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

const clockTime = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
});

/** Format a Unix timestamp (seconds) compactly in Chinese. */
export function formatUnixTime(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return '';
  const ms = seconds * 1000;
  const diff = Math.floor((Date.now() - ms) / 1000);
  if (diff >= 0 && diff < 60) return '刚刚';
  if (diff >= 60 && diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff >= 3600 && diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  const d = new Date(ms);
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) return sameYearTime.format(d);
  return fullDateTime.format(d);
}

/** Format a Unix timestamp (seconds) for message bubbles. */
export function formatMessageTime(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return '';
  const d = new Date(seconds * 1000);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return clockTime.format(d);
  }
  if (d.getFullYear() === now.getFullYear()) return sameYearTime.format(d);
  return fullDateTime.format(d);
}

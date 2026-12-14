import { check } from '../storage/common.js';
import type { AgentSpec } from './runtime.js';

// In headless Gemini CLI, leaving plan mode can switch automatically to YOLO.
// Never present it as a read-only permission profile.
const geminiModes = ['default', 'auto_edit', 'yolo'];

export function cliModes(agent: string, help: string): string[] {
  if (agent === 'opencode') return /(?:^|\s)--auto(?=\s|,|$)/.test(help) ? ['default', 'auto'] : [];
  if (agent !== 'gemini') return [];
  // Yargs can wrap the choices onto a separate line. Ignore references to
  // approval modes under unrelated flags, particularly the legacy --yolo.
  const option = help.split(/(?:^|\s)--approval-mode(?=\s|=|$)/, 2)[1]?.split(/\s+-[a-z-]/i, 1)[0];
  if (!option) return [];
  const choices = option.match(/\[choices:\s*([^\]]+)\]/i)?.[1] ?? option;
  return geminiModes.filter((mode) => new RegExp('\\b' + mode + '\\b').test(choices));
}

export function cliPermissionArgs({ agent, permission }: AgentSpec): string[] {
  if (permission == null) return [];
  if (agent === 'gemini') {
    check(geminiModes.includes(permission), 'Unsupported Gemini approval mode');
    return ['--approval-mode', permission];
  }
  if (agent === 'opencode') {
    check(permission === 'default' || permission === 'auto', 'Unsupported OpenCode permission mode');
    // With --auto omitted, OpenCode applies the user's configured rules.
    if (permission === 'auto') return ['--auto'];
  }
  return [];
}

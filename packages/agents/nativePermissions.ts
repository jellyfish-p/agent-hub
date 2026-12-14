import { check, type AgentHooks, type AgentSpec, type Fields } from './runtime.js';

const modes = ['default', 'auto', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'];

export function claudeModes(help: string, steer: boolean) {
  const option = (
    help.split(/^\s*--permission-mode\b/m)[1] ?? help.split('--permission-mode ')[1]
  )?.split(/\s--[a-z]/)[0];
  if (!option) return [];
  const choices = option.match(/choices:\s*([^)]+)/i)?.[1] ?? option;
  // Recent Claude versions print "manual" as an alias of "default".
  const names = new Set(choices.match(/[a-zA-Z]+/g));
  if (names.has('manual')) names.add('default');
  if (!steer || !help.includes('--permission-prompt-tool')) names.delete('default');
  return modes.filter((name) => names.has(name));
}

export function claudePermissionArgs(spec: AgentSpec): string[] {
  const mode = spec.permission;
  if (mode === undefined) return [];
  check(modes.includes(mode), 'Unsupported Claude permission mode');
  const interactive = spec.supports_steer && spec.permission_prompt;
  check(mode !== 'default' || interactive, 'Claude CLI cannot request manual approval');
  const args = ['--permission-mode', mode];
  if (interactive && mode !== 'dontAsk' && mode !== 'bypassPermissions')
    args.push('--permission-prompt-tool', 'stdio');
  return args;
}

// Raw tool arguments belong only in the live approval, never the transcript.
// Refuse if the entire operation cannot fit in a single review.
export async function review(hooks: AgentHooks, signal: AbortSignal, title: string, data: Fields) {
  if (!hooks.approve || signal.aborted || hooks.signal.aborted) return false;
  try {
    const detail = JSON.stringify(data, null, 2);
    if (title.length > 128 || detail.length > 16384) return false;
    const allowed = await hooks.approve({ title, detail }, signal);
    return allowed === true && !signal.aborted && !hooks.signal.aborted;
  } catch {
    return false;
  }
}

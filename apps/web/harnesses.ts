// Keep the six icons as same-origin assets. The relay's CSP excludes data URLs.
import antigravity from '@lobehub/icons-static-svg/icons/antigravity-color.svg?no-inline';
import claude from '@lobehub/icons-static-svg/icons/claudecode-color.svg?no-inline';
import codex from '@lobehub/icons-static-svg/icons/codex-color.svg?no-inline';
import gemini from '@lobehub/icons-static-svg/icons/geminicli-color.svg?no-inline';
import ollama from '@lobehub/icons-static-svg/icons/ollama.svg?no-inline';
import opencode from '@lobehub/icons-static-svg/icons/opencode.svg?no-inline';

export const harnesses = new Map([
  ['codex', { name: 'Codex', icon: codex, subtitle: 'OpenAI CLI' }],
  ['claude', { name: 'Claude Code', icon: claude, subtitle: 'Anthropic CLI' }],
  ['ollama', { name: 'Ollama', icon: ollama, subtitle: '本机推理服务' }],
  ['gemini', { name: 'Gemini CLI', icon: gemini, subtitle: 'Google CLI' }],
  ['opencode', { name: 'OpenCode', icon: opencode, subtitle: '多模型终端代理' }],
  ['agy', { name: 'Antigravity', icon: antigravity, subtitle: 'ACP 代理协议' }],
]);

export function harnessName(agent: string) {
  return harnesses.get(agent)?.name ?? agent;
}

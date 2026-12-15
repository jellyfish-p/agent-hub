import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve as absolute } from 'node:path';
import {
  agyVariant,
  effortLevels,
  isModelId,
  speedLevels,
  speeds,
  type Speed,
} from '../protocol/jobs.js';
import { listCodexModels } from './codex.js';
import { strictFlags } from './strictRemote.js';
import { claudeModes } from './nativePermissions.js';
import { cliModes } from './cliPermissions.js';
import { check, type Fields } from './runtime.js';

const TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const CLAUDE = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGY = ['none', ...CLAUDE];
export const OLLAMA = 'http://127.0.0.1:11434';
const MAC_CODEX =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

function isEffort(value: unknown): value is string {
  return typeof value === 'string' && value.toLowerCase() !== 'default' && TOKEN.test(value);
}

// Only a continuation of the same model may inherit effort and speed.
export function resolve(
  agent: string,
  entry: Fields,
  args: Fields,
  prior?: Fields | null,
): [string, string, Speed?] {
  check(args.swarm === undefined || typeof args.swarm === 'boolean', 'Invalid Swarm option');
  if (args.swarm)
    check(agent === 'agy' && entry.supports_swarm, 'Swarm requires a supported agy installation');
  let model = args.model ?? prior?.model;
  let effort = args.effort;
  check(isModelId(model), `${agent} requires an explicit model ID`);
  const variant = agent === 'agy' && agyVariant(model, entry.model_efforts);
  if (variant) {
    check(
      effort == null || effort === '' || effort === variant.effort,
      'Conflicting agy model variant and effort',
    );
    model = variant.model;
    effort = variant.effort;
  }
  effort ??= model === prior?.model ? (prior?.effort ?? '') : '';
  check(effort === '' || isEffort(effort), 'Invalid effort');
  if (agent === 'ollama') check(entry.models?.includes(model), 'Choose an installed Ollama model');
  const options = effortLevels(agent, entry, model);
  check(!options.length || effort, `${agent} requires an explicit effort for ${model}`);
  check(
    !effort || options.includes(effort),
    `Unsupported effort '${effort}' for ${agent}/${model}. Available: ${options.join(', ') || 'no adjustable levels'}`,
  );
  const available = speedLevels(entry, model);
  if (args.speed != null) {
    check(available.includes(args.speed), `Unsupported speed for ${agent}/${model}`);
    return [model, effort, args.speed];
  }
  if (prior?.speed && model === prior.model && available.includes(prior.speed))
    return [model, effort, prior.speed];
  // A resumed Codex thread can carry its previous tier across model changes.
  if (prior?.speed && agent === 'codex' && entry.supports_steer) return [model, effort, 'standard'];
  return [model, effort];
}

function unique(items: string[]) {
  return [...new Set(items)];
}

export function codexOptions(catalog: Fields) {
  const supported = new Map<string, string[]>();
  const modelSpeeds = new Map<string, Speed[]>();
  const legacyFast: string[] = [];
  const names = new Map<string, string>();
  for (const item of catalog.data ?? []) {
    const model = item?.model ?? item?.id;
    if (!isModelId(model) || item.hidden || supported.has(model)) continue;
    const options = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : [];
    supported.set(
      model,
      unique(
        options
          .map((v: Fields | string) => (typeof v === 'string' ? v : v?.reasoningEffort))
          .filter(isEffort),
      ),
    );
    if (typeof item.displayName === 'string' && item.displayName.trim())
      names.set(model, item.displayName.trim());
    // New app servers advertise service tier IDs. Older ones only list speed names.
    const tiers = Array.isArray(item.serviceTiers) ? item.serviceTiers : item.additionalSpeedTiers;
    if (Array.isArray(tiers)) {
      const ids = tiers.map((tier) => (typeof tier === 'string' ? tier : tier?.id));
      if (ids.includes('fast') && !ids.includes('priority')) legacyFast.push(model);
      const available = speeds.filter(
        (speed) =>
          speed === 'standard' || ids.includes(speed) || (speed === 'fast' && ids.includes('priority')),
      );
      if (available.length > 1) modelSpeeds.set(model, available);
    }
  }
  return {
    models: [...supported.keys()],
    source: catalog.unavailable ? 'unavailable' : 'app-server',
    permission_modes: catalog.permission_modes,
    model_names: Object.fromEntries(names),
    model_efforts: Object.fromEntries(supported),
    model_speeds: Object.fromEntries(modelSpeeds),
    legacy_fast_models: legacyFast,
    efforts: unique([...supported.values()].flat()),
  };
}

function versionAtLeast(version: string, major: number, minor: number, patch: number) {
  const match = /\b(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  if (Number(match[1]) !== major) return Number(match[1]) > major;
  if (Number(match[2]) !== minor) return Number(match[2]) > minor;
  return Number(match[3]) >= patch;
}

export function claudeOptions(help: string, models: string[], version: string) {
  const streaming =
    help.includes('--output-format') &&
    help.includes('stream-json') &&
    help.includes('--include-partial-messages');
  const steer = streaming && help.includes('--input-format') && help.includes('--replay-user-messages');
  const detail = help.split('--effort')[1]?.split('\n  -')[0]?.slice(0, 400);
  let efforts = detail ? CLAUDE.filter((v) => new RegExp('\\b' + v + '\\b').test(detail)) : [];
  if (help.includes('--effort') && !efforts.length) efforts = ['low', 'medium', 'high'];
  // Only advertise per-session settings and priorities on builds with known support.
  const atLeast = (patch: number) => versionAtLeast(version, 2, 1, patch);
  const modelSpeeds = new Map<string, Speed[]>();
  if (atLeast(205) && /(?:^|\s)--settings(?:\s|$)/m.test(help)) {
    for (const model of models) {
      if (
        model === 'opus' ||
        /^claude-opus-5(?:[-.]5)?(?:-\d{8})?(?:\[1m\])?$/.test(model) ||
        (atLeast(322) && /^claude-fable-5[-.]2(?:-\d{8})?(?:\[1m\])?$/.test(model))
      )
        modelSpeeds.set(model, ['standard', 'fast']);
    }
  }
  const permission_modes = claudeModes(help, steer);
  return {
    streaming,
    strict_remote: steer && permission_modes.includes('default') && strictFlags(help),
    permission_modes,
    permission_prompt: steer && help.includes('--permission-prompt-tool'),
    efforts,
    model_speeds: Object.fromEntries(modelSpeeds),
    supports_steer: steer,
    model_efforts: Object.fromEntries(
      models.map((name) => [name, effortLevels('claude', { efforts }, name)]),
    ),
    ...(steer
      ? {
          transport: 'stream-json',
          steer_priorities: atLeast(286) ? ['next', 'now', 'later'] : ['next'],
        }
      : {}),
  };
}

export function openCodeOptions(text: string, help: string) {
  const models = new Set<string>(),
    variants = new Map<string, string[]>();
  for (const row of text.split(/\r?\n/).slice(0, 300)) {
    const [name, variant] = row.trim().split('#');
    if (!isModelId(name)) continue;
    models.add(name);
    if (isEffort(variant)) variants.set(name, unique([...(variants.get(name) ?? []), variant]));
  }
  return {
    models: [...models],
    source: 'catalog',
    efforts: unique([...CLAUDE, ...[...variants.values()].flat()]),
    model_efforts: Object.fromEntries(variants),
    variant_mode: help.includes('--variant') ? 'flag' : 'suffix',
    effort_source: 'variant candidates',
  };
}

export function agyOptions(text: string, version: string) {
  const models = new Map<string, Set<string>>();
  for (const row of text.split(/\r?\n/)) {
    const [id, label] = row.split('\t');
    if (!id || !label || !/^[a-zA-Z0-9][\w./:@-]{0,159}$/.test(id)) continue;
    const at = id.lastIndexOf('-');
    const effort = at > 0 && AGY.includes(id.slice(at + 1)) ? id.slice(at + 1) : '';
    const model = effort ? id.slice(0, at) : id;
    if (!isModelId(model)) continue;
    if (!models.has(model)) models.set(model, new Set());
    if (effort) models.get(model)!.add(effort);
  }
  return {
    models: [...models.keys()],
    source: 'acp',
    // Swarm shipped in 1.5.5. Check the session's actual command list before sending.
    supports_swarm: versionAtLeast(version, 1, 5, 5),
    model_efforts: Object.fromEntries(
      [...models].map(([k, levels]) => [k, AGY.filter((v) => levels.has(v))]),
    ),
  };
}

async function ollamaCatalog() {
  const res = await fetch(OLLAMA + '/api/tags', {
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
  });
  check(res.ok, 'Ollama API unavailable');
  const models: string[] = ((await res.json()) as Fields).models
    .map((m: Fields) => m.name)
    .filter(isModelId);
  const values = new Map<string, Fields>();
  const queue = models.values();
  const signal = AbortSignal.timeout(5000);
  async function worker() {
    for (const model of queue) {
      if (signal.aborted) break;
      try {
        const response = await fetch(OLLAMA + '/api/show', {
          method: 'POST',
          signal,
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model }),
        });
        if (!response.ok) continue;
        const thinking = ((await response.json()) as Fields).thinking;
        if (!Array.isArray(thinking?.values)) continue;
        const options = new Map<string, string | boolean>();
        for (const raw of thinking.values) {
          if (typeof raw === 'boolean') options.set(raw ? 'on' : 'off', raw);
          if (isEffort(raw)) options.set(raw, raw);
        }
        if (options.size === 1 && options.get('off') === false) options.clear();
        values.set(model, Object.fromEntries(options));
      } catch {
        /* Older Ollama versions may lack a thinking catalog. */
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  const model_efforts = Object.fromEntries(
    models.map((name) => [name, Object.keys(values.get(name) ?? {})]),
  );
  return {
    models,
    source: 'installed',
    executable: null,
    version: 'local API',
    streaming: true,
    supports_steer: false,
    model_efforts,
    think_values: Object.fromEntries(values),
    efforts: unique(Object.values(model_efforts).flat()),
  };
}

function locate(name: string) {
  const candidates = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, name));
  if (name === 'codex') candidates.push(MAC_CODEX);
  for (const dir of [
    join(homedir(), '.local/bin'),
    join(homedir(), '.opencode/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ])
    candidates.push(join(dir, name));
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return absolute(file);
    } catch {
      /* Try the next directory. */
    }
  }
}

async function probe(name: string, cwd: string): Promise<Fields | undefined> {
  const executable = locate(name);
  if (!executable) return;
  const entry: Fields = {
    executable,
    version: '',
    models: [],
    source: 'unavailable',
    efforts: [],
    model_efforts: {},
    streaming: false,
    supports_steer: false,
  };
  function output(...args: string[]) {
    return new Promise<string>((accept, reject) => {
      const child = execFile(
        executable!,
        args,
        {
          timeout: name === 'agy' && args.includes('models') ? 22000 : 8000,
          killSignal: 'SIGKILL',
          maxBuffer: 16 * 1024 ** 2,
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          if (err && (err.killed || typeof err.code !== 'number')) reject(err);
          else accept(stdout + (args.includes('--help') ? '\n' + stderr : ''));
        },
      );
      child.stdin?.end();
    });
  }
  try {
    entry.version = (await output('--version')).trim().slice(0, 128);
    switch (name) {
      case 'codex': {
        const help = await output('app-server', '--help').catch(() => '');
        entry.streaming = entry.supports_steer = help.includes('--stdio');
        if (entry.supports_steer)
          Object.assign(entry, codexOptions(await listCodexModels(executable, cwd)));
        else entry.permission_modes = ['read-only', 'full'];
        break;
      }
      case 'agy': {
        const help = await output('acp', '--help');
        if (!help.includes('--stdio')) return;
        entry.permission_modes = ['ask', ...(help.includes('--sandbox') ? ['sandbox'] : []), 'deny'];
        entry.supports_full_access = help.includes('--dangerously-skip-permissions');
        Object.assign(entry, { streaming: true, supports_steer: true, transport: 'acp', efforts: AGY });
        Object.assign(entry, agyOptions(await output('models'), entry.version));
        break;
      }
      case 'claude':
        entry.models = unique(
          [process.env.ANTHROPIC_MODEL, 'sonnet', 'opus', 'haiku'].filter(isModelId),
        );
        entry.source = 'aliases';
        Object.assign(entry, claudeOptions(await output('--help'), entry.models, entry.version));
        break;
      case 'opencode': {
        const help = await output('run', '--help');
        entry.permission_modes = cliModes(name, help);
        entry.streaming = help.includes('--format') && help.includes('json');
        Object.assign(entry, openCodeOptions(await output('models'), help));
        break;
      }
      case 'gemini': {
        if (isModelId(process.env.GEMINI_MODEL))
          Object.assign(entry, { models: [process.env.GEMINI_MODEL], source: 'environment' });
        const help = await output('--help');
        entry.permission_modes = cliModes(name, help);
        entry.streaming = help.includes('--output-format') && help.includes('stream-json');
      }
    }
  } catch {
    if (name === 'agy' && !entry.supports_steer) return;
    if (!entry.models.length)
      entry.note = 'No model catalog returned. Enter a model ID or refresh the catalog.';
  }
  return entry;
}

export async function discover(cwd = process.cwd()): Promise<Record<string, any>> {
  const names = ['codex', 'claude', 'ollama', 'gemini', 'opencode', 'agy'];
  const [entries, ollama] = await Promise.all([
    Promise.all(names.map((name) => probe(name, cwd))),
    ollamaCatalog().catch(() => null),
  ]);
  const found: Record<string, Fields> = {};
  names.forEach((name, i) => {
    if (entries[i]) found[name] = entries[i]!;
  });
  if (ollama) found.ollama = ollama;
  else if (found.ollama) found.ollama.note = 'Local API offline';
  return found;
}

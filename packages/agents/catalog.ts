import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve as absolute } from 'node:path';
import { check, type Fields } from './runtime.js';

const TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const CLAUDE = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGY = ['none', ...CLAUDE];
export const OLLAMA = 'http://127.0.0.1:11434';
const MAC_CODEX =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

function claudeLevels(model: string, choices: string[]) {
  if (/(opus|sonnet)-4[-.]6\b/.test(model)) return choices.filter((x) => x !== 'xhigh');
  if (/(haiku-4|(?:opus|sonnet)-4(?:$|[-.](?:[012345]|20\d{6})\b)|claude-3)/.test(model)) return [];
  return choices;
}

// An explicit empty string clears a preset. Switching models clears inherited effort.
export function resolve(
  agent: string,
  entry: Fields,
  args: Fields,
  prior?: Fields | null,
): [string, string] {
  const base = prior ?? { model: entry.default_model, effort: entry.default_effort };
  let model = args.model ?? base.model ?? '';
  let effort = args.effort;
  check(
    typeof model === 'string' &&
      model.length <= 160 &&
      !model.startsWith('-') &&
      /^[\p{L}\p{N}._:/@\[\]-]*$/u.test(model),
    'Invalid model ID',
  );
  const variants = entry.model_efforts ?? {};
  const at = model.lastIndexOf('-');
  if (agent === 'agy' && at > 0) {
    const name = model.slice(0, at),
      suffix = model.slice(at + 1);
    if (Object.hasOwn(variants, name) && variants[name].includes(suffix)) {
      check(
        effort == null || effort === '' || effort === suffix,
        'Conflicting agy model variant and effort',
      );
      model = name;
      effort = suffix;
    }
  }
  effort ??= model === (base.model ?? '') ? (base.effort ?? '') : '';
  check(typeof effort === 'string' && (!effort || TOKEN.test(effort)), 'Invalid effort');
  if (agent === 'ollama') check(entry.models?.includes(model), 'Choose an installed Ollama model');
  if (!effort) return [model, ''];
  if (agent === 'opencode') check(model, 'OpenCode variants require an explicit provider/model');
  let options: string[] = Object.hasOwn(variants, model) ? variants[model] : (entry.efforts ?? []);
  if (agent === 'claude') options = claudeLevels(model, options);
  check(
    options.includes(effort),
    `Unsupported effort '${effort}' for ${agent}/${model || 'default'}. Available: ${options.join(', ') || 'only client default'}`,
  );
  return [model, effort];
}

function unique(items: string[]) {
  return [...new Set(items)];
}

export function codexOptions(catalog: Fields) {
  const models: string[] = [];
  const supported = new Map<string, string[]>(),
    defaults = new Map<string, string>();
  for (const item of catalog.models ?? []) {
    const name = item.slug;
    if (!name || (item.visibility ?? 'list') !== 'list') continue;
    models.push(name);
    if (Array.isArray(item.supported_reasoning_levels)) {
      const choices = unique(
        item.supported_reasoning_levels
          .map((v: Fields | string) => (typeof v === 'string' ? v : v.effort))
          .filter((v: unknown) => typeof v === 'string' && TOKEN.test(v)),
      );
      supported.set(name, choices);
      if (choices.includes(item.default_reasoning_level))
        defaults.set(name, item.default_reasoning_level);
    }
  }
  return {
    models,
    source: 'bundled',
    model_efforts: Object.fromEntries(supported),
    model_defaults: Object.fromEntries(defaults),
    efforts: unique([...supported.values()].flat()),
  };
}

export function claudeOptions(help: string, models: string[], version: string) {
  const streaming =
    help.includes('--output-format') &&
    help.includes('stream-json') &&
    help.includes('--include-partial-messages');
  const steer = streaming && help.includes('--input-format') && help.includes('--replay-user-messages');
  const detail = help.split('--effort')[1]?.split('\n  -')[0]?.slice(0, 400);
  let efforts = detail ? CLAUDE.filter((v) => new RegExp('\\b' + v + '\\b').test(detail)) : [];
  if (help.includes('--effort') && efforts.length < 2) efforts = ['low', 'medium', 'high'];
  // Only advertise priority controls on CLI builds with known support.
  const match = /\b(\d+)\.(\d+)\.(\d+)/.exec(version);
  const modern =
    match &&
    (+match[1]! > 2 ||
      (+match[1]! === 2 && (+match[2]! > 1 || (+match[2]! === 1 && +match[3]! >= 286))));
  return {
    streaming,
    efforts,
    supports_steer: steer,
    model_efforts: Object.fromEntries(models.map((name) => [name, claudeLevels(name, efforts)])),
    ...(steer
      ? { transport: 'stream-json', steer_priorities: modern ? ['next', 'now', 'later'] : ['next'] }
      : {}),
  };
}

export function openCodeOptions(text: string, help: string) {
  const models = new Set<string>(),
    variants = new Map<string, string[]>();
  for (const row of text.split(/\r?\n/).slice(0, 300)) {
    const [name, variant] = row.trim().split('#');
    if (!name) continue;
    models.add(name);
    if (variant && TOKEN.test(variant))
      variants.set(name, unique([...(variants.get(name) ?? []), variant]));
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

export function agyOptions(text: string) {
  const models = new Map<string, Set<string>>();
  for (const row of text.split(/\r?\n/)) {
    const [id, label] = row.split('\t');
    if (!id || !label || !/^[a-zA-Z0-9][\w./:@-]{0,159}$/.test(id)) continue;
    const at = id.lastIndexOf('-');
    const effort = at > 0 && AGY.includes(id.slice(at + 1)) ? id.slice(at + 1) : '';
    const model = effort ? id.slice(0, at) : id;
    if (!models.has(model)) models.set(model, new Set());
    if (effort) models.get(model)!.add(effort);
  }
  return {
    models: [...models.keys()],
    source: 'acp',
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
  const models: string[] = ((await res.json()) as Fields).models.map((m: Fields) => m.name);
  const defaults = new Map<string, string>(),
    values = new Map<string, Fields>();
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
          if (typeof raw === 'string' && TOKEN.test(raw)) options.set(raw, raw);
        }
        if (options.size === 1 && options.get('off') === false) options.clear();
        for (const [name, value] of options) if (value === thinking.default) defaults.set(model, name);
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
    model_defaults: Object.fromEntries(defaults),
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

async function probe(name: string): Promise<Fields | undefined> {
  const executable = locate(name);
  if (!executable) return;
  const entry: Fields = {
    executable,
    version: '',
    models: [],
    source: 'default',
    efforts: [],
    model_efforts: {},
    model_defaults: {},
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
        Object.assign(entry, codexOptions(JSON.parse(await output('debug', 'models', '--bundled'))));
        break;
      }
      case 'agy':
        if (!(await output('acp', '--help')).includes('--stdio')) return;
        Object.assign(entry, { streaming: true, supports_steer: true, transport: 'acp', efforts: AGY });
        Object.assign(entry, agyOptions(await output('models')));
        break;
      case 'claude':
        entry.models = unique(
          [process.env.ANTHROPIC_MODEL ?? '', 'sonnet', 'opus', 'haiku'].filter(Boolean),
        );
        entry.source = 'aliases';
        Object.assign(entry, claudeOptions(await output('--help'), entry.models, entry.version));
        break;
      case 'opencode': {
        const help = await output('run', '--help');
        entry.streaming = help.includes('--format') && help.includes('json');
        Object.assign(entry, openCodeOptions(await output('models'), help));
        break;
      }
      case 'gemini': {
        if (process.env.GEMINI_MODEL)
          Object.assign(entry, { models: [process.env.GEMINI_MODEL], source: 'environment' });
        const help = await output('--help');
        entry.streaming = help.includes('--output-format') && help.includes('stream-json');
      }
    }
  } catch {
    if (name === 'agy' && !entry.supports_steer) return;
    entry.note = "No model catalog returned. Use the installed client's default.";
  }
  return entry;
}

export async function discover(): Promise<Record<string, any>> {
  const names = ['codex', 'claude', 'ollama', 'gemini', 'opencode', 'agy'];
  const [entries, ollama] = await Promise.all([
    Promise.all(names.map(probe)),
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

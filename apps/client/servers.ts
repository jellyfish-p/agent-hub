import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { atomic, check, directory, errorText, load, sha } from '../../packages/storage/common.js';
import { profile, validateUrl } from '../../packages/transport/profile.js';

const base = join(homedir(), '.agent-hub', 'v2');
export const configFile = join(base, 'servers.json');

const namePattern = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;
const path = z.string().refine(isAbsolute).optional();
const server = z.object({
  name: z.string().regex(namePattern),
  url: z.string().refine((value) => {
    try {
      return validateUrl(value).href === value;
    } catch {
      return false;
    }
  }),
  profile: path,
  project: path,
});
export type Server = z.infer<typeof server>;

export function address(input: string) {
  const value = input.trim();
  const hint = '请输入服务端域名或 wss://host/ws 地址，仅本机可使用明文 ws://。';
  check(value && !/[\s\\?#@]/.test(value), hint);
  const url = URL.parse(value.includes('://') ? value : 'https://' + value);
  check(url && ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol), hint);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.pathname === '/') url.pathname = '/ws';
  return validateUrl(url.href).href;
}

export function servers(): Server[] {
  if (!existsSync(configFile)) return [];
  const parsed = server.array().safeParse(load(configFile));
  check(parsed.success, '服务端配置格式错误，请检查 ' + configFile);
  const list = parsed.data;
  for (const key of ['name', 'url'] as const)
    check(new Set(list.map((s) => s[key])).size === list.length, '服务端名称或地址重复');
  return list;
}

export function findServer(name: string, list = servers()) {
  const entry = list.find((s) => s.name === name);
  check(entry, '未找到服务端 ' + name + '，请运行 agent-hub server list');
  return entry;
}

// Never send the password in a paired profile to a different endpoint.
export function paired(entry: Server) {
  check(entry.profile, '尚未配对，请运行 agent-hub server edit ' + entry.name);
  let cfg;
  try {
    cfg = profile(entry.profile);
  } catch {
    throw Error('无法读取电脑配对文件，请检查文件路径及格式。');
  }
  check(cfg.kind === 'computer', '请选择这台电脑的配对文件。');
  check(new URL(cfg.url).href === entry.url, '配对文件与服务端地址不一致，请选择对应的电脑配对文件。');
  const key = sha(JSON.stringify([entry.url, cfg.name, cfg.password, entry.project]));
  return { cfg, state: join(base, 'state', 'servers', key) };
}

function localPath(value: string, cwd: string) {
  check(value.trim(), '文件路径不能为空。');
  if (value === '~') return homedir();
  return value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : resolve(cwd, value);
}

function save(entry: Server, edit: boolean) {
  check(namePattern.test(entry.name), '名称应以文字或数字开头，可含 .、-、_，最多 64 个字符。');
  const list = servers();
  const index = list.findIndex((s) => s.name === entry.name);
  if (edit) check(index >= 0, '找不到要修改的服务端。');
  else check(index < 0, '服务端名称已存在，请用 agent-hub server edit 修改。');
  check(!list.some((s, i) => i !== index && s.url === entry.url), '服务端地址已存在。');
  if (entry.profile) paired(entry);
  if (entry.project) {
    check(existsSync(entry.project) && statSync(entry.project).isDirectory(), '项目目录不存在。');
    entry.project = realpathSync(entry.project);
  }
  if (edit) list[index] = entry;
  else list.push(entry);
  directory(dirname(configFile));
  atomic(configFile, list);
  console.error('已保存', entry.name, entry.url);
  if (!entry.profile || !entry.project)
    console.error('请运行 agent-hub server edit ' + entry.name + ' 补充电脑配对文件和项目目录。');
  else console.error('运行 agent-hub client 连接所有已配置的服务端。');
}

export async function setup(cwd = process.cwd(), edit?: Server, name?: string) {
  const output = process.stderr;
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY });
  rl.on('SIGINT', () => rl.close());
  let done = false;
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (label: string, fallback = '') => {
    output.write(label + (fallback ? ' [' + fallback + ']' : '') + '：');
    const answer = await lines.next();
    if (answer.done && process.stdin.isTTY) {
      done = true;
      throw Error('已取消');
    }
    return answer.value?.trim() || fallback;
  };
  try {
    do {
      try {
        const value = await ask(
          edit ? '服务端地址' : '服务端地址（如 https://hub.example.com，回车跳过）',
          edit?.url,
        );
        if (!value) return;
        const url = address(value);
        const host = new URL(url).host.replaceAll(':', '-').slice(0, 64);
        const suggested = namePattern.test(host) ? host : 'hub';
        const alias = edit?.name ?? name ?? (await ask('服务端名称', suggested));
        const file = await ask(
          '电脑配对文件（.secret.json 路径，可稍后填写）',
          edit?.url === url ? edit.profile : undefined,
        );
        const project = file ? await ask('项目目录', edit?.project ?? cwd) : edit?.project;
        save(
          {
            name: alias,
            url,
            profile: file ? localPath(file, cwd) : undefined,
            project: project ? localPath(project, cwd) : undefined,
          },
          !!edit,
        );
      } catch (error) {
        if (done) return;
        if (!process.stdin.isTTY) throw error;
        console.error(errorText(error));
        continue;
      }
      if (edit || name || !/^y(es)?$/i.test(await ask('继续添加服务端？[y/N]'))) return;
    } while (!done);
  } finally {
    rl.close();
  }
}

export async function manageServers(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    options: { profile: { type: 'string' }, project: { type: 'string' } },
    allowPositionals: true,
  });
  const [action = 'list', name, input] = positionals;
  const list = servers();
  const changes = values.profile !== undefined || values.project !== undefined;
  const usage =
    'agent-hub server add|edit NAME [URL] [--profile FILE] [--project DIR] | list | remove NAME';
  if (action === 'list') {
    check(positionals.length <= 1 && !changes, usage);
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (action === 'remove') {
    check(positionals.length === 2 && !changes, usage);
    const entry = findServer(name, list);
    atomic(
      configFile,
      list.filter((s) => s !== entry),
    );
    console.log('已移除', name);
    return;
  }
  check(['add', 'edit'].includes(action) && positionals.length <= 3, usage);
  if (name) check(namePattern.test(name), '无效的服务端名称。');
  if (action === 'add' && name) check(!list.some((s) => s.name === name), '服务端名称已存在。');
  if (action === 'edit') check(name, usage);
  const old = action === 'edit' ? findServer(name, list) : undefined;
  if (!input && !changes && process.stdin.isTTY) return setup(process.cwd(), old, name);
  check(name && (input || (old && changes)), usage);
  const url = input ? address(input) : old!.url;
  save(
    {
      name,
      url,
      profile:
        values.profile !== undefined
          ? localPath(values.profile, process.cwd())
          : old?.url === url
            ? old.profile
            : undefined,
      project: values.project !== undefined ? localPath(values.project, process.cwd()) : old?.project,
    },
    !!old,
  );
}

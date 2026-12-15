#!/usr/bin/env node
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { version } from '../version.js';
import { findServer, manageServers, paired, servers, setup } from './servers.js';
import { initialize, profile } from '../../packages/transport/profile.js';
import { atomic, check, directory, errorText, load } from '../../packages/storage/common.js';

const help = `Agent Hub
  agent-hub setup
  agent-hub server add NAME URL [--profile FILE] [--project DIR]
  agent-hub server edit NAME [URL] [--profile FILE] [--project DIR]
  agent-hub server list
  agent-hub server remove NAME
  agent-hub client [--server NAME ...]
  agent-hub register --server NAME ALIAS -- PROGRAM [ARG ...]
  agent-hub mcp --server NAME
  agent-hub query --server NAME [devices | ACTION DEVICE [JSON]]

  agent-hub init wss://HOST/ws [--out vault-v2] [--self-signed] [--computers tz mac-a mac-b] [--accounts web]
  agent-hub account add|rotate|revoke NAME [--vault vault-v2]
  agent-hub probe
  agent-hub client PROFILE PROJECT [--state DIR]
  agent-hub register [--state DIR] PROFILE NAME -- PROGRAM [ARG ...]
  agent-hub mcp PROFILE
  agent-hub query PROFILE [devices | ACTION DEVICE [JSON]]
  agent-hub-server PROFILE [--bind HOST] [--port PORT] [--library DIR]`;

function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function main(command: string, args: string[]) {
  if (command === '--version' || command === '-v') {
    console.log(version);
    return;
  }
  if (
    command === 'setup' ||
    (!command && process.stdin.isTTY && process.stderr.isTTY && !process.env.CI && !servers().length)
  ) {
    check(!args.length, help);
    return setup();
  }
  if (command === 'server') return manageServers(args);
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(help);
    return;
  }
  if (command === 'init') {
    const url = args.shift();
    check(url, help);
    let out = 'vault-v2',
      computers = ['tz', 'mac-a', 'mac-b'],
      accounts = ['web'],
      selfSigned = false;
    while (args.length) {
      const opt = args.shift();
      if (opt === '--out') {
        check(args[0], help);
        out = args.shift()!;
      } else if (opt === '--self-signed') selfSigned = true;
      else if (opt === '--computers' || opt === '--accounts') {
        const names: string[] = [];
        while (args.length && !args[0].startsWith('--')) names.push(args.shift()!);
        check(names.length, help);
        if (opt === '--computers') computers = names;
        else accounts = names;
      } else throw Error(help);
    }
    await initialize(resolve(out), url, computers, accounts, selfSigned);
    console.log('Created computer and relay profiles in', out);
    for (const name of accounts) console.log('Web account key:', join(out, name + '.key'));
    return;
  }
  if (command === 'account') {
    const { positionals, values } = parseArgs({
      args,
      options: { vault: { type: 'string' } },
      allowPositionals: true,
    });
    const [action, name] = positionals;
    check(positionals.length === 2 && ['add', 'rotate', 'revoke'].includes(action), help);
    const folder = resolve(values.vault ?? 'vault-v2');
    const { manage } = await import('../../packages/transport/accounts.js');
    await manage(folder, action, name);
    if (action !== 'revoke') console.log('Web account key:', join(folder, name + '.key'));
    console.log('Deploy the updated server.secret.json and restart the relay.');
    if (action === 'add')
      console.log('Deploy the updated computer profiles and restart those clients too.');
    return;
  }
  if (command === 'probe') {
    const { discover } = await import('../../packages/agents/index.js');
    return print(await discover());
  }
  const { positionals, values } = parseArgs({
    args,
    options: { state: { type: 'string' }, server: { type: 'string', multiple: true, default: [] } },
    allowPositionals: true,
  });
  const names = values.server;
  if (command === 'client' && !positionals.length) {
    check(values.state === undefined, '已保存的服务端分别管理状态目录。');
    const { serve } = await import('./worker.js');
    return serve(names);
  }
  check(['client', 'register', 'query', 'mcp'].includes(command), help);
  check(
    names.length <= 1 && (!names.length || (values.state === undefined && command !== 'client')),
    help,
  );
  const entry = names.length ? findServer(names[0]) : undefined;
  if (entry && command === 'register')
    check(entry.project, '请先运行 agent-hub server edit ' + entry.name + ' 设置项目目录。');
  const saved = entry && paired(entry);
  check(saved || positionals[0], help);
  const cfg = saved?.cfg ?? profile(positionals[0]);
  const rest = saved ? positionals : positionals.slice(1);
  const state =
    saved?.state ?? resolve(values.state ?? join(homedir(), '.agent-hub', 'v2', 'state', cfg.name));
  if (command === 'client') {
    check(rest.length === 1, help);
    const { work } = await import('./worker.js');
    return work(cfg, resolve(rest[0]), state);
  }
  if (command === 'register') {
    check(cfg.kind === 'computer', 'Choose the local computer profile');
    const [alias, ...argv] = rest;
    check(
      alias &&
        /^[\p{L}\p{N}_.-]{1,64}$/u.test(alias) &&
        alias !== '__proto__' &&
        argv.length &&
        argv.every(Boolean),
      help,
    );
    const { defaults } = await import('./workstation.js');
    const path = join(directory(state), 'commands.json');
    const entries = existsSync(path) ? load(path) : defaults();
    entries[alias] = argv;
    atomic(path, entries);
    console.log('Registered', alias, 'in', path);
    return;
  }
  if (command === 'mcp') {
    check(!rest.length, help);
    const { mcp } = await import('../mcp/index.js');
    return mcp(cfg);
  }
  const { Controller } = await import('../../packages/transport/socket.js');
  const conn = new Controller(cfg);
  const [action = 'devices', device, params = '{}'] = rest;
  try {
    if (action === 'devices') print(await conn.request(action));
    else {
      check(device, help);
      print(await conn.remote.peer(device, action, JSON.parse(params)));
    }
  } finally {
    conn.close();
  }
}

process.umask(0o077);
main(process.argv[2], process.argv.slice(3)).catch((err) => {
  console.error(errorText(err));
  process.exitCode = 1;
});

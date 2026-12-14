import { Link } from './wire.js';
const $ = (id) => document.getElementById(id);
const el = (tag, txt, cls) => {
  const node = document.createElement(tag);
  if (txt !== undefined) node.textContent = txt;
  if (cls) node.className = cls;
  return node;
};
let link,
  device = '',
  available = false,
  catalog = {},
  rows = [],
  tab = 'agent',
  chosen = null,
  offset = 0,
  attachments = [],
  waiting = false,
  current = null;
let notice,
  generation = 0,
  view = 0,
  reading = null,
  more = false;
const labels = {
  queued: '排队中',
  running: '运行中',
  stopping: '停止中',
  stopped: '已停止',
  done: '完成',
  failed: '失败',
  interrupted: '已中断',
};
const live = (state) => ['queued', 'running', 'stopping'].includes(state);
const bytes = (n) =>
  n < 1024
    ? n + ' B'
    : n < 1048576
      ? (n / 1024).toFixed(1) + ' KiB'
      : (n / 1048576).toFixed(1) + ' MiB';
function toast(t) {
  clearTimeout(notice);
  $('toast').textContent = t;
  $('toast').hidden = false;
  notice = setTimeout(() => ($('toast').hidden = true), 3500);
}
function fail(e) {
  toast(e.message || String(e));
}
function act(fn) {
  return (e) =>
    Promise.resolve()
      .then(() => fn(e))
      .catch(fail);
}
function button(label, fn) {
  const b = el('button', label);
  b.type = 'button';
  b.onclick = act(fn);
  return b;
}
function options(node, items, old) {
  node.replaceChildren(...items.map(([value, title]) => new Option(title, value)));
  if (items.some(([v]) => v === old)) node.value = old;
}
function drawer(on) {
  $('rail').classList.toggle('open', on);
  $('veil').hidden = !on;
}
$('historyButton').onclick = () => drawer(true);
$('hideRail').onclick = $('veil').onclick = () => drawer(false);
$('logout').onclick = () => {
  link?.close();
  location.reload();
};
$('profile').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    $('loginError').textContent = '正在配对…';
    const cfg = JSON.parse(await f.text());
    link?.close();
    link = new Link(cfg, (online) => {
      if (!online) {
        $('connection').textContent = '已断开';
        $('dot').classList.remove('on');
        available = false;
        generation++;
        syncForm();
        return;
      }
      $('login').hidden = true;
      $('work').hidden = false;
      $('identity').textContent = cfg.name;
      refresh(true).catch(fail);
    });
    await link.connect();
  } catch (e) {
    $('loginError').textContent = e.message;
  }
};
async function refresh(force = false) {
  if (!link?.ready) return;
  const gen = generation;
  const list = await link.request('devices');
  if (gen !== generation) return;
  const preferred = device || list.find((v) => v.online)?.name || list[0]?.name;
  options(
    $('target'),
    list.map((v) => [v.name, v.name]),
    preferred,
  );
  const online = !!list.find((v) => v.name === preferred)?.online;
  if (force || device !== preferred || online !== available) {
    await switchTo(preferred, online);
  }
}
async function switchTo(target, online) {
  const gen = ++generation;
  const changed = device !== target;
  const keep = !changed && $('agent').value ? selection() : null;
  available = false;
  if (changed) {
    device = target;
    rows = [];
    catalog = {};
    clearDraft();
    resetView();
  }
  syncForm();
  $('launch').disabled = true;
  $('connection').textContent = online ? '在线' : '离线';
  $('dot').classList.toggle('on', online);
  $('project').textContent = '';
  if (online) {
    const caps = await link.peer(target, 'catalog', { refresh: false });
    if (gen !== generation) return;
    available = true;
    catalog = caps;
    $('project').textContent = catalog.project;
  }
  const agents = Object.keys(catalog.agents || {});
  options(
    $('agent'),
    agents.length ? agents.map((a) => [a, a]) : [['', '无可用代理']],
    keep?.agent,
  );
  models(keep?.agent === $('agent').value ? keep : null);
  const commands = catalog.commands || [];
  options(
    $('command'),
    commands.length ? commands.map((c) => [c, c]) : [['', '无可用命令']],
    $('command').value,
  );
  $('launch').disabled = !available || !commands.length;
  if (!chosen) resetView();
  else syncForm();
  if (tab === 'files') await showFiles();
  if (available) await Promise.all([update(), read()]);
}
const customValue = '@@custom@@';
const effortNames = {
  none: '无',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '极高',
  ultra: '超高',
  on: '开启',
  off: '关闭',
};
function effortText(value) {
  return Object.hasOwn(effortNames, value) ? effortNames[value] + ' · ' + value : value;
}
function selection() {
  const custom = $('model').value === customValue;
  return {
    agent: $('agent').value,
    model: custom ? $('customModel').value.trim() : $('model').value,
    effort: $('effort').value,
    custom,
  };
}
function canSteer(job) {
  return (
    job?.kind === 'agent' && job.state === 'running' && job.can_steer === true && !!job.turn_id
  );
}
const priorities = [
  ['next', '尽快', '当前工具运行结束后尽快处理'],
  ['now', '立即', '优先处理，可能中断当前工作'],
  ['later', '下一轮', '本轮结束后再处理'],
];
function priorityHint() {
  const value = $('priority').value;
  const hint = $('priorityHint');
  hint.textContent = priorities.find(([key]) => key === value)?.[2] || '';
  hint.classList.toggle('danger', value === 'now');
}
$('priority').onchange = priorityHint;
function syncPriority(job, ready) {
  const values = job?.agent === 'claude' ? job.steer_priorities : null;
  const items = priorities.filter(([key]) => Array.isArray(values) && values.includes(key));
  const select = $('priority');
  const key = items.length ? JSON.stringify([job.id, job.turn_id, values]) : '';
  $('priorityRow').hidden = !key;
  select.disabled = !key || !ready;
  if (select.dataset.key === key) return;
  select.dataset.key = key;
  options(select, items.map(([value, name]) => [value, name + ' · ' + value]), 'next');
  priorityHint();
}
function claudeReceipt(delivery, priority) {
  const name = priorities.find(([key]) => key === priority)?.[1];
  const state =
    delivery === 'confirmed'
      ? 'Claude Code 已接收'
      : delivery === 'rejected'
        ? 'Claude Code 未接受追加指令，请查看输出'
        : '已发送，等待 Claude Code 确认';
  return name ? state + ' · ' + name : state;
}
function steerHint(job) {
  if (!available) return '设备离线，重新连接后可继续查看';
  if (!job) return '正在读取任务…';
  if (job.state === 'stopping') return '任务正在停止';
  if (!live(job.state) && job.state !== 'done') return '任务已结束，点击「新任务」重新开始';
  if (job.agent === 'claude' && job.last_steer_delivery) {
    const receipt = claudeReceipt(job.last_steer_delivery, job.last_steer_priority);
    return job.last_steer ? receipt + ' · ' + job.last_steer : receipt;
  }
  if (job.last_steer_delivery === 'sent') return '已发送到 agy，等待 ACP 确认';
  if (job.last_steer_delivery === 'rejected') return 'agy 未接受最近的追加指令，请查看输出';
  const count = job.steer_count
    ? '已追加 ' + job.steer_count + ' 次' + (job.last_steer ? ' · ' + job.last_steer : '')
    : '';
  if (job.state === 'done') return count;
  if (canSteer(job)) return count || '可向当前任务追加文字和附件';
  if (job.state === 'queued' || job.supports_steer) return '正在等待客户端接受追加指令';
  return '当前客户端仅支持完成后续聊';
}
function syncForm() {
  const job = current?.id === chosen ? current : null;
  const selected = !!chosen && tab === 'agent';
  const steer = selected && canSteer(job);
  const done = selected && job?.state === 'done';
  const { agent, model, custom } = selection();
  const locked = waiting || (selected && !done);
  const ready = !!link?.ready && available && !waiting;
  syncPriority(steer ? job : null, ready);
  const modelOK = agent && (!(custom || agent === 'ollama') || model);
  $('agent').disabled = locked;
  $('model').disabled = locked || !agent;
  $('effort').disabled = locked || $('effort').options.length < 2;
  $('customModel').disabled = locked || !custom;
  $('settings').hidden = selected && !done;
  $('prompt').readOnly = waiting;
  $('attachments').disabled = waiting;
  $('delegate').disabled =
    !ready || !(steer || (modelOK && (!selected || (done && job.agent === agent))));
  $('delegate').textContent = !selected ? '派发任务' : done ? '继续对话' : '追加指令';
  $('prompt').placeholder = !selected
    ? '描述任务，或粘贴一张截图…'
    : done
      ? '继续上一轮对话…'
      : '补充要求，或粘贴一张截图…';
  $('stop').disabled = !available || job?.state === 'stopping';
  const note = $('steerNote');
  const hint = selected ? steerHint(job) : '';
  note.classList.toggle('ready', !!steer && available);
  note.hidden = !hint;
  if (note.textContent !== hint) note.title = note.textContent = hint;
}
function efforts(preferred) {
  const { agent, model, custom } = selection();
  const entry = catalog.agents?.[agent];
  const input = $('customModel');
  input.hidden = !custom;
  input.disabled = !custom;
  input.required = custom;
  const perModel = model && entry?.model_efforts?.[model];
  const requiresModel = !model && (agent === 'opencode' || agent === 'ollama');
  const values = requiresModel ? [] : Array.isArray(perModel) ? perModel : entry?.efforts || [];
  const recommended = model && entry?.model_defaults?.[model];
  const configured =
    preferred ?? (model === (entry?.default_model ?? '') ? entry?.default_effort : '') ?? '';
  options(
    $('effort'),
    [
      ['', requiresModel ? '请先选模型' : values.length ? '客户端默认' : '不可调'],
      ...values.map((x) => [x, effortText(x)]),
    ],
    configured,
  );
  $('effort').disabled = !values.length;
  const source = {
    bundled: '内置目录 · 以账号权限为准',
    installed: '本机已安装',
    aliases: '模型别名',
    environment: '本机设置',
    catalog: '客户端目录',
    acp: 'Antigravity · ACP',
    default: '使用客户端配置',
  }[entry?.source];
  const notes = [
    source,
    entry?.supports_steer ? '可追加指令' : entry?.streaming && '实时输出',
    recommended && values.includes(recommended) && '目录建议 ' + recommended,
    configured && !values.includes(configured) && '当前模型不支持此前的强度',
  ].filter(Boolean);
  $('source').textContent = notes.join(' · ');
  syncForm();
}
function models(saved = null) {
  const agent = $('agent').value;
  const entry = catalog.agents?.[agent];
  const names = entry?.models || [];
  const model = saved?.model ?? entry?.default_model ?? '';
  const custom = saved?.custom || (model && !names.includes(model));
  const entries = names.map((x) => [x, x]);
  if (agent !== 'ollama') entries.unshift(['', '客户端默认']);
  if (entry) entries.push([customValue, '手动输入 ID']);
  options($('model'), entries, custom ? customValue : model);
  $('customModel').value = custom ? model : '';
  $('model').disabled = !entry;
  efforts(saved?.effort);
}
function restoreAgent(job) {
  if (job.kind !== 'agent') return;
  $('agent').value = job.agent;
  models({ model: job.model ?? '', effort: job.effort ?? '' });
}
function settingsText(job) {
  const model = job.model || '客户端默认';
  const effort = job.effort || (job.effort === undefined ? '未记录' : '客户端默认');
  return '模型 ' + model + ' · 思考强度 ' + effort;
}
$('agent').onchange = () => {
  if (chosen) resetView();
  models();
};
$('model').onchange = () => {
  efforts();
  if (!$('customModel').hidden) $('customModel').focus();
};
$('customModel').oninput = () => efforts();
$('target').onchange = act(async () => {
  const id = $('target').value;
  const list = await link.request('devices');
  if ($('target').value !== id) return;
  await switchTo(id, list.find((v) => v.name === id)?.online);
});
$('refresh').onclick = act(async () => {
  if (available) await link.peer(device, 'catalog', { refresh: true });
  await refresh(true);
});
function chooseTab(value, openingJob = false) {
  const keep =
    value === 'files' || tab === value || (tab === 'files' && (current?.kind ?? 'agent') === value);
  tab = value;
  drawer(false);
  document
    .querySelectorAll('[data-tab]')
    .forEach((b) => b.classList.toggle('active', b.dataset.tab === value));
  $('jobsView').hidden = value === 'files';
  $('filesView').hidden = value !== 'files';
  $('agentForm').hidden = value !== 'agent';
  $('terminalForm').hidden = value !== 'terminal';
  $('jobsView').classList.toggle('console', value === 'terminal');
  if (value === 'files') {
    showFiles().catch(fail);
  } else if (openingJob || !keep) {
    clearDraft();
    resetView();
  } else if (chosen) {
    syncForm();
    read().catch(fail);
  } else resetView();
}
document
  .querySelectorAll('[data-tab]')
  .forEach((b) => (b.onclick = () => chooseTab(b.dataset.tab)));
function resetView() {
  view++;
  chosen = null;
  more = false;
  current = null;
  offset = 0;
  $('jobMeta').textContent = '';
  $('output').textContent = '';
  $('stream').hidden = true;
  $('tail').hidden = true;
  $('blank').hidden = false;
  $('stop').hidden = true;
  $('fresh').hidden = true;
  const isAgent = tab === 'agent';
  $('jobTitle').textContent = isAgent ? '新任务' : '新终端';
  $('blankTitle').textContent = !available
    ? '目标电脑离线'
    : isAgent
      ? '交给 ' + device + ' 处理'
      : '在 ' + device + ' 上运行命令';
  $('hint').textContent = !available
    ? '启动电脑客户端后会自动连接。'
    : isAgent
      ? '选择模型和思考强度，添加参考文件或直接输入任务。'
      : '后台进程可独立运行。从任务历史中选择终端，随时查看输出。';
  syncForm();
  drawHistory();
}
function clearDraft() {
  $('prompt').value = '';
  attachments = [];
  drawAttachments();
}
$('fresh').onclick = () => {
  resetView();
  clearDraft();
};
$('lookup').onsubmit = async (e) => {
  e.preventDefault();
  const id = $('jobID').value.trim();
  if (!/^[a-f0-9]{32}$/.test(id)) return toast('需要 32 位完整任务 ID');
  try {
    const dest = device;
    const result = await link.peer(dest, 'job.read', { id, offset: 0 });
    await selectJob(result.status, dest, result);
    $('jobID').value = '';
  } catch {
    toast('当前设备未找到这个任务');
  }
};
function drawHistory() {
  const container = $('history');
  container.replaceChildren();
  if (!rows.length) container.append(el('p', '还没有任务'));
  for (const job of rows) {
    const b = button('', () => selectJob(job, device));
    b.classList.toggle('selected', chosen === job.id);
    const sm = el('small');
    sm.append(
      el('i', '', 'light ' + job.state),
      document.createTextNode(
        (job.agent || '终端') + ' · ' + labels[job.state] + ' · ' + job.id.slice(0, 7),
      ),
    );
    b.append(el('b', job.title), sm);
    if (job.kind === 'agent') {
      const summary = el(
        'span',
        (job.model || '默认模型') +
          ' · ' +
          (job.effort || (job.effort === undefined ? '强度未记录' : '默认强度')),
        'settings',
      );
      summary.title = settingsText(job);
      b.append(summary);
    }
    container.append(b);
  }
}
function atEnd() {
  const out = $('output');
  return out.scrollHeight - out.scrollTop - out.clientHeight < 40;
}
function followTail() {
  $('output').scrollTop = $('output').scrollHeight;
  $('tail').hidden = true;
}
$('output').onscroll = () => ($('tail').hidden = atEnd());
$('tail').onclick = followTail;
function showStatus(job) {
  const id = job.id;
  $('jobTitle').textContent = job.title;
  $('fresh').hidden = false;
  $('stop').hidden = !live(job.state);
  const copy = button('复制 ID', async () => {
    await navigator.clipboard.writeText(id);
    toast('已复制完整 ID');
  });
  copy.title = id;
  const state = job.streaming && job.state === 'running' ? '实时输出' : labels[job.state];
  $('jobMeta').replaceChildren(
    document.createTextNode(
      [state, job.agent || '终端', id.slice(0, 10), job.pid ? 'PID ' + job.pid : '']
        .filter(Boolean)
        .join(' · '),
    ),
    copy,
  );
  if (job.kind === 'agent') $('jobMeta').append(el('span', settingsText(job), 'settings'));
  syncForm();
}
function render(result) {
  const job = result.status;
  const output = $('output');
  const follow = !offset || atEnd();
  const prev = current;
  current = job;
  if (
    !prev ||
    prev.state !== job.state ||
    prev.pid !== job.pid ||
    prev.streaming !== job.streaming ||
    prev.can_steer !== job.can_steer ||
    prev.steer_count !== job.steer_count ||
    prev.last_steer_delivery !== job.last_steer_delivery ||
    prev.last_steer_priority !== job.last_steer_priority ||
    JSON.stringify(prev.steer_priorities) !== JSON.stringify(job.steer_priorities) ||
    prev.turn_id !== job.turn_id
  )
    showStatus(job);
  $('blank').hidden = true;
  $('stream').hidden = false;
  if (!offset) output.textContent = '';
  if (result.output) output.append(result.output);
  if (!output.firstChild)
    output.textContent = live(job.state)
      ? '等待输出…'
      : result.result || job.error || '进程已结束，没有输出。';
  offset = result.offset;
  more = result.more;
  if (follow) followTail();
  else $('tail').hidden = atEnd();
}
async function read() {
  const gen = generation,
    key = view,
    id = chosen;
  if (!id || !available || !link?.ready || tab === 'files') return;
  if (reading?.key === key && reading.gen === gen) return;
  // A late response from an old device or task must never advance the current byte offset.
  const request = { gen, key };
  reading = request;
  try {
    do {
      const result = await link.peer(device, 'job.read', { id, offset });
      if (gen !== generation || view !== key || chosen !== id) return;
      render(result);
    } while (more && tab !== 'files' && !document.hidden);
  } finally {
    if (reading === request) reading = null;
  }
}
async function update() {
  if (!available || !link?.ready) return;
  const gen = generation;
  const fresh = await link.peer(device, 'job.list');
  if (gen !== generation) return;
  if (JSON.stringify(fresh) !== JSON.stringify(rows)) {
    rows = fresh;
    drawHistory();
  }
}
let polling = false,
  lastRefresh = 0,
  lastHistory = 0;
async function poll() {
  if (!link?.ready || document.hidden || polling) return;
  polling = true;
  try {
    const now = Date.now();
    if (now - lastRefresh > (available ? 6000 : 2100)) {
      lastRefresh = now;
      await refresh();
    }
    if (chosen && (!current || live(current.state) || more)) await read();
    if (now - lastHistory > 2400) {
      lastHistory = now;
      await update();
    }
  } catch {
    lastRefresh = 0;
  } finally {
    polling = false;
  }
}
setInterval(poll, 360);
document.addEventListener('visibilitychange', poll);
async function selectJob(job, where, result = null) {
  if (where !== device) return;
  chooseTab(job.kind, true);
  chosen = job.id;
  restoreAgent(job);
  drawHistory();
  syncForm();
  if (result) render(result);
  if (!result || more) await read();
}
$('stop').onclick = act(async () => {
  const id = chosen;
  await link.peer(device, 'job.stop', { id });
  toast('已请求停止');
  if (id === chosen) await Promise.all([read(), update()]);
});
$('terminalForm').onsubmit = (e) => {
  e.preventDefault();
  const dest = device;
  $('launch').disabled = true;
  link
    .peer(dest, 'terminal.start', { command: $('command').value })
    .then((job) => selectJob(job, dest))
    .catch(fail)
    .finally(() => ($('launch').disabled = !available || !$('command').value));
};
function drawAttachments() {
  $('chips').replaceChildren(
    ...attachments.map((entry, i) =>
      button(entry.name + ' ×', () => {
        if (waiting) return;
        attachments.splice(i, 1);
        drawAttachments();
      }),
    ),
  );
}
function checkSize(f) {
  if (!f.size || f.size > 64 * 1024 ** 2) throw Error('文件须在 1 B 到 64 MiB 之间');
}
function add(files) {
  if (waiting) return;
  for (const f of files) {
    if (attachments.length >= 8) {
      toast('每次最多 8 个附件');
      break;
    }
    checkSize(f);
    attachments.push(f);
  }
  drawAttachments();
}
$('attachments').onchange = act((e) => {
  add(e.target.files);
  e.target.value = '';
});
$('prompt').onpaste = (e) => {
  if (e.clipboardData.files.length) {
    e.preventDefault();
    try {
      add(e.clipboardData.files);
    } catch (err) {
      fail(err);
    }
  }
};
$('agentForm').onsubmit = async (e) => {
  e.preventDefault();
  if (waiting || !available || $('delegate').disabled) return;
  const dest = device,
    key = view,
    job = current,
    prompt = $('prompt').value;
  if (!prompt.trim()) return toast('请输入任务内容');
  const { agent, model, effort } = selection();
  const steer = chosen && job?.id === chosen && canSteer(job);
  const priority = steer && job.agent === 'claude' && $('priority').value;
  if (chosen && !steer && !(job?.id === chosen && job.state === 'done' && job.agent === agent))
    return;
  const pending = attachments.slice();
  waiting = true;
  syncForm();
  try {
    const ids = [];
    for (const f of pending) {
      const r = f.id
        ? f
        : await link.send(
            dest,
            f.name,
            new Uint8Array(await f.arrayBuffer()),
            (p) => ($('attachState').textContent = Math.round(p * 100) + '%'),
          );
      ids.push(r.id);
    }
    if (dest !== device || key !== view) return toast('任务已切换，本次输入未发送');
    // The turn may finish during upload. Keep the original intent and let the client reject it.
    if (steer) {
      const ack = await link.peer(dest, 'agent.steer', {
        id: job.id,
        message: prompt,
        files: ids,
        expected_turn_id: job.turn_id,
        ...(priority ? { priority } : {}),
      });
      if (!ack.accepted || ack.id !== job.id || ack.turn_id !== job.turn_id)
        throw Error('未确认追加结果，请先查看任务状态');
      if (dest === device && key === view) {
        clearDraft();
        if (job.agent === 'claude') {
          $('priority').selectedIndex = 0;
          priorityHint();
          toast(claudeReceipt(ack.delivery, priority));
        } else {
          toast(ack.delivery === 'sent' ? '已发送到 agy，等待 ACP 确认' : '指令已追加到当前任务');
        }
        read().catch(fail);
      }
    } else {
      const started = await link.peer(dest, 'agent.start', {
        agent,
        model,
        effort,
        prompt,
        files: ids,
        parent: job?.id || null,
      });
      if (dest === device && key === view) await selectJob(started, dest);
      update().catch(fail);
    }
  } catch (e) {
    fail(e);
  } finally {
    waiting = false;
    syncForm();
    $('attachState').textContent = '';
  }
};
function save(name, data) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function fileRow(file, actions) {
  const box = el('div', undefined, 'fileRow'),
    title = el('div');
  title.append(
    el('b', file.name),
    el('small', bytes(file.size) + (file.owner ? ' · ' + file.owner : '')),
  );
  if (file.path) title.title = file.path;
  box.append(title, ...actions);
  return box;
}
function fill(id, rows) {
  $(id).replaceChildren(...(rows.length ? rows : [el('p', '暂无文件')]));
}
async function showFiles() {
  const dest = device;
  const shared = await link.listShared();
  if (dest !== device) return;
  fill(
    'shared',
    shared.map((f) => {
      const actions = [button('下载', async () => save(f.name, await link.read(f)))];
      if (available)
        actions.push(
          button('发到电脑', async () => {
            await link.send(dest, f.name, await link.read(f));
            toast('已校验并保存到 ' + dest);
            await showFiles();
          }),
        );
      if (f.owner === link.cfg.name)
        actions.push(
          button('移除', async () => {
            if (confirm('从共享库移除 ' + f.name + '？')) {
              await link.library('delete', { id: f.id });
              await showFiles();
            }
          }),
        );
      return fileRow(f, actions);
    }),
  );
  const all = available ? await link.peer(dest, 'file.list') : { temp: [], outbox: [] };
  if (dest !== device) return;
  $('outpath').textContent = all.export_dir || '电脑离线';
  fill(
    'temp',
    all.temp.map((f) =>
      fileRow(f, [
        button('复制路径', async () => {
          await navigator.clipboard.writeText(f.path);
          toast('已复制');
        }),
        button('作为附件', () => {
          chooseTab('agent');
          add([f]);
        }),
      ]),
    ),
  );
  fill(
    'outbox',
    all.outbox.map((f) =>
      fileRow(f, [
        button('下载', async () => save(f.name, await link.read(f, dest))),
        button('共享', async () => {
          await link.publish(f.name, await link.read(f, dest));
          toast('已加入共享库');
          await showFiles();
        }),
      ]),
    ),
  );
}
$('refreshFiles').onclick = act(showFiles);
for (const id of ['share', 'sendFile']) {
  $(id).onchange = act(async (e) => {
    const files = Array.from(e.target.files),
      where = device;
    e.target.value = '';
    const status = $('transferState');
    try {
      for (const f of files) {
        checkSize(f);
        const raw = new Uint8Array(await f.arrayBuffer());
        const report = (p) => (status.textContent = f.name + ' · ' + Math.round(p * 100) + '%');
        if (id === 'share') await link.publish(f.name, raw, report);
        else await link.send(where, f.name, raw, report);
      }
      status.textContent = id === 'share' ? '已加入加密共享库' : '文件已校验并保存到 ' + where;
    } catch (e) {
      status.textContent = '传输未完成';
      throw e;
    }
    await showFiles();
  });
}
chooseTab('agent');

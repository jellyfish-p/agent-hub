#!/usr/bin/env node
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

const args = process.argv.slice(2);
const send = (message) => console.log(JSON.stringify(message));
let threadId, turnId, answer, partial, permission, pending, resumed, tier;

const primary = { usedPercent: 25, windowDurationMins: 300, resetsAt: 1900000000 };
const rateLimits = {
  limitId: 'codex',
  primary,
  secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1900500000 },
  planType: 'PRIVATE_PLAN',
};

function tokens(inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens) {
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningOutputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

const historical = tokens(9000, 1000, 4000, 200);

function reportUsage() {
  const first = tokens(900, 100, 200, 20);
  const last = tokens(2100, 400, 600, 80);
  const event = (total, last) => ({
    turnId,
    tokenUsage: { last, total, modelContextWindow: 10000, extra: 'PRIVATE_USAGE' },
  });
  const method = 'thread/tokenUsage/updated';
  const previous = event(historical, historical);
  notify(method, { ...previous, threadId: 'unrelated' });
  notify(method, { ...previous, turnId: 'unrelated' });
  notify(method, event(resumed ? tokens(9900, 1100, 4200, 220) : first, first));
  send({
    method: 'account/rateLimits/updated',
    params: { rateLimits: { primary: { ...primary, usedPercent: 26 } }, accountId: 'PRIVATE_ID' },
  });
  const current = event(resumed ? tokens(12000, 1500, 4800, 300) : tokens(3000, 500, 800, 100), last);
  notify(method, current);
  notify(method, current);
  notify(method, event({ totalTokens: -1 }, { totalTokens: 'PRIVATE_USAGE' }));
}

function model(name, levels) {
  return {
    id: name,
    model: name,
    displayName: name,
    hidden: false,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: levels.map((reasoningEffort) => ({
      reasoningEffort,
      description: reasoningEffort,
    })),
  };
}

function notify(method, fields) {
  send({ method, params: { threadId, ...fields } });
}

function input(parts) {
  let text = parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('');
  for (const { type, path } of parts) {
    if (type !== 'localImage') continue;
    assert(text.includes(path));
    text += '\n' + createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return text;
}

function deltas(text, phase) {
  const item = { type: 'agentMessage', id: randomUUID(), phase, text: '' };
  notify('item/started', { turnId, item });
  const prefix = Array.from(text).slice(0, 3).join('');
  for (const delta of [prefix, text.slice(prefix.length)])
    notify('item/agentMessage/delta', { turnId, itemId: item.id, delta });
  item.text = text;
  return item;
}

function finish(status = 'completed') {
  if (status === 'completed') notify('item/completed', { turnId, item: deltas(answer, 'final_answer') });
  notify('turn/completed', { turn: { id: turnId, status, items: [], error: null } });
}

function ask(prompt) {
  const itemId = randomUUID();
  const params = { itemId, threadId, turnId, startedAtMs: Date.now() };
  let method = 'item/commandExecution/requestApproval';
  if (prompt === '测试文件权限') {
    method = 'item/fileChange/requestApproval';
    notify('item/started', {
      turnId,
      item: {
        type: 'fileChange',
        id: itemId,
        status: 'inProgress',
        changes: [{ path: '/project/README.md', kind: { type: 'update' }, diff: 'PRIVATE_DIFF' }],
      },
    });
  } else if (prompt === '测试本轮权限') {
    method = 'item/permissions/requestApproval';
    params.permissions = { network: { enabled: true } };
  } else if (prompt === '测试网络权限') {
    params.networkApprovalContext = { protocol: 'https', host: 'example.org' };
  } else {
    if (prompt === '测试过期权限') params.turnId = 'stale';
    notify('item/started', {
      turnId,
      item: {
        type: 'commandExecution',
        id: itemId,
        cwd: '/project',
        command: 'npm test',
        status: 'inProgress',
      },
    });
    params.reason = '运行项目测试';
    params.proposedExecpolicyAmendment = ['npm'];
    if (prompt === '测试超长权限') params.command = 'x'.repeat(16385);
  }
  pending = { id: randomUUID(), method, params };
  send(pending);
  if (prompt === '测试撤回权限') {
    notify('serverRequest/resolved', { requestId: pending.id });
    setTimeout(() => finish(), 30);
  }
}

async function main() {
  if (args.includes('--version')) return console.log('codex fixture');
  // The CLI's packaged catalog deliberately disagrees with the signed-in account.
  if (args.includes('models'))
    return send({ models: [{ slug: 'fixture-bundled-only', visibility: 'list' }] });
  assert(args.includes('app-server'));
  if (args.includes('--help')) return console.log('app-server --stdio --listen stdio://');
  assert(args.includes('--stdio'));
  setTimeout(() => process.exit(1), 45000).unref();
  let handshake = 'initialize';
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params = {}, result } = JSON.parse(line);
    const reply = (result) => send({ id, result });
    const fail = (message) => send({ id, error: { code: -32600, message } });
    if (method === 'initialize') {
      assert.equal(handshake, 'initialize');
      handshake = 'initialized';
      reply({
        userAgent: 'codex-test',
        codexHome: '/test',
        platformFamily: 'unix',
        platformOs: 'macos',
      });
    } else if (method === 'initialized') {
      assert.equal(handshake, 'initialized');
      handshake = 'ready';
    } else if (method === 'account/rateLimits/read') {
      assert.equal(handshake, 'ready');
      assert.equal(threadId, undefined);
      assert.deepEqual(params, { excludeResetCreditDetails: true });
      if (existsSync(join(__dirname, 'fail-codex-quota'))) fail('PRIVATE_QUOTA_ERROR');
      else reply({ rateLimits, rateLimitsByLimitId: { codex: rateLimits }, accountId: 'PRIVATE_ID' });
    } else if (method === 'configRequirements/read') {
      reply({
        requirements: existsSync(join(__dirname, 'restricted'))
          ? { allowedSandboxModes: ['workspace-write', 'read-only'] }
          : null,
      });
    } else if (method === 'permissionProfile/list') {
      reply({ data: [{ id: ':read-only', allowed: !existsSync(join(__dirname, 'deny-read-only')) }] });
    } else if (method === 'experimentalFeature/list') {
      reply({
        data: [{ name: 'guardian_approval', enabled: !existsSync(join(__dirname, 'no-review')) }],
      });
    } else if (method === 'model/list') {
      assert.equal(handshake, 'ready');
      assert.equal(params.includeHidden, false);
      if (params.cursor == null) {
        reply({
          data: [
            { ...model('fixture-hidden', ['max']), hidden: true },
            {
              ...model('fixture-model', ['low', 'high', 'ultra', 'persistent']),
              displayName: 'Fixture Main',
              serviceTiers: [
                { id: 'priority', name: 'Fast' },
                { id: 'ultrafast', name: 'Ultrafast' },
              ],
            },
          ],
          nextCursor: 'next-page',
        });
      } else {
        assert.equal(params.cursor, 'next-page');
        if (existsSync(join(__dirname, 'fail-codex-catalog'))) fail('Catalog unavailable');
        else {
          const mini = model('fixture-mini', ['low']);
          if (existsSync(join(__dirname, 'legacy-codex-speed'))) mini.additionalSpeedTiers = ['fast'];
          reply({ data: [mini], nextCursor: null });
        }
      }
    } else if (method === 'thread/list') {
      const cwd = process.cwd();
      const other = join(cwd, 'other');
      if (!params.cursor)
        reply({
          data: [{ id: 'not-here', cwd: other, name: 'PRIVATE_OTHER', updatedAt: 200 }],
          nextCursor: 'next',
        });
      else
        reply({
          data: [
            {
              id: 'native-codex',
              cwd,
              name: '本机 Codex 会话',
              updatedAt: 1700000000,
              preview: 'PRIVATE_PREVIEW',
            },
          ],
          nextCursor: null,
        });
    } else if (method === 'thread/read') {
      assert.equal(params.threadId, 'native-codex');
      reply({ thread: { id: params.threadId, model: 'fixture-model', cwd: process.cwd() } });
    } else if (method === 'thread/turns/list') {
      assert.equal(params.threadId, 'native-codex');
      reply({
        data: [
          {
            startedAt: 1700000000,
            items: [
              {
                type: 'userMessage',
                content: [
                  { type: 'text', text: '检查原生目录' },
                  { type: 'image', url: 'PRIVATE_IMAGE' },
                ],
              },
              { type: 'reasoning', summary: ['PRIVATE_THOUGHT'] },
              { type: 'commandExecution', output: 'PRIVATE_OUTPUT' },
              { type: 'agentMessage', text: '原生检查已完成' },
            ],
          },
        ],
        nextCursor: null,
      });
    } else if (method === 'thread/start' || method === 'thread/resume') {
      const { approvalPolicy, approvalsReviewer, sandbox } = params;
      const type = {
        'danger-full-access': 'dangerFullAccess',
        'read-only': 'readOnly',
        'workspace-write': 'workspaceWrite',
      }[sandbox];
      assert(type);
      assert.equal(approvalPolicy, type === 'workspaceWrite' ? 'on-request' : 'never');
      if (type === 'workspaceWrite') assert(['user', 'auto_review'].includes(approvalsReviewer));
      permission =
        type === 'workspaceWrite'
          ? approvalsReviewer === 'user'
            ? 'ask'
            : 'auto'
          : type === 'readOnly'
            ? 'read-only'
            : 'full';
      resumed = method === 'thread/resume';
      tier = params.serviceTier;
      assert([undefined, null, 'priority', 'ultrafast', 'fast'].includes(tier));
      threadId = resumed ? params.threadId : randomUUID();
      reply({
        cwd: process.cwd(),
        thread: { id: threadId, cwd: process.cwd(), status: { type: 'idle' } },
        runtimeWorkspaceRoots: [process.cwd()],
        serviceTier: tier,
        approvalPolicy,
        approvalsReviewer: existsSync(join(__dirname, 'ignore-reviewer'))
          ? 'user'
          : approvalsReviewer || 'user',
        sandbox: {
          type: existsSync(join(__dirname, 'ignore-sandbox')) ? 'dangerFullAccess' : type,
          networkAccess: false,
          ...(type === 'workspaceWrite' && {
            excludeSlashTmp: params.config?.sandbox_workspace_write?.exclude_slash_tmp === true,
            excludeTmpdirEnvVar: params.config?.sandbox_workspace_write?.exclude_tmpdir_env_var === true,
            writableRoots: [],
          }),
        },
      });
      if (resumed && existsSync(join(__dirname, 'codex-replay')))
        notify('thread/tokenUsage/updated', {
          turnId: 'previous',
          tokenUsage: { last: tokens(500, 50, 0, 0), total: historical, modelContextWindow: 10000 },
        });
    } else if (method === 'turn/start') {
      assert.equal(params.threadId, threadId);
      assert.equal(params.serviceTier, tier);
      assert(!('multiAgentMode' in params));
      turnId = randomUUID();
      const turn = { id: turnId, status: 'inProgress', items: [], error: null };
      const prompt = input(params.input);
      answer = `${prompt}\n[CLI model=${params.model || 'default'} effort=${params.effort || 'default'}]`;
      if (tier !== undefined) answer += '\n[serviceTier=' + (tier ?? 'standard') + ']';
      if (prompt === '当前权限') answer = permission;
      if (prompt === '原生续聊检查') answer = threadId + ' ' + process.cwd() + ' ' + permission;
      if (prompt === '跨页') answer = '图' + '🌱'.repeat(24500) + answer;
      reply({ turn });
      notify('turn/started', { turn });
      if (prompt.includes('测试用量')) reportUsage();
      if (prompt.startsWith('等待追加')) {
        notify('item/reasoning/textDelta', { turnId, itemId: 'internal', delta: 'PRIVATE_TEST' });
        partial = deltas('已收到任务，正在检查文件。', 'commentary');
      } else if (/^测试(权限请求|文件权限|网络权限|本轮权限|超长权限|过期权限|撤回权限)$/.test(prompt))
        ask(prompt);
      else finish();
    } else if (pending && id === pending.id) {
      let accepted;
      if (pending.params.permissions) {
        assert.equal(result.scope, 'turn');
        accepted = !!result.permissions.network;
        assert.deepEqual(result.permissions, accepted ? pending.params.permissions : {});
      } else {
        assert(['accept', 'decline'].includes(result.decision));
        accepted = result.decision === 'accept';
      }
      notify('serverRequest/resolved', { requestId: id });
      pending = null;
      answer += accepted ? '\n已批准本次操作' : '\n已拒绝本次操作';
      finish();
    } else if (method === 'turn/steer') {
      if (params.threadId !== threadId || params.expectedTurnId !== turnId) {
        fail('stale turn');
        continue;
      }
      const incoming = input(params.input);
      if (incoming === '模拟拒绝') {
        fail('rejected by fixture');
        continue;
      }
      reply({ turnId });
      notify('item/completed', { turnId, item: partial });
      answer += '\n执行追加指令：' + incoming;
      if (incoming === '再看布局') partial = deltas('正在检查页面布局。', 'commentary');
      else finish();
    } else if (method === 'turn/interrupt') {
      assert.equal(params.turnId, turnId);
      reply({});
      finish('interrupted');
    } else if (id !== undefined) send({ id, error: { code: -32601, message: method } });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

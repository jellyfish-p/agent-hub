import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server;
let FleetContext;
let closeMatchingFileApproval;
let TooltipProvider;
let Overview;
let FleetRail;
let FileApprovalReviewCard;
let fileApprovalsMod;

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test.before(async () => {
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  ({ FleetContext, closeMatchingFileApproval } = await server.ssrLoadModule('/fleet.ts'));
  ({ TooltipProvider } = await server.ssrLoadModule('/components/ui/tooltip.tsx'));
  ({ Overview } = await server.ssrLoadModule('/Overview.tsx'));
  ({ FleetRail } = await server.ssrLoadModule('/FleetRail.tsx'));
  ({ FileApprovalReviewCard } = await server.ssrLoadModule('/FileApprovalDialog.tsx'));
  fileApprovalsMod = await server.ssrLoadModule('/fileApprovals.ts');
});

test.after(async () => {
  await server?.close();
});

function makeFleetValue(overrides = {}) {
  const statuses = overrides.statuses ?? {};
  const catalogs = overrides.catalogs ?? {
    tz: { project: '/srv/tz', commands: [], agents: {} },
    'mac-a': { project: '/Users/dev/project', commands: [], agents: {} },
  };
  return {
    overview: overrides.overview ?? true,
    showOverview: () => {},
    devices: overrides.devices ?? [
      { name: 'tz', alias: '调度机', online: true, os: 'linux' },
      { name: 'mac-a', alias: '工作站', online: true, os: 'darwin' },
    ],
    connected: overrides.connected ?? true,
    target: overrides.target ?? 'tz',
    remote: {
      cfg: { name: overrides.accountName ?? 'web-phone' },
      peer: async () => ({}),
      mutate: async () => ({}),
    },
    choose: () => {},
    panel: null,
    openPanel: () => {},
    catalog: (name) => catalogs[name],
    status: (name) => statuses[name],
    fileApprovals: [],
    activeFileApproval: null,
    openFileApproval: () => {},
    closeFileApproval: () => {},
    refreshStatus: async () => {},
    dispatch: async () => {},
    forward: async () => {},
    presets: () => [],
    savePreset: () => {},
    removePreset: () => {},
    updateCatalog: () => {},
    usage: () => undefined,
    quotas: () => undefined,
    refreshUsage: async () => {},
  };
}

function renderWithFleet(element, fleetOverrides = {}) {
  return renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(FleetContext.Provider, { value: makeFleetValue(fleetOverrides) }, element),
    ),
  );
}

test('collectPendingFileApprovals filters offline/expired items and keeps toast IDs disjoint from jobs', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const validWrite = {
    id: 'a'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.write',
    action_digest: 'c'.repeat(64),
    expires_at: nowSec + 300,
  };
  const soonerEdit = {
    id: 'd'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.edit',
    action_digest: 'e'.repeat(64),
    expires_at: nowSec + 120,
  };
  const expired = {
    id: 'f'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.write',
    action_digest: '0'.repeat(64),
    expires_at: nowSec - 10,
  };
  const devices = [
    { name: 'mac-a', alias: '工作站', online: true, os: 'darwin' },
    { name: 'mac-b', alias: '离线机', online: false, os: 'darwin' },
  ];
  const statuses = {
    'mac-a': {
      project: '/work',
      jobs: [],
      file_approvals: [validWrite, soonerEdit, expired, validWrite],
    },
    'mac-b': { project: '/off', jobs: [], file_approvals: [validWrite] },
  };

  const pending = fileApprovalsMod.collectPendingFileApprovals(
    devices,
    (name) => statuses[name],
    nowSec * 1000,
  );
  assert.equal(pending.length, 2);
  assert.equal(pending[0].approval.id, soonerEdit.id);
  assert.equal(pending[0].target, 'mac-a');
  assert.equal(pending[1].approval.id, validWrite.id);
  assert.equal(
    fileApprovalsMod.fileApprovalToastId('mac-a', validWrite.id),
    `mac-a/file/${validWrite.id}`,
  );
  assert.notEqual(
    fileApprovalsMod.fileApprovalToastId('mac-a', validWrite.id),
    `mac-a/${validWrite.id}`,
  );
});

test('loadVerifiedFileApproval & decideFileApproval paginate approval.get, verify binding & digest, and mutate actual target', async () => {
  const bindingId = 'b'.repeat(32);
  const approvalId = 'a'.repeat(32);
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  const payloadText = JSON.stringify({
    id: approvalId,
    binding_id: bindingId,
    action: 'remote.write',
    workspace: '/Users/dev/project',
    goal: '更新配置',
    parameters: {
      path: '/Users/dev/project/note.txt',
      content: 'hello world from paginated approval',
    },
  });
  const digest = sha256(payloadText);
  const splitAt = Math.floor(payloadText.length / 2);
  const approval = {
    id: approvalId,
    binding_id: bindingId,
    action: 'remote.write',
    action_digest: digest,
    expires_at: expiresAt,
  };

  const peerCalls = [];
  const mutateCalls = [];
  const remote = {
    peer: async (target, action, args) => {
      peerCalls.push({ target, action, args });
      if (action === 'catalog') {
        assert.equal(target, 'mac-a');
        assert.equal(args.binding_id, bindingId);
        return {
          project: '/Users/dev/project',
          commands: [],
          agents: {},
          binding: {
            binding_id: bindingId,
            orchestrator: 'tz',
            target: 'mac-a',
            workspace: '/Users/dev/project',
            system_user: 'dev',
            control_mode: 'workspace',
            reviewer: 'user',
            goal: '更新配置',
            expires_at: expiresAt,
          },
        };
      }
      if (action === 'approval.get') {
        assert.equal(target, 'mac-a');
        if (!args.cursor) {
          return {
            id: approvalId,
            action_digest: digest,
            text: payloadText.slice(0, splitAt),
            next_cursor: splitAt,
          };
        }
        assert.equal(args.cursor, splitAt);
        return {
          id: approvalId,
          action_digest: digest,
          text: payloadText.slice(splitAt),
        };
      }
      throw Error('unexpected peer call: ' + action);
    },
    mutate: async (target, action, args) => {
      mutateCalls.push({ target, action, args });
      return { ok: true };
    },
  };

  const { verification, loaded } = await fileApprovalsMod.loadVerifiedFileApproval(
    remote,
    'mac-a',
    approval,
  );
  assert.equal(verification.status, 'valid');
  assert.equal(loaded.complete, true);
  assert.equal(loaded.pages, 2);
  assert.equal(
    fileApprovalsMod.canAllowFileApproval(approval, verification, loaded, 'mac-a', true),
    true,
  );
  // Target mismatch must fail closed.
  assert.equal(fileApprovalsMod.canAllowFileApproval(approval, verification, loaded, 'tz', true), false);

  await fileApprovalsMod.decideFileApproval({
    remote,
    target: 'mac-a',
    approval,
    verification,
    loaded,
    targetOnline: true,
    allow: true,
  });
  assert.deepEqual(mutateCalls, [
    {
      target: 'mac-a',
      action: 'approval.decide',
      args: { id: approvalId, action_digest: digest, allow: true },
    },
  ]);
  assert.equal(
    peerCalls.filter((c) => c.action === 'approval.get').length,
    2,
    'must paginate approval.get',
  );

  // Fail closed when digest or binding verification fails: allow rejects, deny still works.
  const badDigestLoaded = { ...loaded, complete: false, mismatch: true, error: 'digest mismatch' };
  await assert.rejects(
    fileApprovalsMod.decideFileApproval({
      remote,
      target: 'mac-a',
      approval,
      verification,
      loaded: badDigestLoaded,
      targetOnline: true,
      allow: true,
    }),
    /已禁用批准/,
  );

  await fileApprovalsMod.decideFileApproval({
    remote,
    target: 'mac-a',
    approval,
    verification: { status: 'invalid', reason: 'expired' },
    loaded: undefined,
    targetOnline: true,
    allow: false,
  });
  assert.equal(mutateCalls.length, 2);
  assert.equal(mutateCalls[1].target, 'mac-a');
  assert.equal(mutateCalls[1].args.allow, false);
});

test('Overview surfaces pending file approvals from any web account without fake Jobs after parent exits', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const fileApproval = {
    id: '1'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.edit',
    action_digest: '2'.repeat(64),
    expires_at: nowSec + 500,
  };
  const html = renderWithFleet(
    React.createElement(Overview, {
      connected: true,
      refreshDevices: () => {},
      logout: () => {},
    }),
    {
      accountName: 'web-second-account',
      statuses: {
        // Parent orchestrator has exited: no running jobs anywhere!
        tz: { project: '/srv/tz', jobs: [] },
        'mac-a': { project: '/Users/dev/project', jobs: [], file_approvals: [fileApproval] },
      },
    },
  );

  assert.match(html, /待你审批 · 1 项/);
  assert.match(html, /data-file-approval-entry="1{32}"/);
  assert.match(html, /data-file-approval-target="mac-a"/);
  assert.match(html, /data-device-file-approval="1{32}"/);
  assert.match(html, /编辑文件/);
  assert.match(html, /remote\.edit/);
  assert.match(html, /待审批文件 \(1\)/);
  // No fake Jobs created in Running Tasks card!
  assert.match(html, /暂无运行中的任务/);
});

test('FleetRail surfaces pending file approvals alongside existing job approvals without fake running counts', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const fileApproval = {
    id: '3'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.write',
    action_digest: '4'.repeat(64),
    expires_at: nowSec + 400,
  };
  const jobApproval = {
    id: '5'.repeat(32),
    title: '目标命令任务',
    kind: 'agent',
    state: 'running',
    pid: 42,
    version: 'v1',
    device: 'tz',
    owner: 'web-phone',
    started: nowSec - 10,
    approval_id: '6'.repeat(32),
  };

  const html = renderWithFleet(React.createElement(FleetRail, {}), {
    overview: false,
    target: 'tz',
    accountName: 'web-phone',
    statuses: {
      tz: { project: '/srv/tz', jobs: [jobApproval] },
      'mac-a': { project: '/Users/dev/project', jobs: [], file_approvals: [fileApproval] },
    },
  });

  // Compact top file-approval section + device row entry for mac-a
  assert.match(html, /data-fleet-file-approvals="1"/);
  assert.match(html, /data-rail-file-approval="3{32}"/);
  assert.match(html, /data-rail-file-target="mac-a"/);
  assert.match(html, /data-fleet-file-approval="3{32}"/);
  assert.match(html, /写入文件/);
  // Existing job approval on tz remains intact
  assert.match(html, /处理 调度机 的待审批任务/);
  // mac-a has no fake "运行 1" badge
  const macLi = html.match(/data-device="mac-a"[\s\S]*?<\/li>/)?.[0] ?? '';
  assert.ok(macLi.length > 0);
  assert.doesNotMatch(macLi, /运行 \d+/);
});

test('FileApprovalReviewCard gates Allow strictly on verified binding + digest and renders verified payload', () => {
  const nowMs = Date.now();
  const expiresAt = Math.floor(nowMs / 1000) + 500;
  const approval = {
    id: '7'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.write',
    action_digest: '8'.repeat(64),
    expires_at: expiresAt,
  };
  const device = { name: 'mac-a', alias: '工作站', online: true, os: 'darwin' };

  // 1. Unverified / loading state disables Allow
  const loadingHtml = renderToStaticMarkup(
    React.createElement(FileApprovalReviewCard, {
      target: 'mac-a',
      device,
      approval,
      stillPending: true,
      targetOnline: true,
      nowMs,
      loading: true,
      deciding: false,
      onReload: () => {},
      onDecide: () => {},
    }),
  );
  assert.match(loadingHtml, /data-file-approval-allow="7{32}"[^>]*disabled=""/);
  assert.match(loadingHtml, /正在向目标设备核验绑定状态/);

  // 2. Verified binding + complete digest-matched material enables Allow and displays payload
  const binding = {
    binding_id: 'b'.repeat(32),
    orchestrator: 'tz',
    target: 'mac-a',
    workspace: '/Users/dev/project',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'user',
    goal: '保存说明文档',
    expires_at: expiresAt,
  };
  const verifiedHtml = renderToStaticMarkup(
    React.createElement(FileApprovalReviewCard, {
      target: 'mac-a',
      device,
      approval,
      stillPending: true,
      targetOnline: true,
      nowMs,
      loading: false,
      deciding: false,
      verification: { status: 'valid', binding },
      loaded: {
        id: approval.id,
        action_digest: approval.action_digest,
        rawText: '{}',
        parsed: {
          action: 'remote.write',
          parameters: { path: '/Users/dev/project/README.md', content: 'updated' },
        },
        pages: 2,
        complete: true,
      },
      onReload: () => {},
      onDecide: () => {},
    }),
  );
  assert.match(verifiedHtml, /目标设备绑定已核验/);
  assert.match(verifiedHtml, /已完整加载 2 页审批材料并完成摘要校验/);
  assert.match(verifiedHtml, /README\.md/);
  assert.match(verifiedHtml, /绑定与摘要已校验，可决定/);
  assert.doesNotMatch(verifiedHtml, /data-file-approval-allow="7{32}"[^>]*disabled=""/);
});

test('closeMatchingFileApproval prevents a late close for request A from dismissing newer approval B', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const approvalA = {
    id: 'a'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.write',
    action_digest: '1'.repeat(64),
    expires_at: nowSec + 300,
  };
  const approvalB = {
    id: 'c'.repeat(32),
    binding_id: 'b'.repeat(32),
    action: 'remote.edit',
    action_digest: '2'.repeat(64),
    expires_at: nowSec + 300,
  };
  const activeB = { target: 'mac-a', approval: approvalB };

  // Late close for A on same target must leave B open.
  assert.equal(closeMatchingFileApproval(activeB, { target: 'mac-a', id: approvalA.id }), activeB);
  // Late close for same ID on another target must leave B open.
  assert.equal(closeMatchingFileApproval(activeB, { target: 'mac-b', id: approvalB.id }), activeB);
  // Matching target + id closes B cleanly.
  assert.equal(closeMatchingFileApproval(activeB, { target: 'mac-a', id: approvalB.id }), null);
  // Explicit unguarded close clears active approval.
  assert.equal(closeMatchingFileApproval(activeB), null);
});

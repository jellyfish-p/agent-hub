import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server;
let agentFormMod;
let approvalPanelMod;
let fileApprovalsMod;
let revocationsMod;

test.before(async () => {
  server = await createServer({
    root: 'apps/web',
    logLevel: 'silent',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
  });
  agentFormMod = await server.ssrLoadModule('/AgentForm.tsx');
  approvalPanelMod = await server.ssrLoadModule('/ApprovalPanel.tsx');
  fileApprovalsMod = await server.ssrLoadModule('/fileApprovals.ts');
  revocationsMod = await server.ssrLoadModule('/revocations.ts');
});

test.after(async () => {
  await server?.close();
});

test('pending local revoke blocks bound child steer/continue and bound/file approval allow while still allowing deny', async () => {
  const target = 'mac-revoked-actions';
  const bindingId = '1'.repeat(32);
  const digest = 'a'.repeat(64);
  const expiresAt = Math.floor(Date.now() / 1000) + 600;

  revocationsMod.enqueueRevocation(target, bindingId, 'op-pending-1');
  assert.equal(revocationsMod.isRevocationPending(target, bindingId), true);

  // 1. submitBoundChildJob blocks both steer and continue/resume with no network calls.
  const childCalls = [];
  const childRemote = {
    mutate: async (to, action, args) => {
      childCalls.push({ to, action, args });
      return { accepted: true };
    },
  };
  const childJob = {
    id: '2'.repeat(32),
    binding_id: bindingId,
    turn_id: 'turn-1',
    parent_orchestrator: { device: 'tz', job_id: '3'.repeat(32) },
  };
  for (const steer of [true, false]) {
    await assert.rejects(
      agentFormMod.submitBoundChildJob({
        remote: childRemote,
        target,
        job: childJob,
        prompt: '继续处理',
        steer,
      }),
      /撤销尚未确认/,
    );
  }
  assert.equal(childCalls.length, 0);

  // 2. decideBoundJobApproval blocks allow without network, but still allows deny.
  const boundApprovalCalls = [];
  const boundApprovalRemote = {
    mutate: async (to, action, args) => {
      boundApprovalCalls.push({ to, action, args });
      return { ok: true };
    },
  };
  const loadedApproval = {
    id: 'apr-bound-1',
    action_digest: digest,
    rawText: '{}',
    pages: 1,
    complete: true,
  };
  await assert.rejects(
    approvalPanelMod.decideBoundJobApproval({
      remote: boundApprovalRemote,
      target,
      approvalId: 'apr-bound-1',
      bindingId,
      loaded: loadedApproval,
      allow: true,
    }),
    /撤销尚未确认/,
  );
  assert.equal(boundApprovalCalls.length, 0);

  await approvalPanelMod.decideBoundJobApproval({
    remote: boundApprovalRemote,
    target,
    approvalId: 'apr-bound-1',
    bindingId,
    loaded: loadedApproval,
    allow: false,
  });
  assert.deepEqual(boundApprovalCalls, [
    {
      to: target,
      action: 'approval.decide',
      args: { id: 'apr-bound-1', action_digest: digest, allow: false },
    },
  ]);

  // 3. decideFileApproval blocks allow without network, but still allows deny.
  const fileApprovalCalls = [];
  const fileApprovalRemote = {
    mutate: async (to, action, args) => {
      fileApprovalCalls.push({ to, action, args });
      return { ok: true };
    },
  };
  const fileApproval = {
    id: 'apr-file-1',
    binding_id: bindingId,
    action: 'remote.write',
    action_digest: digest,
    expires_at: expiresAt,
  };
  const verified = {
    status: 'valid',
    binding: {
      binding_id: bindingId,
      orchestrator: 'tz',
      target,
      workspace: '/Users/dev/app',
      system_user: 'dev',
      control_mode: 'workspace',
      reviewer: 'user',
      goal: 'edit',
      expires_at: expiresAt,
    },
  };
  await assert.rejects(
    fileApprovalsMod.decideFileApproval({
      remote: fileApprovalRemote,
      target,
      approval: fileApproval,
      verification: verified,
      loaded: { ...loadedApproval, id: fileApproval.id },
      targetOnline: true,
      allow: true,
    }),
    /撤销尚未确认/,
  );
  assert.equal(fileApprovalCalls.length, 0);

  await fileApprovalsMod.decideFileApproval({
    remote: fileApprovalRemote,
    target,
    approval: fileApproval,
    verification: verified,
    loaded: { ...loadedApproval, id: fileApproval.id },
    targetOnline: true,
    allow: false,
  });
  assert.deepEqual(fileApprovalCalls, [
    {
      to: target,
      action: 'approval.decide',
      args: { id: 'apr-file-1', action_digest: digest, allow: false },
    },
  ]);

  await revocationsMod.defaultRevocations.reconcile({ mutate: async () => ({ revoked: true }) }, [
    target,
  ]);
});

test('orchestrator Claude permission prompts block allow on pending/confirmed revoke via legacy agent.approve while preserving deny and non-bound jobs', async () => {
  const remoteTarget = 'mac-orch-revoked';
  const bindingId = '4'.repeat(32);
  const orchestrator = 'tz';
  const binding = {
    binding_id: bindingId,
    orchestrator,
    target: remoteTarget,
    workspace: '/Users/dev/app',
    system_user: 'dev',
    control_mode: 'workspace',
    reviewer: 'user',
    goal: 'test',
    expires_at: Math.floor(Date.now() / 1000) + 600,
  };
  const orchestratorJob = {
    id: '5'.repeat(32),
    kind: 'agent',
    agent: 'claude',
    state: 'running',
    owner: 'web-desktop',
    approval_id: 'apr-orch-1',
    remote_target: binding,
  };
  const session = {
    remote: { cfg: { name: 'web-desktop' }, peer: async () => ({}), mutate: async () => ({}) },
    target: orchestrator,
    available: true,
    toast: () => {},
  };

  // Pending revoke on (remote_target.target, remote_target.binding_id)
  revocationsMod.enqueueRevocation(remoteTarget, bindingId, 'op-orch-1');

  const pendingCalls = [];
  const peerRemote = {
    peer: async (to, action, args) => {
      pendingCalls.push({ to, action, args });
      return { ok: true };
    },
  };
  await assert.rejects(
    approvalPanelMod.decideLegacyJobApproval({
      remote: peerRemote,
      target: orchestrator,
      jobId: orchestratorJob.id,
      approvalId: orchestratorJob.approval_id,
      allow: true,
      remoteTarget: binding,
    }),
    /撤销尚未确认/,
  );
  assert.equal(pendingCalls.length, 0);

  await approvalPanelMod.decideLegacyJobApproval({
    remote: peerRemote,
    target: orchestrator,
    jobId: orchestratorJob.id,
    approvalId: orchestratorJob.approval_id,
    allow: false,
    remoteTarget: binding,
  });
  assert.deepEqual(pendingCalls, [
    {
      to: orchestrator,
      action: 'agent.approve',
      args: { id: orchestratorJob.id, approval_id: orchestratorJob.approval_id, allow: false },
    },
  ]);

  const pendingHtml = renderToStaticMarkup(
    React.createElement(approvalPanelMod.ApprovalPanel, { job: orchestratorJob, session }),
  );
  assert.match(pendingHtml, /data-bound-approval-revoked="pending"/);

  // Confirmed revoke
  await revocationsMod.defaultRevocations.reconcile({ mutate: async () => ({ revoked: true }) }, [
    remoteTarget,
  ]);
  assert.equal(revocationsMod.isRevocationConfirmed(remoteTarget, bindingId), true);

  const confirmedCalls = [];
  const confirmedRemote = {
    peer: async (to, action, args) => {
      confirmedCalls.push({ to, action, args });
      return { ok: true };
    },
  };
  await assert.rejects(
    approvalPanelMod.decideLegacyJobApproval({
      remote: confirmedRemote,
      target: orchestrator,
      jobId: orchestratorJob.id,
      approvalId: orchestratorJob.approval_id,
      allow: true,
      remoteTarget: binding,
    }),
    /已解除/,
  );
  assert.equal(confirmedCalls.length, 0);

  await approvalPanelMod.decideLegacyJobApproval({
    remote: confirmedRemote,
    target: orchestrator,
    jobId: orchestratorJob.id,
    approvalId: orchestratorJob.approval_id,
    allow: false,
    remoteTarget: binding,
  });
  assert.deepEqual(confirmedCalls, [
    {
      to: orchestrator,
      action: 'agent.approve',
      args: { id: orchestratorJob.id, approval_id: orchestratorJob.approval_id, allow: false },
    },
  ]);

  const confirmedHtml = renderToStaticMarkup(
    React.createElement(approvalPanelMod.ApprovalPanel, { job: orchestratorJob, session }),
  );
  assert.match(confirmedHtml, /data-bound-approval-revoked="confirmed"/);

  // Non-bound local job preserves legacy agent.approve behavior for both allow and deny.
  const localCalls = [];
  const localRemote = {
    peer: async (to, action, args) => {
      localCalls.push({ to, action, args });
      return { ok: true };
    },
  };
  const localJob = {
    id: '6'.repeat(32),
    kind: 'agent',
    agent: 'claude',
    state: 'running',
    owner: 'web-desktop',
    approval_id: 'apr-local-1',
  };
  await approvalPanelMod.decideLegacyJobApproval({
    remote: localRemote,
    target: orchestrator,
    jobId: localJob.id,
    approvalId: localJob.approval_id,
    allow: true,
  });
  assert.deepEqual(localCalls, [
    {
      to: orchestrator,
      action: 'agent.approve',
      args: { id: localJob.id, approval_id: localJob.approval_id, allow: true },
    },
  ]);

  const localHtml = renderToStaticMarkup(
    React.createElement(approvalPanelMod.ApprovalPanel, { job: localJob, session }),
  );
  assert.doesNotMatch(localHtml, /data-bound-approval-revoked/);
});

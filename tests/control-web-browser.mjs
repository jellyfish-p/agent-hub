import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

async function openWorkspace(page, device = 'mac-a') {
  const overview = page.locator('#overview');
  await overview.waitFor();
  await overview.locator(`[data-open-device="${device}"]`).first().click();
  await page.locator(`#target[data-value="${device}"]`).waitFor();
}

/**
 * Playwright real UI coverage for cross-device control:
 * target selection, strict-remote guards, remote file write + approval
 * (linked control panel and Overview independent file approval),
 * multi-turn continuation, one-click read-only review, narrow-screen drawer,
 * and offline binding revoke reconciliation persistence.
 */
export async function controlWebChecks({ url, root, loginKey, offline, restart }) {
  const browser = await chromium.launch();
  const errors = [];
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1340, height: 830 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('console', (entry) => {
      if (entry.type() === 'error') errors.push(entry.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));

    const get = (selector) => page.locator(selector);
    const listbox = page.getByRole('listbox');
    const select = async (selector, value) => {
      await get(selector).click();
      const option = listbox.locator(`[role="option"][data-value="${value}"]:not([data-disabled])`);
      await option.waitFor();
      await option.click();
      await listbox.waitFor({ state: 'hidden' });
      assert.equal(await get(selector).getAttribute('data-value'), value);
    };
    const taskId = async () => {
      const id = await get('#jobMeta button').first().getAttribute('title');
      assert.match(id, /^[a-f0-9]{32}$/);
      return id;
    };
    const fits = async (...controls) => {
      const width = page.viewportSize().width;
      const overflow = await page.evaluate(() =>
        [...globalThis.document.querySelectorAll('html, .body, #rail')]
          .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.id || el.className || el.tagName),
      );
      assert.deepEqual(overflow, [], 'Horizontal overflow at ' + width + 'px in ' + overflow);
      for (const selector of controls) {
        const control = get(selector);
        await control.waitFor({ state: 'visible' });
        if (!(await control.isDisabled())) {
          await control.click({ trial: true });
        }
        const box = await control.boundingBox();
        assert(
          box && box.x >= -1 && box.x + box.width <= width + 1,
          selector + ' clipped at ' + width + 'px',
        );
      }
    };

    // 1. Sign in and open mac-a workspace
    await page.goto(url);
    await get('#accessKey').fill(loginKey());
    await get('#loginButton').click();
    await openWorkspace(page, 'mac-a');
    await get('#connection').filter({ hasText: '在线' }).waitFor();

    // 2. Select Claude on mac-a and pick mac-b as remote control target
    await select('#agent', 'claude');
    await get('#remoteControlConfig').waitFor();
    await select('#controlTarget', 'mac-b');
    await page.waitForFunction(() => {
      const ws = globalThis.document.querySelector('#controlWorkspace');
      return Boolean(ws && ws.getAttribute('data-value'));
    });
    assert.equal(await get('#controlMode').getAttribute('data-value'), 'ask');

    // Verify strict-remote guards: local attachments disabled and @ reroute blocked
    assert(await get('#attachments').isDisabled());
    await get('#prompt').fill('@mac-b 检查状态');
    await get('#remoteStrictGuardBanner').waitFor();
    assert(await get('#delegate').isDisabled());
    await get('#prompt').fill('');
    await get('#remoteStrictGuardBanner').waitFor({ state: 'hidden' });

    // Verify leaving YOLO returns scope to workspace
    await select('#controlMode', 'yolo');
    await get('[data-yolo-preview="true"]').waitFor();
    await select('#controlMode', 'ask');
    await get('#controlAdvancedToggle').click();
    await get('#controlAdvancedPanel').waitFor();
    assert.equal(await get('[data-scope-option="workspace"]').getAttribute('aria-checked'), 'true');
    await get('#controlAdvancedToggle').click();

    // 3. Remote file write requiring manual Web approval (mac-a Claude -> mac-b)
    const writeCalls = JSON.stringify([['remote_write', { path: 'target-only', content: 'demo' }]]);
    await get('#prompt').fill(writeCalls);
    await get('#delegate').click();

    const bindingBar = get('#remoteBindingBar');
    await bindingBar.waitFor();
    await get('#remoteBindingBar[data-binding-status="valid"]').waitFor();
    const bindingId = await bindingBar.getAttribute('data-binding-id');
    assert.match(bindingId, /^[a-f0-9]{32}$/);
    await get('#delegate[aria-label="继续对话"]').waitFor();
    const firstTurnId = await taskId();

    const targetFile = join(root, 'mac-b', 'target-only');
    const orchestratorFile = join(root, 'mac-a', 'target-only');
    assert.equal(existsSync(targetFile), false, 'File must not be written before approval');
    assert.equal(existsSync(orchestratorFile), false);

    // 4. Inspect full verified approval material and approve in the linked control panel
    const controlPanel = get('#controlPanel');
    await controlPanel.waitFor();
    await controlPanel.locator('[data-panel-tab="approvals"]').click();
    const approvalItem = controlPanel.locator('[data-approval-item]').first();
    await approvalItem.waitFor();

    const materialCard = get('#approvalMaterialCard');
    await materialCard.filter({ hasText: 'target-only' }).waitFor();
    await materialCard.filter({ hasText: 'demo' }).waitFor();
    const allowButton = materialCard.locator('[data-approval-allow]');
    await allowButton.waitFor();
    assert(await allowButton.isEnabled(), 'Allow button must enable after SHA-256 verification');
    await allowButton.click();

    await approvalItem.waitFor({ state: 'detached' });
    assert.equal(readFileSync(targetFile, 'utf8'), 'demo');
    assert.equal(existsSync(orchestratorFile), false);

    // 5. Continuation turn reuses the same binding without reopening
    const readCalls = JSON.stringify([['remote_read', { path: 'target-only' }]]);
    await get('#prompt').fill(readCalls);
    await get('#delegate').click();
    await get('#output').filter({ hasText: 'demo' }).waitFor();
    await get('#delegate[aria-label="继续对话"]').waitFor();

    const secondTurnId = await taskId();
    assert.notEqual(secondTurnId, firstTurnId);
    assert.equal(await bindingBar.getAttribute('data-binding-id'), bindingId);

    // Verify tool activity timeline records the remote tool call
    await controlPanel.locator('[data-panel-tab="activity"]').click();
    await controlPanel.filter({ hasText: /remote_read/ }).waitFor();

    // 5b. Independent Overview file approval after parent exits (separate page on same context)
    const overviewWriteCalls = JSON.stringify([
      ['remote_write', { path: 'overview-only', content: 'overview-demo' }],
    ]);
    await get('#prompt').fill(overviewWriteCalls);
    await get('#delegate').click();
    await page.waitForFunction((prevId) => {
      const btn = globalThis.document.querySelector('#jobMeta button');
      const id = btn?.getAttribute('title');
      return Boolean(id && /^[a-f0-9]{32}$/.test(id) && id !== prevId);
    }, secondTurnId);
    await get('#delegate[aria-label="继续对话"]').waitFor();
    assert.equal(await bindingBar.getAttribute('data-binding-id'), bindingId);

    const overviewTargetFile = join(root, 'mac-b', 'overview-only');
    const overviewOrchestratorFile = join(root, 'mac-a', 'overview-only');
    assert.equal(
      existsSync(overviewTargetFile),
      false,
      'Overview file must not be written before approval',
    );
    assert.equal(existsSync(overviewOrchestratorFile), false);

    const overviewPage = await context.newPage();
    overviewPage.setDefaultTimeout(15_000);
    overviewPage.on('console', (entry) => {
      if (entry.type() === 'error') errors.push(entry.text());
    });
    overviewPage.on('pageerror', (error) => errors.push(error.message));
    try {
      await overviewPage.goto(url);
      await overviewPage.locator('#overview').waitFor();
      const fileEntry = overviewPage
        .locator('[data-file-approval-entry][data-file-approval-target="mac-b"]')
        .first();
      await fileEntry.waitFor();
      const fileApprovalId = await fileEntry.getAttribute('data-file-approval-entry');
      assert.match(fileApprovalId, /^[a-f0-9]{32}$/);
      await fileEntry.click();

      const fileCard = overviewPage.locator('#fileApprovalCard');
      await fileCard.waitFor();
      assert.equal(await fileCard.getAttribute('data-file-approval-id'), fileApprovalId);
      assert.equal(await fileCard.getAttribute('data-file-approval-target'), 'mac-b');
      assert.match(await fileCard.getAttribute('data-file-approval-digest'), /^[a-f0-9]{64}$/);
      await fileCard.locator('[data-file-binding-status="valid"]').waitFor();
      await fileCard.filter({ hasText: 'overview-only' }).waitFor();
      await fileCard.filter({ hasText: 'overview-demo' }).waitFor();
      await fileCard.filter({ hasText: '绑定与摘要已校验，可决定' }).waitFor();

      const overviewAllow = fileCard.locator(`[data-file-approval-allow="${fileApprovalId}"]`);
      const overviewDeny = fileCard.locator(`[data-file-approval-deny="${fileApprovalId}"]`);
      await fileCard.locator(`[data-file-approval-allow="${fileApprovalId}"]:not([disabled])`).waitFor();
      assert(
        await overviewAllow.isEnabled(),
        'Overview Allow button must enable after SHA-256 verification',
      );
      assert(await overviewDeny.isEnabled());
      assert.equal(existsSync(overviewTargetFile), false);

      await overviewAllow.click();
      await fileCard.waitFor({ state: 'hidden' });
      await overviewPage
        .locator(`[data-file-approval-entry="${fileApprovalId}"]`)
        .waitFor({ state: 'detached' });
      assert.equal(readFileSync(overviewTargetFile, 'utf8'), 'overview-demo');
      assert.equal(existsSync(overviewOrchestratorFile), false);
    } finally {
      await overviewPage.close();
    }

    // 6. Trigger one-click read-only Codex review from linked control panel
    await controlPanel.locator('[data-panel-tab="jobs"]').click();
    await controlPanel.locator('#triggerReviewButton').click();
    await controlPanel.locator('#reviewLaunchForm').waitFor();
    await controlPanel.locator('#reviewPromptInput').fill('当前权限');
    await controlPanel.locator('#submitReviewButton').click();
    await controlPanel.locator('#childJobDetail').waitFor();
    await controlPanel.locator('#childJobDetail').filter({ hasText: '只读 Review' }).waitFor();
    await controlPanel.locator('#childJobOutput').filter({ hasText: 'read-only' }).waitFor();

    // 7. Narrow screen responsive layout + drawer + binding revoke
    for (const [width, height] of [
      [390, 844],
      [320, 640],
    ]) {
      await page.setViewportSize({ width, height });
      await get('#rail').waitFor({ state: 'hidden' });
      await get('#openControlDrawer').waitFor();
      await fits('#openControlDrawer', '#revokeBinding', '#prompt', '#delegate');
      await get('#openControlDrawer').click();
      const sheetContent = get('[data-slot="sheet-content"]');
      const drawerPanel = sheetContent.locator('#controlPanel');
      await drawerPanel.waitFor();
      await sheetContent.evaluate(async (el) => {
        const nextFrame = () => new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
        await nextFrame();
        while (true) {
          const running = el
            .getAnimations()
            .filter(
              (animation) =>
                (animation.playState === 'running' || animation.pending) &&
                animation.effect?.getTiming().iterations !== Infinity,
            );
          if (!running.length) break;
          await Promise.allSettled(running.map((animation) => animation.finished));
          await nextFrame();
        }
        await nextFrame();
      });
      const drawerBox = await sheetContent.boundingBox();
      assert(
        drawerBox && drawerBox.x >= -1 && drawerBox.x + drawerBox.width <= width + 1,
        'Control drawer clipped at ' + width + 'px',
      );
      await page.keyboard.press('Escape');
      await drawerPanel.waitFor({ state: 'hidden' });
    }

    // 8. Offline binding revoke, persistence across reload/navigation, and reconnect reconciliation
    const boundUrl = page.url();
    await page.setViewportSize({ width: 1340, height: 830 });
    await get('#rail').waitFor();

    await offline('mac-b');
    await get('#refresh').waitFor();
    await get('#refresh').click();
    await get(
      `#remoteBindingBar[data-binding-id="${bindingId}"][data-binding-status="offline"]`,
    ).waitFor();
    await get('#fleetRail [data-device="mac-b"]').filter({ hasText: '离线' }).waitFor();
    assert(await get('#delegate').isDisabled());

    // Revoke while target is offline -> revoke_unconfirmed
    await get('#revokeBinding').click();
    await get('#revokeBindingDialog').waitFor();
    await get('#confirmRevokeButton').click();
    await get(
      `#remoteBindingBar[data-binding-id="${bindingId}"][data-binding-status="revoke_unconfirmed"]`,
    ).waitFor();
    assert(await get('#delegate').isDisabled());

    // Reload while target is still offline -> pending revocation persists as revoke_unconfirmed
    await page.reload();
    await get(
      `#remoteBindingBar[data-binding-id="${bindingId}"][data-binding-status="revoke_unconfirmed"]`,
    ).waitFor();
    assert(await get('#delegate').isDisabled());

    // Navigate to Overview while target is still offline, then bring target back online
    await get('#showOverview').click();
    await get('#overview').waitFor();
    await get('#overview header [role="status"]').filter({ hasText: '1/2 在线' }).waitFor();

    await restart('mac-b');
    await get('#overview button[aria-label="刷新全部设备与用量"]').click();
    await get('#overview header [role="status"]').filter({ hasText: '2/2 在线' }).waitFor();

    // Return to bound conversation and verify reconciliation settled while mac-b is online
    await openWorkspace(page, 'mac-a');
    await get('#fleetRail [data-device="mac-b"]').filter({ hasText: '在线' }).waitFor();
    assert.equal(await get('#fleetRail [data-device="mac-b"]').filter({ hasText: '离线' }).count(), 0);
    const settledRevokedSelector = `#remoteBindingBar[data-binding-id="${bindingId}"][data-binding-status="revoked"], #remoteBindingBar[data-binding-id="${bindingId}"][data-binding-status="invalid"]`;
    await get(settledRevokedSelector).waitFor();
    await get('#reauthorizeBinding').waitFor();
    await get('#prompt').fill(readCalls);
    assert(await get('#delegate').isDisabled(), 'Continuation must be blocked after reconciled revoke');

    // Reopen bound conversation via full reload while mac-b is online (no false positive from offline)
    await page.goto(boundUrl);
    await get('#target[data-value="mac-a"]').waitFor();
    await get('#fleetRail [data-device="mac-b"]').filter({ hasText: '在线' }).waitFor();
    assert.equal(await get('#fleetRail [data-device="mac-b"]').filter({ hasText: '离线' }).count(), 0);
    await get(settledRevokedSelector).waitFor();
    const statusAfterReopen = await bindingBar.getAttribute('data-binding-status');
    assert(
      statusAfterReopen === 'revoked' || statusAfterReopen === 'invalid',
      'Expected revoked or invalid after reopen, got ' + statusAfterReopen,
    );
    if (statusAfterReopen === 'invalid') {
      await bindingBar
        .locator('[data-binding-reason="true"]')
        .filter({ hasText: /Binding unavailable|绑定|失效/i })
        .waitFor();
    }
    await get('#reauthorizeBinding').waitFor();
    await get('#prompt').fill(readCalls);
    assert(await get('#delegate').isDisabled(), 'Reopened revoked conversation must prevent resume');

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

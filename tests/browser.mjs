import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';

const photo = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const image = (name) => ({ name, mimeType: 'image/webp', buffer: photo });

async function openWorkspace(page, device = 'mac-a') {
  const overview = page.locator('#overview');
  await overview.waitFor();
  await overview.locator(`[data-open-device="${device}"]`).first().click();
  await page.locator(`#target[data-value="${device}"]`).waitFor();
}

/** Exercise the embedded production bundle against paired test clients on loopback. */
export async function browserChecks(url, key, root, system, rotate) {
  await mkdir(root, { recursive: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1340, height: 830 },
    });
    const page = await context.newPage();
    const sessionCookie = async () =>
      (await context.cookies(url)).find((c) => c.name === '__Host-agent-hub');
    const storedKeys = () =>
      page.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open('agent-hub-web');
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        try {
          return await new Promise((resolve, reject) => {
            const read = db.transaction('keys').objectStore('keys').getAll();
            read.onsuccess = () =>
              resolve(read.result.map((k) => k instanceof CryptoKey && !k.extractable));
            read.onerror = () => reject(read.error);
          });
        } finally {
          db.close();
        }
      });
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on('console', (entry) => {
      if (entry.type() === 'error') errors.push(entry.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));
    const get = (selector) => page.locator(selector);
    // Radix portals mount the options only while their trigger is open.
    const listbox = page.getByRole('listbox');
    const valueOf = (selector) => get(selector).getAttribute('data-value');
    const select = async (selector, value, screenshot) => {
      await get(selector).click();
      if (screenshot) {
        await listbox.waitFor();
        await capture(screenshot);
      }
      await listbox.locator(`[role="option"][data-value="${value}"]`).click();
      await listbox.waitFor({ state: 'hidden' });
      assert.equal(await valueOf(selector), value);
    };
    const options = async (selector) => {
      await get(selector).click();
      const items = listbox.getByRole('option');
      await items.first().waitFor();
      const values = await items.evaluateAll((nodes) => nodes.map((node) => node.dataset.value));
      await page.keyboard.press('Escape');
      await listbox.waitFor({ state: 'hidden' });
      return values;
    };
    const tab = (name) => get('[data-tab="' + name + '"]').click();
    const output = get('#output');
    const delegate = get('#delegate');
    const taskId = async () => {
      const id = await get('#jobMeta button').getAttribute('title');
      assert.match(id, /^[a-f0-9]{32}$/);
      return id;
    };
    const submit = async (prompt, screenshot) => {
      await get('#prompt').fill(prompt);
      if (screenshot) await get('#attachments').setInputFiles(image(screenshot));
      await delegate.click();
    };
    const picker = get('#modelPicker');
    const effortValue = () => get('#model').getAttribute('data-effort');
    const speedValue = () => get('#model').getAttribute('data-speed');
    const speedOption = (value) => picker.locator(`[data-speed-option="${value}"]`);
    const swarmMode = picker.getByRole('button', { name: 'Swarm', exact: true });
    const ultra = picker.locator('[data-effort-option=ultra]');
    const closePicker = async () => {
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
    };
    const openPicker = async () => {
      await get('#model').click();
      await picker.waitFor();
      assert.equal(await picker.locator('[role="option"][data-value=""]').count(), 0);
      assert.doesNotMatch(await picker.innerText(), /默认|跟随本机配置|建议|推荐|重置/);
      assert.equal(await picker.getByRole('button', { name: '恢复默认思考强度' }).count(), 0);
    };
    const checkSelection = async (model, effort) => {
      assert.equal(await valueOf('#model'), model);
      const selected = picker.getByRole('option', { selected: true });
      assert.equal(await selected.count(), model ? 1 : 0);
      if (model) assert.equal(await selected.getAttribute('data-value'), model);
      else assert.equal((await get('#model').innerText()).trim(), '选择模型');
      assert.equal(await delegate.isEnabled(), !!model);

      const current = await effortValue();
      if (effort !== undefined) assert.equal(current, effort);
      assert.equal(await picker.locator('[role="radio"][data-effort-option=""]').count(), 0);
      const radios = picker.getByRole('radio');
      const checked = picker.getByRole('radio', { checked: true });
      if (await radios.count()) {
        assert.equal(await checked.count(), 1);
        assert.equal(await checked.getAttribute('data-effort-option'), current);
        assert.equal(await checked.getAttribute('tabindex'), '0');
      } else {
        const persistent = picker.getByRole('button', { name: '持续思考', pressed: true });
        assert.equal(current, (await persistent.count()) ? 'persistent' : '');
      }
    };
    const chooseModel = async (model, { custom = false, effort = 'high', screenshot } = {}) => {
      await openPicker();
      if (custom) {
        const input = picker.locator('#customModel');
        await input.fill(model);
        await input.press('Enter');
        assert.equal(await input.inputValue(), '');
      } else {
        const option = picker.locator(`[role="option"][data-value="${model}"]`);
        await option.waitFor();
        if (screenshot) await capturePicker(screenshot + '-models');
        await option.click();
      }
      assert.doesNotMatch(await picker.innerText(), /默认|建议|推荐|重置/);
      await checkSelection(model, effort);
    };
    // Exercise each keyboard stop. The trigger must reflect the actual value
    // sent to the client, even when a new model has fewer effort levels.
    const chooseEffort = async (value) => {
      const radios = picker.getByRole('radio');
      await radios.first().waitFor();
      const count = await radios.count();
      const active = picker.locator('[role="radio"][tabindex="0"]');
      await active.focus();
      await page.keyboard.press('Home');
      const levels = [await effortValue()];
      assert(levels[0]);
      for (let i = 1; i < count; i++) {
        await page.keyboard.press('ArrowRight');
        levels.push(await effortValue());
      }
      const index = levels.indexOf(value);
      assert(index >= 0, 'Missing effort ' + value);
      for (let i = count - 1; i > index; i--) await page.keyboard.press('ArrowLeft');
      assert.equal(await effortValue(), value);
      assert(await delegate.isEnabled());
      assert.equal(
        await picker
          .locator(`[role="radio"][data-effort-option="${value}"]`)
          .getAttribute('aria-checked'),
        'true',
      );
      return levels;
    };
    const chooseHarness = async (agent, screenshot) => {
      await select('#agent', agent, screenshot && screenshot + '-harness');
      // Ensure the embedded relay actually serves the selected brand asset.
      await get('#agent img').evaluate((icon) => icon.decode());
      // Environment models and the installed Ollama catalog can vary by host.
      await openPicker();
      const options = picker.getByRole('option');
      const first = (await options.count()) ? await options.first().getAttribute('data-value') : '';
      if (agent === 'codex' || agent === 'agy') assert.equal(first, 'fixture-model');
      if (agent === 'codex') {
        assert.deepEqual(await options.evaluateAll((items) => items.map((item) => item.dataset.value)), [
          'fixture-model',
          'fixture-mini',
        ]);
        assert.match(await options.first().innerText(), /Fixture Main/);
        assert.match(await get('#model').innerText(), /Fixture Main/);
      }
      const high = await picker.locator('[data-effort-option="high"]').count();
      await checkSelection(first, high ? 'high' : undefined);
      await closePicker();
    };
    const chooseAgent = async (agent, model, effort, screenshot) => {
      await chooseHarness(agent, screenshot);
      await chooseModel(model, { screenshot, effort });
      const levels = await chooseEffort(effort);
      if (screenshot) await capturePicker(screenshot + '-effort');
      await closePicker();
      return levels;
    };
    const waitOutput = (hasText) => output.filter({ hasText }).waitFor();
    // The first output may arrive while the same turn is still running.
    // Wait explicitly for the final state before checking the complete transcript.
    const finished = async () => {
      await get('#delegate[aria-label="继续对话"]').waitFor();
      return output.innerText();
    };
    const resize = (width, height) => page.setViewportSize({ width, height });
    const fits = async (...controls) => {
      // The workspace can scroll vertically on short windows. Its inner scroll
      // container must not hide overflow from a document-only width check.
      const width = page.viewportSize().width;
      const overflow = await page.evaluate(() =>
        [...document.querySelectorAll('html, #login, .body, #rail')]
          .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.id || el.className || el.tagName),
      );
      assert.deepEqual(overflow, [], 'Horizontal overflow at ' + width + 'px in ' + overflow);
      for (const selector of controls) {
        const control = get(selector);
        await control.click({ trial: true });
        const box = await control.boundingBox();
        assert(
          box && box.x >= -1 && box.x + box.width <= width + 1,
          selector + ' clipped at ' + width + 'px',
        );
      }
    };
    const capture = async (name) => {
      await page.mouse.move(1, 1);
      // Approval notifications last 12s plus their exit animation.
      await get('[data-sonner-toast]').first().waitFor({ state: 'hidden', timeout: 16000 });
      await fits();
      await page.screenshot({ path: join(root, name + '.png'), animations: 'disabled' });
    };
    const capturePicker = async (name) => {
      await capture(name);
      const { width, height } = page.viewportSize();
      const box = await picker.boundingBox();
      assert(
        box &&
          box.x >= -1 &&
          box.y >= -1 &&
          box.x + box.width <= width + 1 &&
          box.y + box.height <= height + 1,
        name + ' clipped',
      );
    };
    const checkComposer = async () => {
      const controls = ['#attachmentsButton', '#permission', '#agent', '#model', '#delegate'];
      await fits('#prompt', ...controls);
      const compact = page.viewportSize().width <= 390;
      assert(await get('#agent img').isVisible());
      assert.equal(await get('#agent > svg').isVisible(), !compact);
      assert.equal((await get('#agent').innerText()).trim(), compact ? '' : 'Codex');
      assert.match(await get('#agent').getAttribute('aria-label'), /Codex/);
      const boxes = await Promise.all(controls.map((selector) => get(selector).boundingBox()));
      if (compact) {
        assert.equal(boxes[1].width, boxes[1].height);
        assert.equal(boxes[2].width, boxes[2].height);
      }
      const send = boxes.at(-1);
      assert(Math.abs(send.width - send.height) <= 1, 'Send button must be square');
      assert.equal((await delegate.innerText()).trim(), '');
      for (const [i, box] of boxes.slice(0, -1).entries()) {
        assert(box.x + box.width <= boxes[i + 1].x + 1, controls[i] + ' overlaps adjacent control');
        assert(
          Math.abs(box.y + box.height / 2 - send.y - send.height / 2) <= 3,
          controls[i] + ' wrapped outside the send row',
        );
      }
    };

    await page.goto(url);
    const signIn = async (token) => {
      await get('#accessKey').fill(token);
      await get('#loginButton').click();
    };
    await get('#accessKey').waitFor();
    assert.equal(await get('#accessKey').getAttribute('type'), 'password');
    assert.equal(await get('#rememberMe').getAttribute('aria-checked'), 'false');
    await capture('login');
    for (const [width, height] of [
      [768, 700],
      [320, 568],
    ]) {
      await resize(width, height);
      await fits('#accessKey', '#rememberMe', '#loginButton');
    }
    await capture('narrow-login');
    await signIn('ah2.web.' + 'A'.repeat(43));
    await get('#loginError').filter({ hasText: '账号 Key 无效或已撤销' }).waitFor();
    assert.equal(await get('#accessKey').inputValue(), '');
    assert(!(await sessionCookie()));
    await fits('#loginButton');
    await resize(1340, 830);
    await signIn(key);
    await get('#overview [data-open-device="mac-b"]').first().waitFor();
    await capture('overview');
    await openWorkspace(page);
    await get('#connection').filter({ hasText: '在线' }).waitFor();
    const temporary = await sessionCookie();
    assert(temporary?.httpOnly && temporary.secure && temporary.sameSite === 'Strict');
    assert.equal(temporary.expires, -1);
    assert.deepEqual(await storedKeys(), [true]);
    await page.reload();
    await get('#target[data-value="mac-a"]').waitFor();
    assert.equal(page.url(), url + '/devices/mac-a');
    await select('#target', 'mac-a');
    assert.equal(await get('#identity').innerText(), '账号 · web');
    assert((await get('#target').innerText()).includes(system));
    assert.deepEqual(
      await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie]),
      [0, 0, ''],
    );
    await get('#prompt').fill('保留草稿');
    await get('#renameDevice').click();
    await get('#deviceAlias').fill('书房电脑');
    await get('#saveDeviceAlias').click();
    await get('#target').filter({ hasText: '书房电脑' }).waitFor();
    assert.equal(page.url(), url + '/devices/mac-a');
    assert.equal(await get('#prompt').inputValue(), '保留草稿');
    assert.equal(await valueOf('#target'), 'mac-a');
    assert((await get('#target').innerText()).includes(system));
    assert.deepEqual(await chooseAgent('codex', 'fixture-model', 'high', 'desktop'), [
      'low',
      'high',
      'ultra',
    ]);
    assert.equal(await valueOf('#permission'), 'ask');
    assert.deepEqual(await options('#permission'), ['ask', 'auto', 'read-only', 'full']);
    await select('#permission', 'auto', 'desktop-permissions');
    assert.match(await get('#permission').innerText(), /替我审批/);
    assert.equal(await get('#prompt').inputValue(), '保留草稿');
    await chooseModel('fixture-model');
    assert.equal(await effortValue(), 'high');
    const persistentMode = picker.getByRole('button', { name: '持续思考' });
    assert.equal(await speedValue(), 'standard');
    await speedOption('standard').press('End');
    assert.equal(await speedValue(), 'ultrafast');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await speedValue(), 'fast');
    assert.equal(await effortValue(), 'high');
    assert.equal(await swarmMode.count(), 0);
    assert.equal(await ultra.innerText(), 'Ultra');
    await ultra.click();
    assert.equal(await effortValue(), 'ultra');
    assert.equal(await speedValue(), 'fast');
    await capturePicker('desktop-ultra');
    await persistentMode.click();
    assert.equal(await effortValue(), 'persistent');
    assert.equal(await ultra.getAttribute('aria-checked'), 'false');
    assert.equal(await speedValue(), 'fast');
    await persistentMode.click();
    assert.equal(await effortValue(), 'ultra');
    await persistentMode.click();
    await closePicker();
    await openPicker();
    assert.equal(await persistentMode.getAttribute('aria-pressed'), 'true');
    await persistentMode.click();
    await checkSelection('fixture-model', 'high');
    await picker.locator('[role="radio"][tabindex="0"]').press('Home');
    assert.equal(await effortValue(), 'low');
    await closePicker();
    // Reopening and clicking the same model preserves a manual override.
    await chooseModel('fixture-model', { effort: 'low' });
    await picker.locator('[role="radio"][tabindex="0"]').press('End');
    assert.equal(await effortValue(), 'ultra');
    await chooseEffort('low');
    await closePicker();
    await checkComposer();
    assert.equal(await valueOf('#permission'), 'auto');
    assert.equal(await delegate.getAttribute('aria-label'), '派发任务');
    const quota = get('[data-quota-device="mac-a"][data-quota-agent="codex"]');
    await quota.filter({ hasText: '75%' }).waitFor();
    await quota.getByRole('button', { name: /额度详情/ }).click();
    const detail = get('[data-slot="popover-content"]');
    await detail.filter({ hasText: /5 小时/ }).waitFor();
    assert.match(await detail.innerText(), /剩余 40%/);
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'hidden' });
    await submit('检查这个界面，测试用量', '页面截图.webp');
    const first = await finished();
    assert(first.includes('页面截图.webp'));
    assert(first.includes('[CLI model=fixture-model effort=low]'));
    assert.match(first, /serviceTier=priority/);
    assert.match(await get('#jobMeta').innerText(), /Fast/);
    const usage = get('#jobUsage');
    await usage.filter({ hasText: '25%' }).waitFor();
    await usage.getByRole('button', { name: /Token 明细/ }).click();
    await detail.filter({ hasText: '当前上下文窗口' }).waitFor();
    const counters = await detail.innerText();
    for (const value of ['2,500', '10,000', '3,500', '3,000', '500', '800', '100'])
      assert(counters.includes(value), 'Missing Token counter ' + value);
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'hidden' });
    // Use the remaining height for the transcript, including when the tab
    // panel is taller than the task's contents.
    const fillsHeight = async (selector) => {
      const box = await get(selector).boundingBox();
      const bottomSpace = page.viewportSize().height - box.y - box.height;
      assert(bottomSpace >= -1 && bottomSpace <= 42, selector + ' bottom spacing: ' + bottomSpace);
    };
    await fillsHeight('#agentForm');
    await capture('desktop');

    const original = await taskId();
    assert.match(await get('#jobMeta').innerText(), /替我审批/);
    await resize(320, 568);
    // Wait for the desktop rail to unmount after its media query changes.
    await get('#rail').waitFor({ state: 'hidden' });
    await openPicker();
    await speedOption('ultrafast').click();
    await ultra.click();
    assert.equal(await speedValue(), 'ultrafast');
    assert.equal(await effortValue(), 'ultra');
    await capturePicker('mobile-ultra');
    assert((await get('#model > span:first-child').boundingBox()).width > 24);
    await picker.locator('[data-effort-option=low]').click();
    assert.equal(await effortValue(), 'low');
    await speedOption('fast').click();
    await closePicker();
    const assertQuotaFits = async (strip) => {
      const clipped = await strip.evaluate((root) =>
        [...root.querySelectorAll('span, div, button')]
          .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.textContent.trim()),
      );
      assert.deepEqual(clipped, [], 'Quota labels and values must fit on narrow screens');
    };
    await assertQuotaFits(quota);
    for (const trigger of [
      usage.getByRole('button', { name: /Token 明细/ }),
      quota.getByRole('button', { name: /额度详情/ }),
    ]) {
      await trigger.click();
      await detail.waitFor();
      await page.waitForFunction(() => {
        const panel = document.querySelector('[data-slot="popover-content"]');
        if (!panel) return false;
        const { x, y, right, bottom } = panel.getBoundingClientRect();
        return x >= -1 && y >= -1 && right <= innerWidth + 1 && bottom <= innerHeight + 1;
      });
      await page.keyboard.press('Escape');
      await detail.waitFor({ state: 'hidden' });
    }
    await resize(768, 700);
    await get('#project').waitFor();
    await fits('#historyButton', '#target', '#prompt', '#delegate');
    await get('#historyButton').click();
    await fits('[data-slot="sheet-content"] [data-slot="sheet-close"]', '#jobID');
    await capture('history');
    await page.keyboard.press('Escape');
    await get('#rail').waitFor({ state: 'hidden' });
    await get('#historyButton').click();
    const overlay = get('[data-slot="sheet-overlay"]');
    await overlay.waitFor();
    await resize(1024, 700);
    await overlay.waitFor({ state: 'hidden' });
    await get('#historyButton').waitFor({ state: 'hidden' });
    await fits('#jobID', '#fresh');
    assert.equal(await taskId(), original);
    await get('#fresh').click();
    assert.equal(await valueOf('#permission'), 'ask');
    await resize(320, 640);
    await select('#permission', 'read-only', 'mobile-permissions');
    await submit('当前权限');
    assert.equal(await finished(), 'read-only');
    await select('#permission', 'ask');
    await submit('测试权限请求');
    const approval = get('#approval');
    await approval.getByText(/npm test/).waitFor();
    assert(await get('#permission').isDisabled());
    const pendingId = await taskId();
    await capture('mobile-approval');
    await resize(1024, 700);
    await get('#fresh').click();
    await get('#history button[data-id="' + pendingId + '"]')
      .filter({ hasText: '等待审批' })
      .click();
    await approval.getByText(/npm test/).waitFor();
    await capture('desktop-approval');
    await get('#showOverview').click();
    const pending = get('#overview [aria-label="待你审批的任务"] button').filter({
      hasText: '测试权限请求',
    });
    await pending.waitFor();
    await get('#overview').filter({ hasText: '3,500 tokens' }).waitFor();
    await resize(320, 640);
    await capture('narrow-overview');
    await pending.click();
    await approval.getByText(/npm test/).waitFor();
    assert.equal(await taskId(), pendingId);
    await resize(1024, 700);
    await approval.getByRole('button', { name: '允许本次' }).click();
    assert.match(await finished(), /已批准本次操作/);
    await approval.waitFor({ state: 'hidden' });
    await submit('测试权限请求');
    await approval.getByRole('button', { name: '拒绝' }).click();
    assert.match(await finished(), /已拒绝本次操作/);
    await get('#fresh').click();
    // Clip only the label, keeping the model ID and effort intact across resizes.
    const modelLabel = get('#model > span:first-child');
    for (const [id, direction] of [
      ['GPT-6.3-astra-long-context', 'rtl'],
      ['provider/gemini-4-pro-preview', 'rtl'],
      ['claude-opus-5-5', 'rtl'],
      ['anthropic/Claude-Sonnet-4-6', 'rtl'],
      ['deepseek-v3-reasoner-large', 'ltr'],
    ]) {
      await resize(320, 700);
      await chooseModel(id, { custom: true });
      await closePicker();
      const name = id.split('/').at(-1);
      assert.equal(await modelLabel.textContent(), name);
      for (const attr of ['title', 'aria-label'])
        assert((await get('#model').getAttribute(attr)).includes(name));
      assert.deepEqual(
        await modelLabel.evaluate((el) => [
          el.scrollWidth > el.clientWidth,
          getComputedStyle(el).textOverflow,
          getComputedStyle(el).direction,
          getComputedStyle(el.firstElementChild ?? el).direction,
        ]),
        [true, 'ellipsis', direction, 'ltr'],
      );
      await resize(1024, 700);
      assert(await modelLabel.evaluate((el) => el.scrollWidth <= el.clientWidth));
      assert.equal(await valueOf('#model'), id);
      assert.equal(await effortValue(), 'high');
    }
    await chooseModel('custom-model-id', { custom: true });
    await chooseEffort('high');
    await closePicker();
    assert(await delegate.isEnabled());
    await chooseModel('fixture-mini', { effort: 'low' });
    assert.equal(await persistentMode.count(), 0);
    assert.equal(await swarmMode.count(), 0);
    assert.equal(await speedOption('fast').count(), 0);
    assert.equal(await speedValue(), null);
    assert.deepEqual(await chooseEffort('low'), ['low']);
    await closePicker();
    await chooseModel('fixture-model');
    await closePicker();
    await get('#jobID').fill(original);
    await get('#lookup button').click();
    assert.equal(await taskId(), original);
    assert.equal(await valueOf('#permission'), 'auto');
    assert.equal(await valueOf('#model'), 'fixture-model');
    assert.equal(await effortValue(), 'low');
    assert.equal(await speedValue(), 'fast');
    await waitOutput('页面截图.webp');
    assert.equal(await finished(), first);

    await tab('terminal');
    await page.waitForURL(url + '/devices/mac-a/terminal');
    await resize(320, 568);
    await get('#rail').waitFor({ state: 'hidden' });
    await fits('#newShell', '#target', '#renameDevice');
    await get('#renameDevice').click();
    await fits('#deviceAlias', '#saveDeviceAlias');
    await capture('rename');
    await get('#resetDeviceAlias').click();
    await get('#saveDeviceAlias').click();
    await get('#target').filter({ hasText: 'mac-a' }).waitFor();
    const dialog = page.getByRole('alertdialog');
    const opened = new Set();
    const shellRow = (id) => get(`#history button[data-id="${id}"]`);
    const screen = (id, ready) => get(`#shellView[data-id="${id}"] #shellScreen[data-ready="${ready}"]`);
    const printed = (text) => get('#shellScreen .xterm-rows').filter({ hasText: text }).waitFor();
    const newShell = async (previous) => {
      await get('#newShell').click();
      const id = await get(
        `#shellView[data-id]:not([data-id=""]):not([data-id="${previous}"])`,
      ).getAttribute('data-id');
      assert.match(id, /^[a-f0-9]{32}$/);
      opened.add(id);
      await screen(id, true).waitFor();
      assert.equal(page.url(), url + '/devices/mac-a/terminal/' + id);
      return id;
    };
    const enter = async (line) => {
      await get('#shellScreen[data-ready="true"] .xterm-helper-textarea').focus();
      await page.keyboard.type(line);
      await page.keyboard.press('Enter');
    };
    const closeShell = async (id) => {
      await get('#closeShell').click();
      await dialog.getByRole('button', { name: '关闭窗口', exact: true }).click();
      await screen(id, false).waitFor();
      opened.delete(id);
    };
    try {
      const a = await newShell();
      // Match expanded output, not the terminal's echo of the keystrokes.
      await enter('tag=first');
      await enter('echo "$tag-live"; sleep 30');
      await printed('first-live');
      await page.keyboard.press('Control+c');
      await enter('echo "$tag-ok"');
      await printed('first-ok');
      await fits('#newShell', '#closeShell', '#historyButton');
      await fillsHeight('#shellView');
      await capture('terminal');
      await page.reload();
      await get('#target[data-value="mac-a"]').waitFor();
      await screen(a, true).waitFor();
      assert.equal(page.url(), url + '/devices/mac-a/terminal/' + a);
      await printed('first-ok');
      await enter('echo "$tag-reload"');
      await printed('first-reload');

      await resize(1024, 700);
      const b = await newShell(a);
      await enter('tag=second');
      await enter('echo "$tag-live"');
      await printed('second-live');
      await shellRow(b).waitFor();
      assert.equal(await get('#history button').count(), 2);
      await capture('terminal-desktop');
      await page.goBack();
      await screen(a, true).waitFor();
      await printed('first-reload');
      await page.goForward();
      await screen(b, true).waitFor();
      await printed('second-live');
      await shellRow(a).click();
      await screen(a, true).waitFor();
      assert.equal(page.url(), url + '/devices/mac-a/terminal/' + a);
      await printed('first-ok');
      await enter('echo "$tag-back"');
      await printed('first-back');
      await get('#closeShell').click();
      await dialog.getByRole('button', { name: '取消' }).click();
      await screen(a, true).waitFor();
      await closeShell(a);

      await get('#jobID').fill(b);
      await get('#lookup button').click();
      await screen(b, true).waitFor();
      assert.equal(page.url(), url + '/devices/mac-a/terminal/' + b);
      await printed('second-live');
      await enter('exit');
      await screen(b, false).waitFor();
      opened.delete(b);
      await get('#jobID').fill(a.slice(0, 7));
      await get('#lookup button').click();
      await screen(a, false).waitFor();
      await printed('first-back');
      await page.reload();
      await screen(a, false).waitFor();
      await printed('first-back');
      await shellRow(b).waitFor();
      assert.equal(await get('#history button').count(), 2);
      assert(await get('#shellScreen .xterm-helper-textarea').evaluate((el) => el.readOnly));
      assert.equal(await get('#closeShell').count(), 0);
      assert.doesNotMatch(await get('#shellScreen .xterm-rows').innerText(), /second-live/);
    } finally {
      // The PTY runners survive page closure, even if an assertion fails.
      if (opened.size) {
        await resize(1024, 700);
        await page.keyboard.press('Escape');
        for (const id of opened) {
          try {
            const close = get(`#shellView[data-id="${id}"] #closeShell:enabled`);
            if (!(await close.isVisible())) await shellRow(id).click({ timeout: 3000 });
            await close.waitFor({ timeout: 2500 });
            await closeShell(id);
          } catch {
            // Try the remaining windows without hiding the original failure.
          }
        }
      }
    }
    await resize(320, 568);

    await tab('files');
    await get('#share').setInputFiles(image('browser.webp'));
    const shared = get('#shared .fileRow').filter({ hasText: 'browser.webp' });
    await shared.waitFor();
    await fits('#refreshFiles', '#shareButton', '#sendFileButton');
    await capture('narrow-files');
    await shared.getByRole('button', { name: '发到电脑', exact: true }).click();
    await get('#temp').getByText('browser.webp', { exact: true }).waitFor();
    const remove = shared.getByRole('button', { name: '移除', exact: true });
    await remove.click();
    await dialog.filter({ hasText: 'browser.webp' }).waitFor();
    await dialog.getByRole('button', { name: '取消' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await remove.click();
    await dialog.getByRole('button', { name: '确认移除' }).click();
    await shared.waitFor({ state: 'detached' });
    await get('#temp').getByText('browser.webp', { exact: true }).waitFor();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      get('#outbox .fileRow')
        .filter({ hasText: 'result.webp' })
        .getByRole('button', { name: '下载' })
        .click(),
    ]);
    assert.deepEqual(await readFile(await download.path()), photo);
    await tab('agent');
    await checkComposer();
    await resize(390, 844);
    await fillsHeight('#agentForm');
    await capture('narrow');

    await select('#target', 'mac-b');
    await page.getByText('交给 mac-b 处理').waitFor();
    await chooseAgent('codex', 'fixture-mini', 'low', 'narrow');
    await checkComposer();
    await submit('检查窄屏布局');
    const narrow = await finished();
    assert(narrow.includes('检查窄屏布局'));
    assert(narrow.includes('[CLI model=fixture-mini effort=low]'));

    await get('#fresh').click();
    await submit('等待追加，先跑基础检查');
    await waitOutput('正在检查文件');
    await get('#delegate[aria-label="追加指令"]').waitFor();
    assert(await get('#agent').isDisabled());
    assert(await get('#model').isDisabled());
    assert.equal(await get('#prompt').evaluate((el) => getComputedStyle(el.parentElement).opacity), '1');
    const codex = await taskId();
    await get('#prompt').fill('请按最新截图调整布局');
    await get('#attachments').setInputFiles(image('最新截图.webp'));
    await capture('narrow-steer');
    await delegate.click();
    const transcript = await finished();
    assert.equal(await taskId(), codex);
    assert(transcript.includes('执行追加指令'));
    assert(transcript.includes('最新截图.webp'));
    assert(transcript.includes('请按最新截图调整布局'));
    assert.equal(transcript.match(/正在检查文件/g)?.length, 1);
    assert(!transcript.includes('PRIVATE_TEST'));

    await get('#fresh').click();
    await chooseHarness('agy');
    assert.deepEqual(await options('#permission'), ['ask', 'sandbox', 'deny']);
    await select('#permission', 'sandbox');
    // The harness switch alone must produce a complete, sendable selection.
    assert.equal(await effortValue(), 'high');
    await openPicker();
    assert.equal(await ultra.count(), 0);
    assert.equal(await picker.locator('[data-speed-option]').count(), 0);
    assert.equal(await swarmMode.getAttribute('aria-pressed'), 'false');
    await swarmMode.click();
    assert.equal(await get('#model').getAttribute('data-swarm'), 'true');
    await checkSelection('fixture-model', 'high');
    await chooseEffort('low');
    assert.equal(await swarmMode.getAttribute('aria-pressed'), 'true');
    await chooseEffort('high');
    await capturePicker('mobile-agy-swarm');
    await closePicker();
    await submit('检查响应式布局');
    await waitOutput('进行中');
    assert.match(await get('#jobMeta').innerText(), /high.*Swarm/);
    const agyQuota = get('[data-quota-agent="agy"]').filter({ hasText: 'Gemini' });
    await agyQuota.waitFor();
    await assertQuotaFits(agyQuota);
    await get('#jobUsage [role=progressbar]').waitFor();
    const agy = await taskId();
    await get('#prompt').fill('请同时检查中等宽度的布局');
    await capture('narrow-agy');
    await delegate.click();
    assert.equal(await finished(), '进行中🌱，已收到补充，完成');
    assert.equal(await taskId(), agy);
    assert.equal(await get('#model').getAttribute('data-swarm'), 'false');

    await get('#fresh').click();
    await chooseHarness('ollama');
    assert.match(await get('#permission').getAttribute('aria-label'), /仅对话/);
    await chooseHarness('gemini');
    assert.deepEqual(await options('#permission'), ['default', 'auto_edit', 'yolo']);
    await chooseModel('fixture-gemini', { custom: true, effort: '' });
    await closePicker();
    await chooseHarness('opencode');
    assert.deepEqual(await options('#permission'), ['default', 'auto']);
    await chooseModel('provider/fixture-model', { custom: true });
    await chooseEffort('medium');
    await closePicker();
    await chooseAgent('claude', 'sonnet', 'high');
    assert.deepEqual(await options('#permission'), [
      'default',
      'auto',
      'acceptEdits',
      'plan',
      'dontAsk',
      'bypassPermissions',
    ]);
    await select('#permission', 'acceptEdits', 'claude-permissions');
    await chooseModel('haiku', { effort: '' });
    await closePicker();
    await chooseModel('claude-haiku-4-5', { custom: true, effort: '' });
    await closePicker();
    await chooseModel('sonnet');
    await chooseEffort('high');
    await closePicker();
    await submit('等待追加，先检查页面布局');
    await waitOutput('正在检查页面');
    await get('#priority').waitFor();
    assert.equal(await valueOf('#priority'), 'next');
    assert.deepEqual(await options('#priority'), ['next', 'now', 'later']);
    await select('#priority', 'later');
    await get('#prompt').fill('再检查窄屏下的侧栏');
    await capture('narrow-claude');
    await delegate.click();
    assert((await finished()).includes('已收到 later 指令'));
    assert(!(await get('#priority').isVisible()));
    // Restarting with a rotated key must reject the old session on reconnect.
    const lastTask = await taskId();
    const rotated = await rotate();
    await get('#loginError').filter({ hasText: '登录已失效，请重新登录' }).waitFor();
    await get('#work').waitFor({ state: 'detached' });
    await get('#rememberMe').check();
    await signIn(rotated);
    await get('#connection').filter({ hasText: '在线' }).waitFor();
    assert.equal(await taskId(), lastTask);
    assert.equal(page.url(), url + '/devices/mac-b/tasks/' + lastTask);
    const persistent = await sessionCookie();
    assert(persistent?.httpOnly && persistent.secure && persistent.sameSite === 'Strict');
    assert(Math.abs(persistent.expires - Date.now() / 1000 - 30 * 86400) < 60);
    assert(temporary.value !== persistent.value);
    assert.deepEqual(await storedKeys(), [true]);
    await resize(1024, 700);
    const second = await context.newPage();
    await second.goto(url);
    await openWorkspace(second);
    await second.locator('#connection').filter({ hasText: '在线' }).waitFor();
    await page.bringToFront();
    await get('#logout').click();
    await second.locator('#accessKey').waitFor();
    await second.close();
    await get('#loginButton:enabled').waitFor();
    await page.waitForURL(url + '/');
    assert(!(await sessionCookie()));
    assert.deepEqual(await storedKeys(), []);
    await page.reload();
    await get('#accessKey').waitFor();
    assert.equal(await get('#accessKey').inputValue(), '');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

// Start from a real, previously unseen link so this cannot pass by relying on
// React state, a cached history list, or a job passed via history.state.
export async function routeChecks({ url, loginKey, call }) {
  const device = 'mac-b';
  const base = url + '/devices/' + device;
  const first = await call('quick_dispatch', {
    device,
    agent: 'codex',
    prompt: '测试任务直达',
    wait_seconds: 10,
  });
  assert.equal(first.state, 'done');
  const firstLink = base + '/tasks/' + first.job_id;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const get = (selector) => page.locator(selector);
    const at = async (address, selector) => {
      await page.waitForURL(address);
      await get(selector).waitFor();
    };
    const checkTask = async (id, text) => {
      await at(base + '/tasks/' + id, `#jobMeta button[title="${id}"]`);
      await get('#output').filter({ hasText: text }).waitFor();
      assert.equal(await get('#target').getAttribute('data-value'), device);
    };
    const response = await page.goto(firstLink);
    assert.equal(response.status(), 200);
    await get('#accessKey').fill(loginKey());
    await get('#loginButton').click();
    await checkTask(first.job_id, '测试任务直达');

    await get('#fresh').click();
    await at(base, '#blank');
    await get('#prompt').fill('测试新任务');
    await page.goBack();
    await checkTask(first.job_id, '测试任务直达');
    await page.goForward();
    await at(base, '#blank');
    assert.equal(await get('#prompt').inputValue(), '测试新任务');
    await get('#delegate').click();
    await get('#delegate[aria-label="继续对话"]').waitFor();
    const second = await get('#jobMeta button').getAttribute('title');
    assert.match(second, /^[a-f0-9]{32}$/);
    assert.notEqual(second, first.job_id);
    await checkTask(second, '测试新任务');
    await page.reload();
    await checkTask(second, '测试新任务');
    await get(`#history button[data-id="${first.job_id}"]`).click();
    await checkTask(first.job_id, '测试任务直达');
    await get('[data-tab="files"]').click();
    await at(base + '/files', '#refreshFiles');
    await page.reload();
    await at(base + '/files', '#refreshFiles');
    await get('#showOverview').click();
    await at(url + '/', '#overview');
    await page.goBack();
    await at(base + '/files', '#refreshFiles');
    await page.goBack();
    await checkTask(first.job_id, '测试任务直达');
    await page.goBack();
    await checkTask(second, '测试新任务');
    await page.goForward();
    await checkTask(first.job_id, '测试任务直达');
    await page.goForward();
    await at(base + '/files', '#refreshFiles');

    const missing = '0'.repeat(32);
    await page.goto(base + '/tasks/' + missing);
    await at(base, '#blank');
    await page.goto(base + '/terminal/' + missing);
    await at(base + '/terminal', '#newShell:enabled');
    assert.equal(await get('#shellScreen').count(), 0);
    await page.goto(url + '/devices/unpaired/files');
    await at(url + '/', '#overview');
    assert.equal((await call('list_jobs', { device })).length, 2);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

// Only fixture harnesses and the registered "verify" command execute here.
export async function crossDeviceChecks({ url, loginKey, call, control, offline }) {
  const browser = await chromium.launch();
  const errors = [];
  try {
    const page = await browser.newPage({
      ignoreHTTPSErrors: true,
      viewport: { width: 1220, height: 800 },
    });
    page.setDefaultTimeout(10000);
    page.on('pageerror', (error) => errors.push(error.message));
    const get = (selector) => page.locator(selector);
    const button = (name, from = page) => from.getByRole('button', { name, exact: true });
    const panel = get('[role="dialog"][aria-describedby="quickPanelDesc"]');
    const prompt = get('#prompt');
    const submit = get('#delegate');
    const tab = (name) => get('[data-tab="' + name + '"]').click();
    const device = async (name) => {
      await get('#fleetRail [data-device="' + name + '"] button')
        .first()
        .click();
      await get('#target[data-value="' + name + '"]').waitFor();
    };
    const pick = async (text, token) => {
      await prompt.fill(text);
      await get('#mentionMenu [data-value="' + token + '"]').click();
      assert.equal(await prompt.inputValue(), token + ' ');
    };
    const afterDispatch = async () => {
      await get('#prompt:placeholder-shown').waitFor();
      assert.equal(await get('#target').getAttribute('data-value'), 'mac-a');
    };
    const rename = async (alias) => {
      await get('#renameDevice').click();
      await get('#deviceAlias').fill(alias);
      await get('#saveDeviceAlias').click();
      await get('#target').filter({ hasText: alias }).waitFor();
      await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
    };
    const listB = () => call('list_jobs', { device: 'mac-b' });
    const lastB = async (title) => {
      const job = (await listB()).find((j) => j.title.includes(title));
      assert(job, 'Missing job ' + title);
      return call('wait_job', { device: 'mac-b', id: job.id, seconds: 6 });
    };
    await page.goto(url);
    await get('#accessKey').fill(loginKey());
    await get('#loginButton').click();
    await openWorkspace(page);
    await get('#target[data-value="mac-a"]').waitFor();
    await get('#agent[data-value="codex"]').waitFor();
    await prompt.fill('草稿 A');
    await get('#attachments').setInputFiles(image('draft.webp'));
    await get('#showOverview').click();
    await openWorkspace(page);
    assert.equal(await prompt.inputValue(), '草稿 A');
    await device('mac-b');
    await rename('书房电脑');
    await prompt.fill('草稿 B');
    await device('mac-a');
    assert.equal(await prompt.inputValue(), '草稿 A');
    await button('移除附件 draft.webp').click();
    await rename('书房电脑');
    await prompt.fill('@书房电脑');
    await get('#mentionBar').filter({ hasText: 'mac-a, mac-b' }).waitFor();
    assert(await submit.isDisabled());
    await prompt.press('Enter');
    assert(!(await prompt.inputValue()).includes('@mac-'));
    await rename('mac-b');
    await prompt.fill('@mac-b');
    await prompt.press('Enter');
    assert.equal(await prompt.inputValue(), '@mac-b ');
    await rename('办公室');
    await pick('@书房', '@mac-b');
    await pick('@mac-b/cod', '@mac-b/codex');
    await get('[data-quota-device="mac-b"][data-quota-agent="codex"]').waitFor();
    await pick('@mac-b:ver', '@mac-b:verify');
    await prompt.fill('@mac-b:unknown ');
    assert(await submit.isDisabled());
    await prompt.fill('@mac-b:verify --extra');
    assert(await submit.isDisabled());
    await prompt.fill('@mac-b:verify ');
    await submit.click();
    await afterDispatch();
    assert.match((await lastB('verify')).output, /build passed/);
    await prompt.fill('请让 @书房电脑 验证');
    await get('#mentionBar[data-mode=reference]').waitFor();
    await button('直达').click();
    await get('#mentionBar[data-mode=direct]').waitFor();
    await button('引用').click();
    await prompt.fill('@mac-b:');
    await prompt.fill('@mac-b:verify');
    await get('#mentionBar[data-mode=reference]').waitFor();
    await prompt.fill('请让@书房电脑 验证');
    await submit.click();
    await get('#output').filter({ hasText: '"device_id":"mac-b"' }).waitFor();
    await get('#jobMeta').filter({ hasText: '完成' }).waitFor();
    assert.equal((await listB()).length, 1);
    const original = await get('#jobMeta button').first().getAttribute('title');
    await get('#permission').click();
    await get('[role=option][data-value=full]').click();
    await prompt.fill('@书房电脑/codex 测试权限请求');
    assert.equal(await get('#permission').getAttribute('data-value'), 'ask');
    await get('#permission').click();
    await get('[role=option][data-value=full]').click();
    await prompt.fill('@mac-a/codex 切换设备');
    await prompt.fill('@书房电脑/codex 测试权限请求');
    assert.equal(await get('#permission').getAttribute('data-value'), 'ask');
    await submit.click();
    await afterDispatch();
    assert.equal(await get('#jobMeta button').first().getAttribute('title'), original);
    assert.equal(await get('#permission').getAttribute('data-value'), 'full');
    const approve = button('去审批');
    await approve.waitFor();
    await get('#fleetRail [data-device=mac-b] button[aria-label*="审批"]').waitFor();
    await approve.click();
    await get('#target[data-value=mac-b]').waitFor();
    await button('拒绝', get('#approval')).click();
    await get('#output').filter({ hasText: '已拒绝本次操作' }).waitFor();
    await get('#fresh').click();
    assert.equal(await prompt.inputValue(), '草稿 B');
    await device('mac-a');
    assert.equal(await get('#jobMeta button').first().getAttribute('title'), original);
    await get('#handoff').click();
    await button('编辑草稿', panel).click();
    const task = panel.getByRole('textbox', { name: '快捷任务内容' });
    await panel.locator('[data-quota-device="mac-b"][data-quota-agent="codex"]').waitFor();
    assert.match(await task.inputValue(), /请让@书房电脑 验证/);
    await button('附带发件箱文件', panel).click();
    await panel.getByText('result.webp', { exact: true }).click();
    await task.fill('接力检查');
    await task.press('Enter');
    await panel.waitFor({ state: 'hidden' });
    assert.match((await lastB('接力检查')).output, /result.webp/);
    await tab('files');
    await get('#sendFile').setInputFiles(image('直转.webp'));
    const temp = get('#temp .fileRow').filter({ hasText: '直转.webp' });
    await button('转发到设备', temp).click();
    await button('只转发到 书房电脑', panel).click();
    await panel.waitFor({ state: 'hidden' });
    const listing = await call('list_files', { device: 'mac-b' });
    assert(listing.temp.some((f) => f.name === '直转.webp'));
    assert.deepEqual(await call('list_library'), []);
    await button('转发到设备', get('#outbox .fileRow').filter({ hasText: 'result.webp' })).click();
    await button('发送到 书房电脑 并派单', panel).click();
    await task.fill('转发并派发');
    await task.press('Enter');
    await panel.waitFor({ state: 'hidden' });
    assert.match((await lastB('转发并派发')).output, /result.webp/);
    await page.keyboard.press('Control+k');
    await button('向 书房电脑 快捷派单', panel).click();
    await panel.locator('#quick-permission').click();
    await get('[role=option][data-value=full]').click();
    await get('#quick-model').click();
    await get('[data-speed-option=fast]').click();
    await get('[data-effort-option=ultra]').click();
    await page.keyboard.press('Escape');
    await button('保存当前组合', panel).click();
    await panel.getByLabel('快捷组合名称').fill('审阅');
    await button('保存', panel).click();
    await get('#quick-model').click();
    await get('[data-speed-option=standard]').click();
    await get('[data-effort-option=low]').click();
    await page.keyboard.press('Escape');
    await panel.getByText('审阅', { exact: true }).click();
    assert.equal(await panel.locator('#quick-permission').getAttribute('data-value'), 'ask');
    await task.fill('快捷派发');
    await task.press('Enter');
    await panel.waitFor({ state: 'hidden' });
    const quick = await lastB('快捷派发');
    assert.equal(quick.status.permission, 'ask');
    assert.equal(quick.status.effort, 'ultra');
    assert.equal(quick.status.speed, 'fast');
    assert.match(quick.output, /effort=ultra\]\n\[serviceTier=priority/);
    await get('[data-tab=files][aria-selected=true]').waitFor();
    await page.keyboard.press('Control+k');
    await button('向 书房电脑 快捷派单', panel).click();
    await get('#quick-agent').click();
    await get('[role=option][data-value=agy]').click();
    await get('#quick-model').click();
    await button('Swarm').click();
    await page.keyboard.press('Escape');
    await button('保存当前组合', panel).click();
    await panel.getByLabel('快捷组合名称').fill('协作');
    await button('保存', panel).click();
    await task.fill('快捷协作');
    await task.press('Enter');
    await panel.waitFor({ state: 'hidden' });
    const swarm = await lastB('快捷协作');
    assert.equal(swarm.status.agent, 'agy');
    assert.equal(swarm.status.swarm, true);
    assert.equal(swarm.status.effort, 'high');
    await page.keyboard.press('Meta+k');
    const search = panel.getByPlaceholder(/搜索设备/);
    await search.fill('mac-b verify');
    await search.press('ArrowDown');
    await search.press('Enter');
    await panel.waitFor({ state: 'hidden' });
    assert.equal((await listB()).filter((j) => j.title === 'verify').length, 2);
    await tab('agent');
    await page.setViewportSize({ width: 320, height: 600 });
    await prompt.fill('@书房电脑 检查窄屏');
    await get('#mentionBar[data-mode=direct]').waitFor();
    await button('协作', get('#mentionBar')).click();
    assert.equal(await get('#model').getAttribute('data-swarm'), 'true');
    await button('审阅', get('#mentionBar')).click();
    assert.equal(await get('#model').getAttribute('data-swarm'), 'false');
    assert.equal(await get('#model').getAttribute('data-speed'), 'fast');
    assert.equal(await get('#model').getAttribute('data-effort'), 'ultra');
    assert.equal(await page.evaluate(() => document.body.scrollWidth), 320);
    await submit.click();
    await afterDispatch();
    const direct = await lastB('检查窄屏');
    assert.equal(direct.status.permission, 'ask');
    assert.equal(direct.status.speed, 'fast');
    assert.equal(direct.status.effort, 'ultra');
    await prompt.fill('@书房电脑 等待设备');
    await get('#mentionBar[data-mode=direct]').waitFor();
    await page.keyboard.press('Control+k');
    await panel.waitFor();
    const bounds = await panel.boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y + bounds.height <= 600);
    await button('向 书房电脑 快捷派单', panel).click();
    const box = await button('派发任务', panel).boundingBox();
    assert(box.x >= 0 && box.x + box.width <= 320 && box.y + box.height <= 600);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    await offline('mac-b');
    await get('#mentionBar').filter({ hasText: '离线' }).waitFor();
    assert(await submit.isDisabled());
    assert.equal((await control.request('devices')).find((d) => d.name === 'mac-b').online, false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

export async function historyChecks({ url, root, loginKey, call }) {
  const browser = await chromium.launch();
  const page = await browser.newPage({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 820 },
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(7000);
  const get = (selector) => page.locator(selector);
  const shot = async (name) => {
    const output = process.env.HUB_TEST_SCREENSHOTS || root;
    await mkdir(output, { recursive: true });
    await page.screenshot({ path: join(output, 'history-' + name + '.png'), animations: 'disabled' });
  };
  const send = async (text) => {
    await get('#prompt').fill(text);
    await get('#delegate').click();
    await get('#jobTitle').filter({ hasText: text }).waitFor();
    await get('#delegate[aria-label="继续对话"]').waitFor();
    const id = await get('#jobMeta button').getAttribute('title');
    return call('read_job', { device: 'mac-a', id });
  };
  try {
    await page.goto(url);
    await get('#accessKey').fill(loginKey());
    await get('#loginButton').click();
    await openWorkspace(page);
    const project = get('#project');
    await project.waitFor();
    const cwd = await project.getAttribute('data-workspace');
    assert(cwd.endsWith('/mac-a'));
    await get('#prompt').fill('默认项目草稿');
    await project.click();
    await get('[data-workspace-discover]').click();
    await get('[data-workspace-discovered] button').first().waitFor();
    await shot('workspaces');
    await get('[data-workspace-input]').fill('missing-project');
    await get('[data-workspace-open]').click();
    await get('[data-workspace-error]').waitFor();
    await get('[data-workspace-input]').fill('other');
    await get('[data-workspace-open]').click();
    await get('#project[data-workspace-default=false]').waitFor();
    assert.equal(await get('#prompt').inputValue(), '');
    // Simulate switching between blank workspaces (same URL) during a slow upload.
    await page.evaluate(() => {
      const original = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        File.prototype.arrayBuffer = original;
        await new Promise((resolve) => {
          window.releaseUpload = resolve;
        });
        return original.call(this);
      };
    });
    await get('#prompt').fill('中途切换目录');
    await get('#attachments').setInputFiles(image('upload.webp'));
    await get('#delegate').click();
    await page.waitForFunction(() => !!window.releaseUpload);
    await project.click();
    await get('[data-workspace-path="' + cwd + '"]').click();
    await get('#project[data-workspace-default=true]').waitFor();
    await page.evaluate(() => window.releaseUpload());
    await page.getByText('任务已切换，本次输入未发送', { exact: true }).waitFor();
    assert.deepEqual(await call('list_jobs', { device: 'mac-a' }), []);
    assert.equal(await get('#prompt').inputValue(), '默认项目草稿');
    await project.click();
    await get('[data-workspace-path="' + cwd + '/other"]').click();
    await get('#project[data-workspace-default=false]').waitFor();
    assert.equal(await get('#prompt').inputValue(), '中途切换目录');
    await page.getByRole('button', { name: '移除附件 upload.webp' }).click();
    const first = await send('原生续聊检查');
    assert.equal(first.status.workspace, cwd + '/other');
    assert(first.result.includes(cwd + '/other'));
    const next = await send('第二轮内容');
    assert.equal(next.status.parent, first.status.id);
    assert.equal(next.status.workspace, cwd + '/other');
    await get('[data-hub-thread]').filter({ hasText: '原生续聊检查' }).waitFor();
    assert.doesNotMatch(await get('#output').innerText(), /原生续聊检查/);
    const here = page.url();
    await page.reload();
    await get('#project[data-workspace-default=false]').waitFor();
    await get('[data-hub-thread]').filter({ hasText: '原生续聊检查' }).waitFor();
    assert.equal(page.url(), here);
    await get('[data-history-mode=conversations]').click();
    await get('[data-source=hub]').click();
    await get('[data-conversation-search]').fill('第二轮');
    await get('[data-history-source=hub]').filter({ hasText: '2 轮' }).waitFor();
    await shot('hub');
    await project.click();
    await get('[data-workspace-path]').filter({ hasText: 'mac-a' }).first().click();
    await get('#project[data-workspace-default=true]').waitFor();
    assert.equal(await get('#prompt').inputValue(), '');
    await get('[data-source=codex]').click();
    await get('[data-conversation-id=native-codex]').click();
    await get('[data-conversation-thread=native]').filter({ hasText: '原生检查已完成' }).waitFor();
    assert(!page.url().includes('native-codex'));
    assert.doesNotMatch(await page.locator('body').innerText(), /PRIVATE/);
    await shot('codex');
    const native = await send('原生续聊检查');
    assert.equal(native.status.session, 'native-codex');
    assert.equal(native.status.permission, 'read-only');
    assert.equal(native.result, 'native-codex ' + cwd + ' read-only');
    await page.setViewportSize({ width: 320, height: 600 });
    await get('#historyButton').click();
    await get('[data-source=agy]').click();
    await get('[data-conversation-id=fixture-acp-session]').waitFor();
    await shot('narrow-rail');
    await get('[data-conversation-id=fixture-acp-session]').click();
    await get('[data-conversation-thread=native]').filter({ hasText: 'old history' }).waitFor();
    assert.equal(await get('#agent').getAttribute('data-value'), 'agy');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    await shot('narrow-agy');
    const resumed = await send('继续原生协作');
    assert.equal(resumed.status.session, 'fixture-acp-session');
    assert.equal(resumed.status.native_session, 'fixture-acp-session');
    assert.deepEqual(errors, []);
  } catch (error) {
    await shot('failure');
    throw error;
  } finally {
    await browser.close();
  }
}

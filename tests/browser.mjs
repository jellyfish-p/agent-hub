import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';

const photo = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const image = (name) => ({ name, mimeType: 'image/webp', buffer: photo });

/** Exercise the embedded production bundle against paired test clients on loopback. */
export async function browserChecks(url, profile, root) {
  await mkdir(root, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      ignoreHTTPSErrors: true,
      viewport: { width: 1340, height: 830 },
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
    const select = async (selector, value) => {
      await get(selector).click();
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
    const chooseAgent = async (agent, model, effort) => {
      await select('#agent', agent);
      await select('#model', model);
      await select('#effort', effort);
    };
    const waitOutput = (hasText) => output.filter({ hasText }).waitFor();
    // The first output may arrive while the same turn is still running.
    // Wait explicitly for the final state before checking the complete transcript.
    const finished = async () => {
      await delegate.filter({ hasText: '继续对话' }).waitFor();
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
      await get('[data-sonner-toast]').first().waitFor({ state: 'hidden' });
      await fits();
      await page.screenshot({ path: join(root, name + '.png'), animations: 'disabled' });
    };

    await page.goto(url);
    await get('#profile').waitFor({ state: 'attached' });
    await capture('login');
    for (const [width, height] of [
      [768, 700],
      [320, 568],
    ]) {
      await resize(width, height);
      await fits('#profileButton');
    }
    await capture('narrow-login');
    const [picker] = await Promise.all([
      page.waitForEvent('filechooser'),
      get('#profileButton').click(),
    ]);
    await picker.setFiles({
      name: 'invalid.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{"url":"wss://example.org/ws"}'),
    });
    await get('#loginError').filter({ hasText: '请选择本服务签发的 Web 配对文件' }).waitFor();
    await fits('#profileButton');
    await resize(1340, 830);
    await get('#profile').setInputFiles(profile);
    await select('#target', 'mac-a');
    await chooseAgent('codex', 'fixture-model', 'high');
    await submit('检查这个界面', '页面截图.webp');
    const first = await finished();
    assert(first.includes('页面截图.webp'));
    assert(first.includes('[CLI model=fixture-model effort=high]'));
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
    await select('#model', '@@custom@@');
    const custom = get('#customModel');
    await custom.fill('custom-model-id');
    assert(await delegate.isEnabled());
    await select('#model', 'fixture-mini');
    await custom.waitFor({ state: 'hidden' });
    assert.notEqual(await valueOf('#effort'), 'high');
    assert.deepEqual(await options('#effort'), ['', 'low']);
    await get('#jobID').fill(original);
    await get('#lookup button').click();
    assert.equal(await taskId(), original);
    assert.equal(await valueOf('#model'), 'fixture-model');
    assert.equal(await valueOf('#effort'), 'high');
    await waitOutput('页面截图.webp');
    assert.equal(await finished(), first);

    await tab('terminal');
    await resize(320, 568);
    await get('#rail').waitFor({ state: 'hidden' });
    await fits('#command', '#launch');
    await select('#command', 'verify');
    await get('#launch').click();
    await waitOutput('build passed');
    await fillsHeight('#terminalForm');
    await capture('terminal');

    await tab('files');
    await get('#share').setInputFiles(image('browser.webp'));
    const shared = get('#shared .fileRow').filter({ hasText: 'browser.webp' });
    await shared.waitFor();
    await fits('#refreshFiles', '#shareButton', '#sendFileButton');
    await capture('narrow-files');
    await shared.getByRole('button', { name: '发到电脑', exact: true }).click();
    await get('#temp').getByText('browser.webp', { exact: true }).waitFor();
    const remove = shared.getByRole('button', { name: '移除', exact: true });
    const dialog = page.getByRole('alertdialog');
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
    await fits('#agent', '#model', '#effort', '#prompt', '#delegate');
    await resize(390, 844);
    await fillsHeight('#agentForm');
    await capture('narrow');

    await select('#target', 'mac-b');
    await page.getByText('交给 mac-b 处理').waitFor();
    await chooseAgent('codex', 'fixture-mini', 'low');
    await submit('检查窄屏布局');
    const narrow = await finished();
    assert(narrow.includes('检查窄屏布局'));
    assert(narrow.includes('[CLI model=fixture-mini effort=low]'));

    await get('#fresh').click();
    await submit('等待追加，先跑基础检查');
    await waitOutput('正在检查文件');
    await delegate.filter({ hasText: '追加指令' }).waitFor();
    assert(await get('#model').isDisabled());
    assert(await get('#effort').isDisabled());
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
    await chooseAgent('agy', 'fixture-model', 'high');
    assert.deepEqual(await options('#effort'), ['', 'low', 'high']);
    await submit('检查响应式布局');
    await waitOutput('进行中');
    const agy = await taskId();
    await get('#prompt').fill('请同时检查中等宽度的布局');
    await capture('narrow-agy');
    await delegate.click();
    assert.equal(await finished(), '进行中🌱，已收到补充，完成');
    assert.equal(await taskId(), agy);

    await get('#fresh').click();
    await chooseAgent('claude', 'sonnet', 'high');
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
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

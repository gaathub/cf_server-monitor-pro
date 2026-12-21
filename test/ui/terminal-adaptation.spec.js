import { test, expect } from '@playwright/test';
import { terminalFixture } from './terminal-fixture.js';
import { mkdirSync } from 'node:fs';
mkdirSync('artifacts/ui-verified', { recursive: true });
const subscription = 'https://sub.example/api/' + 'long'.repeat(55) + '?token=AbC%2F%3D&case=UPPER#fragment';
for (const width of [1440, 768, 390]) {
  test.describe('新终端适配 ' + width, () => {
    test.use({ viewport: { width, height: 940 }, hasTouch: width === 390 });
    test('复制面板只展示输出，软换行保留URL原文，选区复制不自动访问', async ({ page }) => {
      const errors = [], visits = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('request', r => { if (r.url().startsWith('https://sub.example')) visits.push(r.url()); });
      // 只替换系统剪贴板，实际 xterm、缓冲区、点击和原文提取仍由真实浏览器执行。
      await page.addInitScript(() => {
        window.copied = [];
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: text => { window.copied.push(text); return Promise.resolve(); } } });
      });
      await terminalFixture(page, '\r\n订阅：' + subscription + '\r\n  缩进内容\r\n');
      await page.goto('/admin/terminal?node=hk-edge');
      await expect(page.locator('#meta')).toContainText('已连接');
      await page.getByRole('button', { name: '复制输出', exact: true }).click();
      await expect(page.locator('#output-text')).toHaveValue(new RegExp('token=AbC%2F%3D&case=UPPER#fragment'));
      await expect(page.locator('#output-links')).toHaveCount(0);
      await expect(page.locator('#output-modal a')).toHaveCount(0);
      await page.locator('#output-text').evaluate(el => { const start=el.value.indexOf('token='); el.setSelectionRange(start,start+6); });
      await page.getByRole('button', { name: '复制选区', exact: true }).click();
      expect(await page.evaluate(() => window.copied.at(-1))).toBe('token=');
      expect(await page.locator('#output-text').getAttribute('wrap')).toBe('soft');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await page.screenshot({ path: 'artifacts/ui-verified/links-' + width + '.png' });
      expect(visits).toEqual([]); expect(errors).toEqual([]);
    });
    test('更多菜单操作后关闭，点击输入框、终端和键盘移出时关闭', async ({ page }) => {
      await terminalFixture(page);
      await page.goto('/admin/terminal?node=hk-edge');
      await expect(page.locator('#meta')).toContainText('已连接');
      const more = page.locator('.terminal-more');
      await more.locator('summary').click();
      await expect(more).toHaveAttribute('open', '');
      await page.getByRole('button', { name: '清屏', exact: true }).click();
      await expect(more).not.toHaveAttribute('open');
      await more.locator('summary').click();
      await page.locator('#cmd').click();
      await expect(more).not.toHaveAttribute('open');
      await more.locator('summary').click();
      await page.locator('.xterm-screen').click();
      await expect(more).not.toHaveAttribute('open');
      await more.locator('summary').click();
      await page.locator('#cmd').focus();
      await expect(more).not.toHaveAttribute('open');
      await more.locator('summary').click();
      await page.keyboard.press('Escape');
      await expect(more).not.toHaveAttribute('open');
      await page.screenshot({ path: 'artifacts/ui-verified/menu-' + width + '.png' });
    });
    if (width !== 390) test('电脑鼠标拖选输出后松开左键自动复制，右键不覆盖剪贴板', async ({ page }) => {
      await page.addInitScript(() => {
        window.copied = [];
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: text => { window.copied.push(text); return Promise.resolve(); } } });
      });
      await terminalFixture(page);
      await page.goto('/admin/terminal?node=hk-edge');
      await expect(page.locator('#meta')).toContainText('已连接');
      await expect(page.locator('.xterm-rows')).toContainText('uname');
      const screen = await page.locator('.xterm-screen').boundingBox();
      const row = await page.locator('.xterm-rows > div').first().boundingBox();
      const x = screen.x + 2;
      await page.mouse.move(x, row.y + row.height / 2);
      await page.mouse.down();
      await page.mouse.move(x + 110, row.y + row.height / 2, { steps: 12 });
      expect(await page.evaluate(() => window.copied)).toEqual([]);
      await page.mouse.up();
      await expect.poll(() => page.evaluate(() => window.copied.length)).toBe(1);
      const selection = await page.locator('.xterm-selection').innerHTML();
      expect(selection).not.toBe('');
      expect(await page.evaluate(() => window.copied[0])).toMatch(/root@hk-edge/);
      await page.mouse.click(x, row.y + row.height / 2, { button: 'right' });
      expect(await page.evaluate(() => window.copied.length)).toBe(1);
      await page.screenshot({ path: 'artifacts/ui-verified/selection-' + width + '.png' });
    });
    test('键盘可视区缩小并偏移时输出和发送仍在可见窗口内，关闭后恢复', async ({ page }) => {
      await terminalFixture(page);
      await page.goto('/admin/terminal?node=hk-edge');
      await expect(page.locator('#meta')).toContainText('已连接');
      // 仅模拟 VisualViewport 事件；不冒充真实 iOS 输入法验收。
      await page.evaluate(() => {
        Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 430 });
        Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, value: 110 });
        window.visualViewport.dispatchEvent(new Event('resize'));
        document.getElementById('cmd').focus({ preventScroll: true });
      });
      await expect(page.locator('#app')).toHaveClass(/keyboard-open/);
      const send = await page.locator('#btn-send').boundingBox();
      const terminal = await page.locator('#term').boundingBox();
      expect(send.x).toBeGreaterThanOrEqual(0);
      expect(send.x + send.width).toBeLessThanOrEqual(width + 1);
      expect(send.y + send.height).toBeLessThanOrEqual(541);
      await expect.poll(async () => {
        const screen = await page.locator('.xterm-screen').boundingBox();
        return screen.y + screen.height;
      }).toBeLessThanOrEqual(send.y);
      expect(terminal.height).toBeGreaterThan(80);
      await page.screenshot({ path: 'artifacts/ui-verified/keyboard-' + width + '.png' });
      await page.evaluate(() => { delete window.visualViewport.height; delete window.visualViewport.offsetTop; window.visualViewport.dispatchEvent(new Event('resize')); });
      await expect(page.locator('#app')).not.toHaveClass(/keyboard-open/);
    });
  });
}

import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const screenshots = 'artifacts/ui-verified';
mkdirSync(screenshots, { recursive: true });

async function noOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

// 只有终端外部 Agent 用可控协议替身；页面、xterm 和其它 Worker 路由均实际运行。
async function terminalFixture(page) {
  await page.route('**/api/term/session', route => route.fulfill({ json: { session_id: 'ui-session', ws_url: 'ws://127.0.0.1:8787/api/term/ws?fixture=1' } }));
  await page.route('**/api/term/close', route => route.fulfill({ json: { ok: true } }));
  await page.routeWebSocket('**/api/term/ws?fixture=1', ws => {
    let sent = false;
    ws.onMessage(message => {
      if (typeof message !== 'string') return;
      const data = JSON.parse(message);
      if (data.type === 'ping') ws.send(JSON.stringify({ type: 'pong', agent: true }));
      if (data.type === 'resume' && !sent) {
        sent = true;
        ws.send(JSON.stringify({ type: 'ready' }));
        const text = '\x1b[32mroot@hk-edge\x1b[0m:~# uname -a\r\nLinux hk-edge 6.8.0 x86_64 GNU/Linux\r\n\r\nroot@hk-edge:~# echo "中文输出可以复制"\r\n中文输出可以复制\r\nroot@hk-edge:~# ';
        const bytes = Buffer.from(text);
        const frame = Buffer.alloc(bytes.length + 4);
        frame.writeUInt32BE(1); bytes.copy(frame, 4); ws.send(frame);
      }
    });
  });
}

for (const width of [1440, 768, 390]) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 940 }, hasTouch: width === 390 });

    test('监控概览：组合筛选、自动刷新、表格和详情入口', async ({ page }) => {
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.goto('/');
      await expect(page.locator('#results-meta')).toContainText('6 个节点');
      await noOverflow(page);
      await page.screenshot({ path: `${screenshots}/overview-${width}.png`, fullPage: true });
      await page.locator('#asset-details summary').click();
      await page.getByLabel('查找节点').fill('新加坡');
      await expect(page.locator('.vps-card:visible')).toHaveCount(2);
      await page.getByLabel('在线状态').selectOption('offline');
      await expect(page.locator('.vps-card:visible')).toHaveCount(1);
      // 等待真实的定时页面刷新，确认用户筛选没有被 DOM 更新丢掉。
      await page.waitForResponse(res => res.url().includes('ajax=1'));
      await expect(page.locator('.vps-card:visible')).toHaveCount(1);
      await expect(page.locator('#asset-details')).toHaveAttribute('open', '');
      await page.getByLabel('查找节点').fill('不存在的节点');
      await expect(page.locator('#filter-empty')).toBeVisible();
      await page.getByRole('button', { name: '清除筛选' }).click();
      await expect(page.locator('.vps-card:visible')).toHaveCount(6);
      await page.getByRole('button', { name: '表格', exact: true }).click();
      await expect(page.locator('#view-table')).toBeVisible();
      await noOverflow(page);
      await page.getByRole('button', { name: '卡片', exact: true }).click();
      await page.locator('.vps-card').first().click();
      await expect(page).toHaveURL(/\?id=hk-edge/);
      expect(errors).toEqual([]);
    });

    test('后台：节点优先、设置深链接、编辑弹窗和移动布局', async ({ page }) => {
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.goto('/admin');
      await expect(page.locator('#nodes')).toBeVisible();
      await expect(page.locator('#settings')).not.toHaveAttribute('open', '');
      await noOverflow(page);
      await page.screenshot({ path: `${screenshots}/admin-${width}.png`, fullPage: true });
      await page.getByLabel('查找已配置节点').fill('东京');
      await expect(page.locator('.node-table tbody tr:visible')).toHaveCount(1);
      await page.getByLabel('查找已配置节点').fill('');
      await page.getByRole('button', { name: '编辑信息' }).first().click();
      await expect(page.locator('#editModal')).toBeVisible();
      await expect(page.locator('#editName')).toHaveValue('香港 · 边缘网关');
      await noOverflow(page);
      await page.keyboard.press('Escape');
      await expect(page.locator('#editModal')).not.toBeVisible();
      await page.getByRole('link', { name: '系统设置', exact: true }).click();
      await expect(page.locator('#settings')).toHaveAttribute('open', '');
      await expect(page.locator('#cfg_report_interval')).toBeVisible();
      await noOverflow(page);
      await page.screenshot({ path: `${screenshots}/settings-${width}.png`, fullPage: true });
      expect(errors).toEqual([]);
    });

    test('详情：真实 Chart.js 图表、刷新失败反馈和窄屏布局', async ({ page }) => {
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await page.goto('/?id=hk-edge');
      await expect(page.locator('#chart-status')).toContainText('已更新');
      expect(await page.evaluate(() => Object.keys(Chart.instances).length)).toBe(6);
      await noOverflow(page);
      await page.screenshot({ path: `${screenshots}/detail-${width}.png`, fullPage: true });
      await page.route('**/api/server?*', route => route.fulfill({ status: 503, body: '{}' }));
      await page.getByRole('button', { name: '刷新数据' }).click();
      await expect(page.locator('#chart-status')).toContainText('已保留上次数据');
      expect(errors).toEqual([]);
    });

    test('终端：真实输出快照、复制选区、复制全部和权限失败回退', async ({ page, context }) => {
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await terminalFixture(page);
      await page.goto('/admin/terminal?node=hk-edge');
      await expect(page.locator('#meta')).toContainText('已连接');
      await expect(page.locator('.xterm-screen')).toBeVisible();
      await noOverflow(page);
      await page.screenshot({ path: `${screenshots}/terminal-${width}.png`, fullPage: true });
      await page.getByRole('button', { name: '复制输出', exact: true }).click();
      await expect(page.locator('#output-text')).toHaveValue(/中文输出可以复制/);
      const text = await page.locator('#output-text').inputValue();
      expect(text).not.toContain('\x1b');
      await page.getByRole('button', { name: '复制全部', exact: true }).click();
      // Windows 剪贴板将 LF 标准化为 CRLF，文字及逻辑换行仍须完全一致。
      expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toBe(text);
      await page.locator('#output-text').evaluate(el => {
        const start = el.value.indexOf('Linux hk-edge');
        el.focus(); el.setSelectionRange(start, start + 13);
      });
      await page.getByRole('button', { name: '复制选区', exact: true }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Linux hk-edge');
      await noOverflow(page);
      await page.screenshot({ path: `${screenshots}/copy-output-${width}.png`, fullPage: true });
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } });
        document.execCommand = () => false;
      });
      await page.getByRole('button', { name: '复制全部', exact: true }).click();
      await expect(page.locator('#output-status')).toContainText('长按后选择系统');
      await page.keyboard.press('Escape');
      await expect(page.locator('#output-modal')).not.toBeVisible();
      await expect(page.locator('#btn-copy-output')).toBeFocused();
      expect(errors).toEqual([]);
    });
  });
}

test('后台真实新增和编辑、保存失败保留输入、设置保存', async ({ page, request }) => {
  let createdId;
  try {
    await page.goto('/admin');
    await page.locator('#newName').fill('UI回归测试节点');
    await page.locator('#btn-add-server').click();
    const row = page.locator('.node-table tr').filter({ hasText: 'UI回归测试节点' });
    await expect(row).toHaveCount(1);
    createdId = (await row.locator('input[readonly]').getAttribute('id')).slice(4);
    await row.getByRole('button', { name: '编辑信息' }).click();
    await page.locator('#editName').fill('UI回归测试已编辑');
    await page.route('**/admin/api', route => route.fulfill({ status: 503, json: { error: '测试：服务暂时不可用' } }));
    await page.locator('#btn-save-edit').click();
    await expect(page.locator('#edit-feedback')).toContainText('服务暂时不可用');
    await expect(page.locator('#editName')).toHaveValue('UI回归测试已编辑');
    await expect(page.locator('#btn-save-edit')).toBeEnabled();
    await page.unroute('**/admin/api');
    await page.locator('#btn-save-edit').click();
    await expect(page.locator('.node-table')).toContainText('UI回归测试已编辑');
    await page.goto('/admin#settings');
    await page.locator('#btn-save-settings').click();
    await expect(page).toHaveURL(/#settings$/);
    await expect(page.locator('#cfg_theme')).toHaveValue('theme1');
  } finally {
    if (createdId) await request.post('/admin/api', { data: { action: 'delete', id: createdId } });
  }
});

test('深色主题、缩小到 375px 和减少动态效果', async ({ page, request }) => {
  try {
    await request.post('/admin/api', { data: { action: 'save_settings', settings: { theme: 'theme2' } } });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const width of [1440, 768, 390, 375]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [name, path] of [['overview', '/'], ['settings', '/admin#settings'], ['detail', '/?id=hk-edge']]) {
        await page.goto(path);
        await noOverflow(page);
        await page.screenshot({ path: `${screenshots}/dark-${name}-${width}.png`, fullPage: name !== 'settings' });
      }
    }
  } finally {
    await request.post('/admin/api', { data: { action: 'save_settings', settings: { theme: 'theme1' } } });
  }
});

test('地图数据失败可重试且不阻断卡片视图', async ({ page }) => {
  await page.goto('/');
  await page.route('**/countries.geo.json', route => route.fulfill({ status: 503, body: '' }));
  await page.getByRole('button', { name: '地图', exact: true }).click();
  await expect(page.locator('#map-status')).toContainText('地图加载失败');
  await page.unroute('**/countries.geo.json');
  await page.getByRole('button', { name: '重新加载地图' }).click();
  await expect(page.locator('#map-status')).toContainText('地区分布', { timeout: 25_000 });
  await expect(page.locator('.leaflet-overlay-pane svg path').first()).toBeVisible();
  await page.getByRole('button', { name: '卡片', exact: true }).click();
  await expect(page.locator('.vps-card:visible')).toHaveCount(6);
});

import { test, expect } from '@playwright/test';

for (const width of [1440, 768, 390]) {
  test('安装入口无需选择系统，展示两种终端命令 ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 940 });
    await page.addInitScript(() => {
      window.copied = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: text => { window.copied.push(text); return Promise.resolve(); } } });
    });
    await page.goto('/admin');
    await expect(page.locator('#newOs')).toHaveCount(0);
    await page.getByRole('button', { name: '安装探针', exact: true }).first().click();
    await expect(page.locator('#installModal')).toBeVisible();
    await expect(page.locator('#install-linux')).not.toHaveValue('');
    await expect(page.locator('#install-windows')).toHaveValue(/install.ps1/);
    await page.getByRole('button', { name: '复制 Windows 命令', exact: true }).click();
    expect(await page.evaluate(() => window.copied.at(-1))).toContain('/install.ps1');
    await expect(page.locator('#install-feedback')).toContainText('命令已复制');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: 'artifacts/ui-verified/install-' + width + '.png', fullPage: true });
    await page.keyboard.press('Escape');
    await expect(page.locator('#installModal')).not.toBeVisible();
    await page.getByRole('button', { name: '编辑信息', exact: true }).first().click();
    await expect(page.locator('#editOs')).toHaveCount(0);
  });
}

test('节点首次等待识别，已认证上报自动切换环境，编辑不覆盖环境', async ({ page, request }) => {
  let id;
  try {
    await page.goto('/admin');
    await page.locator('#newName').fill('自动识别回归节点');
    await page.locator('#btn-add-server').click();
    let row = page.locator('.node-table tbody tr').filter({ hasText: '自动识别回归节点' });
    await expect(row).toContainText('待探针识别');
    id = (await row.locator('input[id^="cmd-"]').getAttribute('id')).slice(4);
    for (const [agent_os, os, scope, label] of [
      ['windows', 'Microsoft Windows Server', 'host', 'Windows'],
      ['linux', 'Ubuntu 24.04', 'host', 'Linux'],
      ['linux', 'Alpine Linux 3.22', 'container', '容器'],
    ]) {
      const metrics = { agent_os, os, metrics_scope: scope, cpu: '1', ram: '2', disk: '3', load: '0', uptime: '1 days', net_rx: '0', net_tx: '0' };
      const rejected = await request.post('/update', { data: { id, secret: 'invalid-test-secret', metrics } });
      expect(rejected.status()).toBe(401);
      const response = await request.post('/update', { data: { id, secret: 'local-ui-preview', metrics, sample_id: crypto.randomUUID(), sample_time: Date.now() } });
      expect(response.ok(), await response.text()).toBe(true);
      await page.reload();
      row = page.locator('.node-table tbody tr').filter({ hasText: '自动识别回归节点' });
      await expect(row.locator('[data-label="系统"]')).toHaveText(label);
      if (agent_os === 'windows') await expect(row.getByRole('button', { name: '终端', exact: true })).toBeDisabled();
      else await expect(row.getByRole('button', { name: '终端', exact: true })).toBeEnabled();
    }
    await row.getByRole('button', { name: '编辑信息', exact: true }).click();
    await page.locator('#btn-save-edit').click();
    await expect(page.locator('.node-table tbody tr').filter({ hasText: '自动识别回归节点' }).locator('[data-label="系统"]')).toHaveText('容器');
  } finally {
    if (id) await request.post('/admin/api', { data: { action: 'delete', id } });
  }
});

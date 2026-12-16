import assert from 'node:assert/strict';
import { chromium } from 'playwright';

export async function browserSmoke(base, account) {
  const browser = await chromium.launch({ channel: process.env.WEACON_BROWSER_CHANNEL || undefined });
  try {
    for (const [theme, width, height] of [['light', 1440, 900], ['dark', 390, 844]]) {
      const page = await browser.newPage({ colorScheme: theme, viewport: { width, height } });
      page.setDefaultTimeout(15_000);
      const errors = [];
      await page.addInitScript(value => localStorage.setItem('weacon-theme', value), theme);
      page.on('pageerror', error => errors.push(error.message.slice(0, 150)));
      page.on('response', response => {
        if (response.status() >= 500) errors.push(response.status() + ' ' + new URL(response.url()).pathname);
      });
      // Self-hosted login and device listings must work without any third-party requests.
      await page.route('**/*', route => {
        const target = new URL(route.request().url());
        if (target.origin === new URL(base).origin) return route.continue();
        errors.push('Unexpected browser request to ' + target.origin);
        return route.abort();
      });
      await page.goto(base + '/devbox?add=1');
      await page.locator('html[data-theme="' + theme + '"]').waitFor();
      await page.locator('input[type=email]').fill(account.email);
      await page.locator('input[type=password]').fill(account.password);
      const loaded = page.waitForResponse(r => r.url() === base + '/api/agents' && r.request().method() === 'GET');
      await page.locator('button[type=submit]').click();
      assert.equal((await loaded).status(), 200);
      await page.waitForURL(url => url.href.startsWith(base + '/devbox'));
      const modal = page.getByRole('dialog', { name: '新增机器' });
      await modal.waitFor();
      await modal.getByText('pnpm run cli start', { exact: false }).waitFor();
      assert.match(await modal.innerText(), /--ws --prompt-auth/);
      assert.ok(await modal.getByText('••••••••••••••••').isVisible());
      await page.keyboard.press('Escape');
      await modal.waitFor({ state: 'hidden' });
      assert.equal(await page.getByText('机器人配置', { exact: true }).count(), 0);
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
}

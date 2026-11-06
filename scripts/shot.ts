/**
 * Screenshots the running app in headless Chromium with software WebGL, so the 3D world can be
 * checked without a GPU. Usage: pnpm shot [as-user] [out.png] [wait-ms]
 * Uses the Chromium Playwright caches in ~/.cache/ms-playwright, or CHROME_PATH.
 */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

function chromePath(): string {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(homedir(), '.cache', 'ms-playwright');
  const dir = existsSync(cache)
    ? readdirSync(cache)
        .filter((d) => /^chromium-\d+$/.test(d))
        .sort()
        .at(-1)
    : undefined;
  if (!dir) throw new Error('No Chromium found; set CHROME_PATH.');
  return join(cache, dir, 'chrome-linux64', 'chrome');
}

const [as = 'atharv', out = 'shot.png', wait = '4000'] = process.argv.slice(2);
const browser = await chromium.launch({
  executablePath: chromePath(),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
// SHOT_SIZE=1920x1080 and SHOT_THEME=light|dark pick the window size and the system theme.
const [width = 1440, height = 900] = (process.env.SHOT_SIZE ?? '').split('x').map(Number);
const page = await browser.newPage({
  viewport: { width: width || 1440, height: height || 900 },
  colorScheme: process.env.SHOT_THEME === 'light' ? 'light' : 'dark',
});
page.on('pageerror', (e) => console.error('[page error]', e.message));
await page.goto(`${process.env.APP_URL ?? 'http://127.0.0.1:5173'}/?as=${as}`);
await page.waitForTimeout(Number(wait));
await page.screenshot({ path: out });
console.log(`saved ${out}`);
await browser.close();

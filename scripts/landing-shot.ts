/** Screenshots of the landing page (desktop and phone, light and dark) for checking it: SHOT_DIR=… pnpm tsx scripts/landing-shot.ts */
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

const browser = await chromium.launch({
  executablePath: chromePath(),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const out = process.env.SHOT_DIR ?? '.';
for (const [w, h] of [
  [1440, 900],
  [390, 844],
] as const)
  for (const scheme of ['light', 'dark'] as const) {
    const page = await browser.newPage({
      viewport: { width: w, height: h },
      colorScheme: scheme,
      deviceScaleFactor: 1,
    });
    await page.goto('http://localhost:5173/?landing', { waitUntil: 'networkidle' });
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${out}/landing-${w}-${scheme}.png`, fullPage: true });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    console.log(w, scheme, 'horizontal overflow', overflow);
    await page.close();
  }
await browser.close();

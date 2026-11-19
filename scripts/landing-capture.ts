/**
 * Captures the screenshots on the landing page from the real app, running locally with `pnpm dev`:
 * a chat with two people, an agent's answer, memory, and the connect dialog, in light and dark.
 * Saves to apps/web/public/landing/. Run: npx tsx scripts/landing-capture.ts
 */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';

const APP = process.env.APP_URL ?? 'http://localhost:5173';
const OUT = join(import.meta.dirname, '..', 'apps', 'web', 'public', 'landing');
mkdirSync(OUT, { recursive: true });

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
const open = async (
  as: string,
  scheme: 'light' | 'dark',
  view: '3d' | 'map' = '3d',
): Promise<Page> => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: scheme,
  });
  await context.addInitScript((mode) => localStorage.setItem('agentchat.worldMode', mode), view);
  const page = await context.newPage();
  await page.goto(`${APP}/?as=${as}`);
  await page.getByRole('navigation', { name: 'Chats' }).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  return page;
};
const say = async (page: Page, text: string) => {
  const box = page.getByPlaceholder(/Message the room/);
  await box.fill(text);
  await box.press('Escape');
  await box.press('Enter');
  await page.waitForTimeout(900);
};

const only = process.env.ONLY as 'light' | 'dark' | undefined;
// The chat: made once by Atharv, joined by Friend (skipped when only retaking dark shots).
const atharv = only === 'dark' ? (null as unknown as Page) : await open('atharv', 'light');
const friend = only === 'dark' ? (null as unknown as Page) : await open('friend', 'light', 'map');
const CHAT = 'Launch';
const rail = async (page: Page) => {
  await page.mouse.move(700, 450);
  await page.waitForTimeout(300);
  await page.getByRole('navigation', { name: 'Chats' }).hover();
  return page.getByRole('navigation', { name: 'Chats' });
};
if (only !== 'dark') await setup();
async function setup() {
  const welcome = atharv.getByPlaceholder('What are you working on?');
  if (await welcome.count()) {
    await welcome.fill(CHAT);
    await atharv.getByRole('button', { name: 'Create chat' }).click();
  } else {
    await (await rail(atharv)).getByRole('button', { name: 'New chat' }).click();
    await atharv.getByPlaceholder('Name the chat, then Enter').fill(CHAT);
    await atharv.getByPlaceholder('Name the chat, then Enter').press('Enter');
  }
  await atharv.locator('.chattitle').getByText(`# ${CHAT}`).waitFor({ timeout: 20_000 });
  await atharv.waitForTimeout(1500);
  // The starter agents (on Claude, since this computer has it).
  const add = atharv.getByRole('button', { name: /Add these \d agents/ });
  if (await add.count()) await add.click();
  await atharv.waitForTimeout(2500);
  await atharv.getByTitle('Add someone to this chat').click();
  await atharv.getByRole('menuitem', { name: 'Add Friend' }).click();
  await friend.waitForTimeout(3000);
  await (await rail(friend))
    .getByRole('button', { name: `# ${CHAT}`, exact: true })
    .first()
    .click();
  await friend.getByPlaceholder(/Message the room/).waitFor({ timeout: 20_000 });

  await say(
    atharv,
    'We want the pricing page live by Friday. Can we skip the comparison table for now?',
  );
  await say(friend, 'Yes, let’s cut it. I’ll write the SQLite migration this week.');
  await say(atharv, '/decide Ship the pricing page Friday, without the comparison table');
  await say(friend, '/task @friend Write the SQLite migration');
  await say(atharv, '/promise Send Friend the launch deck by Thursday');
  await say(friend, '/question Does Stripe support INR payouts?');
  await say(
    atharv,
    '@helper In two short sentences: what should a pricing page for a developer tool lead with?',
  );
  // Wait for the helper's real answer.
  await atharv.locator('.msg.from-agent').first().waitFor({ timeout: 120_000 });
  await atharv.waitForTimeout(4000);
}

for (const scheme of only ? [only] : (['light', 'dark'] as const)) {
  const page = scheme === 'light' ? atharv : await open('atharv', 'dark');
  if (scheme === 'dark') {
    // A fresh browser opens the chat on its own once its copy has loaded.
    await page.locator('.msg.from-agent').first().waitFor({ timeout: 60_000 });
  }
  await page.mouse.move(900, 600);
  await page.waitForTimeout(5000); // let the office settle
  await page.screenshot({ path: join(OUT, `office-${scheme}.jpg`), type: 'jpeg', quality: 82 });
  await page.getByRole('button', { name: /^Memory/ }).click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, `memory-${scheme}.jpg`), type: 'jpeg', quality: 82 });
  await page.getByRole('button', { name: /^Memory/ }).click();
  await page.locator('button.rail-row.me').click();
  await page.getByRole('menuitem', { name: /Your computers|Connect your computer/ }).click();
  await page
    .getByText(/install\.sh/)
    .first()
    .waitFor({ timeout: 15_000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(OUT, `connect-${scheme}.jpg`), type: 'jpeg', quality: 82 });
  await page.keyboard.press('Escape');
}
await browser.close();
console.log(`saved to ${OUT}`);

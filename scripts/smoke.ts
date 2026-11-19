/**
 * Browser smoke test, as two people at once, on its own throwaway hub, bridge and web app (in a
 * temporary folder, on ports 4199 and 5199), so it never touches your chats. APP_URL=… points
 * it at an app that is already running instead.
 * Atharv adds a fake agent and calls it; Friend sees the reply; the world renders without errors.
 * Run: pnpm smoke   (uses the Chromium Playwright keeps in ~/.cache/ms-playwright, or CHROME_PATH)
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';

const own = !process.env.APP_URL;
const APP = process.env.APP_URL ?? 'http://127.0.0.1:5199';
const stack: ChildProcess[] = [];
const scratch = mkdtempSync(join(tmpdir(), 'agentchat-smoke-'));

function start(cwd: string, args: string[], env: Record<string, string>): void {
  const child = spawn('pnpm', ['exec', ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'ignore',
    detached: true,
  });
  stack.push(child);
}

function stopStack(): void {
  for (const child of stack) {
    try {
      if (child.pid) process.kill(-child.pid);
    } catch {
      // Already gone.
    }
  }
  rmSync(scratch, { recursive: true, force: true });
}

async function waitFor(url: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} did not come up`);
}

if (own) {
  const hub = 'http://127.0.0.1:4199';
  start('apps/hub', ['tsx', 'src/index.ts'], {
    AGENTCHAT_HUB_PORT: '4199',
    AGENTCHAT_HUB_DATA: join(scratch, 'hub'),
  });
  await waitFor(`${hub}/api/session`);
  start('apps/bridge', ['tsx', 'src/cli.ts', 'run'], {
    AGENTCHAT_HUB: hub,
    AGENTCHAT_HOME: join(scratch, 'bridge'),
    AGENTCHAT_DEV_USER: 'atharv',
    AGENTCHAT_SCRIBE_RUNTIME: 'fake',
  });
  start('apps/web', ['vite', '--port', '5199', '--strictPort'], { AGENTCHAT_HUB: hub });
  await waitFor(APP);
}
process.on('exit', stopStack);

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

const errors: string[] = [];
const browser = await chromium.launch({
  executablePath: chromePath(),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
// Atharv's window draws the 3D office; Friend's uses the flat map, because two software-rendered
// 3D windows at once are slow enough here to miss replies.
const open = async (as: string, view: '3d' | 'map'): Promise<Page> => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript((mode) => localStorage.setItem('agentchat.worldMode', mode), view);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${as}: ${e.message}`));
  await page.goto(`${APP}/?as=${as}`);
  // Ready once this browser's own copy has loaded: the chats rail is there.
  await page.getByRole('navigation', { name: 'Chats' }).waitFor({ timeout: 30_000 });
  return page;
};

const atharv = await open('atharv', '3d');
const friend = await open('friend', 'map');
const name = `smoke${Date.now() % 100_000}`;
const CHAT = 'HQ';

const railOf = (page: Page) => page.getByRole('navigation', { name: 'Chats' });
/** Opens the rail the way a person does: the pointer comes in from the world. */
const rail = async (page: Page) => {
  await page.mouse.move(700, 450);
  await page.waitForTimeout(400);
  await railOf(page).hover();
  return railOf(page);
};

// Everything happens in its own chat, so real chats never fill up with test agents.
const smokeChat = async (page: Page, wait = false) => {
  const list = await rail(page);
  // The chats list fills in from this browser's own copy shortly after connecting.
  await page.waitForTimeout(1500);
  const row = list.getByRole('button', { name: `# ${CHAT}`, exact: true }).first();
  if (wait) await row.waitFor({ timeout: 10_000 });
  else if ((await row.count()) === 0) return false;
  // The main chat's typing bar says "Message the room"; a private chat's doesn't.
  for (let i = 0; i < 3; i++) {
    await row.click();
    const ok = await page
      .getByPlaceholder(/Message the room/)
      .waitFor({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) return true;
    await rail(page);
  }
  throw new Error(`${CHAT}'s main chat did not open`);
};
if (!(await smokeChat(atharv))) {
  await (await rail(atharv)).getByRole('button', { name: 'New chat' }).click();
  await atharv.getByPlaceholder('Name the chat, then Enter').fill(CHAT);
  await atharv.getByPlaceholder('Name the chat, then Enter').press('Enter');
  await atharv.locator('.chattitle').getByText(`# ${CHAT}`).waitFor();
  await atharv.getByTitle('Add someone to this chat').click();
  await atharv.getByRole('menuitem', { name: 'Add Friend' }).click();
}
await smokeChat(friend, true);

// Add a fake agent anyone may call, through the real form.
await atharv.getByRole('button', { name: /More: add an agent/ }).click();
await atharv.getByRole('menuitem', { name: 'Add an agent to this chat' }).click();
await atharv.getByRole('button', { name: /Helper/ }).click();
await atharv.getByPlaceholder('planner').fill(name);
await atharv.getByRole('combobox').filter({ hasText: 'Claude' }).selectOption('fake');
await atharv.getByText('Anyone in the room').click();
await atharv.getByRole('button', { name: 'Create agent' }).click();
await atharv.getByText(`added @${name}`).waitFor();

// Call it from Friend's window and see the reply in both.
const box = friend.getByPlaceholder(/Message the room/);
await box.fill(`@${name} hello from the smoke test`);
await box.press('Escape');
await box.press('Enter');
for (const page of [friend, atharv]) {
  await page
    .locator('.msg')
    .getByText('Got it: "@' + name + ' hello from the smoke test"')
    .waitFor({ timeout: 15_000 });
}
// Start a subchat from the rail's + next to the chat; Friend sees it nested in their rail.
await (await rail(atharv)).getByRole('button', { name: `Start a subchat in ${CHAT}` }).click();
await atharv.getByPlaceholder('e.g. Hero section').fill(`${name} notes`);
await atharv.getByRole('button', { name: 'Start subchat', exact: true }).click();
await (await rail(friend)).getByText(`${name} notes`).waitFor({ timeout: 10_000 });

// A private chat with the agent shows in Atharv's rail and never in Friend's.
await (await rail(atharv)).getByRole('button', { name: `@${name}` }).click();
await atharv.getByPlaceholder(`Message ${name} privately`).waitFor();
await (await rail(atharv)).locator('.tree-row.kind-dm', { hasText: name }).waitFor();
await friend.waitForTimeout(500);
if ((await railOf(friend).locator('.tree-row.kind-dm', { hasText: name }).count()) > 0) {
  errors.push('friend: sees Atharv’s private chat in the rail');
}

// Retire the test agent from its card, the way its owner would.
await smokeChat(atharv);
// Back in the main chat, its reply is there to click its name on.
await atharv
  .locator('.msg')
  .getByText(`Got it: "@${name} hello`)
  .first()
  .waitFor({ timeout: 20_000 });
await atharv.locator('.msg button.name', { hasText: name }).first().click();
await atharv.getByRole('button', { name: 'Retire', exact: true }).click();
await atharv.getByRole('button', { name: 'Retire it' }).click();
await atharv.screenshot({ path: 'smoke.png' });
await browser.close();
stopStack();
if (errors.length) {
  console.error('Page errors:\n' + errors.join('\n'));
  process.exit(1);
}
console.log(
  `smoke passed: @${name} answered Friend, a subchat showed in both rails, the private chat only in Atharv's (screenshot: smoke.png)`,
);

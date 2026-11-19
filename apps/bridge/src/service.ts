import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

/**
 * Keeps the runner running in the background and starts it at login: a systemd user unit on
 * Linux, a LaunchAgent on macOS. No sudo; it runs as you.
 */

const LABEL = 'in.agentchat.runner';

export type Service = { kind: 'systemd' | 'launchd' | 'none'; file: string | null; logs: string };

function unitPath(): string {
  return join(homedir(), '.config', 'systemd', 'user', 'agentchat.service');
}

function plistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

export function serviceInfo(home: string): Service {
  if (platform() === 'linux')
    return { kind: 'systemd', file: unitPath(), logs: 'journalctl --user -u agentchat -f' };
  if (platform() === 'darwin')
    return { kind: 'launchd', file: plistPath(), logs: `tail -f ${join(home, 'runner.log')}` };
  return { kind: 'none', file: null, logs: '' };
}

const run = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

/** Installs and starts the service. `command` is the full command line that runs the runner. */
export function installService(
  home: string,
  command: string[],
  env: Record<string, string>,
): Service {
  const info = serviceInfo(home);
  if (info.kind === 'systemd') {
    mkdirSync(join(homedir(), '.config', 'systemd', 'user'), { recursive: true });
    const quote = (s: string) => (/[\s"']/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
    writeFileSync(
      info.file!,
      [
        '[Unit]',
        'Description=Agentchat runner (runs your agents on this computer)',
        'After=network-online.target',
        '',
        '[Service]',
        `ExecStart=${command.map(quote).join(' ')}`,
        ...Object.entries(env).map(([k, v]) => `Environment=${k}=${quote(v)}`),
        'Restart=always',
        'RestartSec=5',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
    );
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', 'agentchat']);
    run('systemctl', ['--user', 'restart', 'agentchat']);
    // Keep running after you log out, where the system allows it.
    run('loginctl', ['enable-linger']);
  } else if (info.kind === 'launchd') {
    mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
    const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    writeFileSync(
      info.file!,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${command.map((c) => `<string>${xml(c)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env)
    .map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(join(home, 'runner.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(home, 'runner.log'))}</string>
</dict></plist>
`,
    );
    run('launchctl', ['unload', info.file!]);
    run('launchctl', ['load', '-w', info.file!]);
  }
  return info;
}

export function removeService(home: string): void {
  const info = serviceInfo(home);
  if (info.kind === 'systemd') {
    run('systemctl', ['--user', 'disable', '--now', 'agentchat']);
    if (existsSync(info.file!)) rmSync(info.file!);
    run('systemctl', ['--user', 'daemon-reload']);
  } else if (info.kind === 'launchd') {
    run('launchctl', ['unload', '-w', info.file!]);
    if (existsSync(info.file!)) rmSync(info.file!);
  }
}

export function serviceRunning(): boolean | null {
  if (platform() === 'linux')
    return run('systemctl', ['--user', 'is-active', '--quiet', 'agentchat']);
  if (platform() === 'darwin') return run('launchctl', ['list', LABEL]);
  return null;
}

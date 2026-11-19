/**
 * Builds the runner into one installable package: dist/agentchat-runner.tgz, which the hub
 * serves to `install.sh`. The Claude and Codex SDKs stay npm dependencies (they ship a binary per
 * platform); everything else is bundled into one file.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = import.meta.dirname;
const out = join(root, 'dist', 'package');
rmSync(join(root, 'dist'), { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
};
const external = ['@anthropic-ai/claude-agent-sdk', '@openai/codex-sdk'];

await build({
  entryPoints: [join(root, 'src', 'cli.ts')],
  outfile: join(out, 'agentchat.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external,
  // Some bundled CommonJS code (libsodium) expects require, __filename and __dirname.
  banner: {
    js: [
      "import { createRequire as __cr } from 'node:module';",
      "import { fileURLToPath as __fu } from 'node:url';",
      "import { dirname as __dn } from 'node:path';",
      'const require = __cr(import.meta.url);',
      'const __filename = __fu(import.meta.url);',
      'const __dirname = __dn(__filename);',
    ].join(' '),
  },
  legalComments: 'none',
});
cpSync(join(root, 'mcp-stdio.mjs'), join(out, 'mcp-stdio.mjs'));
cpSync(join(root, '..', '..', 'packages', 'core', 'templates'), join(out, 'templates'), {
  recursive: true,
});
const version = `0.2.${Math.floor(Date.now() / 1000)}`;
writeFileSync(
  join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: 'agentchat-runner',
      version,
      description:
        'Runs your Agentchat agents on this computer, with your own Claude Code and Codex logins.',
      type: 'module',
      bin: { agentchat: './agentchat.mjs' },
      engines: { node: '>=24' },
      dependencies: Object.fromEntries(external.map((d) => [d, pkg.dependencies[d]!])),
    },
    null,
    2,
  )}\n`,
);
execFileSync('npm', ['pack', '--pack-destination', join(root, 'dist')], {
  cwd: out,
  stdio: 'ignore',
});
renameSync(
  join(root, 'dist', `agentchat-runner-${version}.tgz`),
  join(root, 'dist', 'agentchat-runner.tgz'),
);
console.log(`built dist/agentchat-runner.tgz (${version})`);

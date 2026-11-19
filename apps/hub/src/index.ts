import { config } from './config';
import { createServer } from './server';

const { app } = await createServer({
  dataDir: config.dataDir,
  migrationsDir: config.migrationsDir,
  templatesDir: config.templatesDir,
  dev: config.dev,
  devUsers: config.devUsers,
  auth: { ownerCode: config.ownerCode, publicUrl: config.publicUrl, github: config.github },
  webDir: config.dev ? null : config.webDir,
  runnerTgz: config.runnerTgz,
});
if (!config.dev && !config.ownerCode && !config.github)
  console.warn('[hub] hosted mode: set AGENTCHAT_OWNER_CODE so the first person can join.');

await app.listen({ host: config.host, port: config.port });
console.log(`[hub] listening on http://${config.host}:${config.port} (data: ${config.dataDir})`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    app.close().finally(() => process.exit(0));
  });
}

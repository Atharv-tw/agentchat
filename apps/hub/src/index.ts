import { config } from './config';
import { createServer } from './server';

const { app } = await createServer({
  dataDir: config.dataDir,
  migrationsDir: config.migrationsDir,
  templatesDir: config.templatesDir,
  dev: config.dev,
  devUsers: config.devUsers,
  seedRoom: config.seedRoom,
  scribeRuntime: config.scribeRuntime,
});

await app.listen({ host: config.host, port: config.port });
console.log(`[hub] listening on http://${config.host}:${config.port} (data: ${config.dataDir})`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    app.close().finally(() => process.exit(0));
  });
}

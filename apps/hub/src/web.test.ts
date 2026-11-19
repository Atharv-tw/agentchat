import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from './config';
import { createServer } from './server';

describe('serving the web app', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app'];

  beforeAll(async () => {
    const web = mkdtempSync(join(tmpdir(), 'agentchat-web-'));
    mkdirSync(join(web, 'models'));
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>x</title>');
    writeFileSync(join(web, 'models', 'office.glb'), Buffer.from('glTF-model'));
    ({ app } = await createServer({
      dataDir: mkdtempSync(join(tmpdir(), 'agentchat-webdata-')),
      dbFile: ':memory:',
      migrationsDir: config.migrationsDir,
      templatesDir: config.templatesDir,
      dev: false,
      devUsers: [],
      webDir: web,
      auth: { ownerCode: null, publicUrl: null },
    }));
  });

  afterAll(async () => {
    await app?.close();
  });

  it('answers HEAD for a model, so the app knows to load the 3D office', async () => {
    const res = await app.inject({ method: 'HEAD', url: '/models/office.glb' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('model/gltf-binary');
    expect(res.body).toBe('');
  });

  it('still serves the file and the app page', async () => {
    expect((await app.inject('/models/office.glb')).body).toBe('glTF-model');
    expect((await app.inject('/some/room')).headers['content-type']).toContain('text/html');
  });
});

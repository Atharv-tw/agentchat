/**
 * Copies the hub database safely while the hub runs (SQLite's online backup).
 * Run: pnpm backup   → <data dir>/backups/hub-<timestamp>.db
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config';

const backups = join(config.dataDir, 'backups');
mkdirSync(backups, { recursive: true });
const dest = join(backups, `hub-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
const db = new Database(join(config.dataDir, 'hub.db'), { readonly: true, fileMustExist: true });
await db.backup(dest);
db.close();
console.log(`backed up to ${dest}`);

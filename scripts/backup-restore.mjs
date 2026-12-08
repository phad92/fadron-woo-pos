#!/usr/bin/env node
/**
 * SQLite Backup & Restore Verification CLI (T14 / P2.2)
 *
 * Usage:
 *   node scripts/backup-restore.mjs backup --db apps/desktop/woopos-local.sqlite --dir backups
 *   node scripts/backup-restore.mjs verify --file backups/woopos-backup-....sqlite
 */

import fs from 'node:fs';
import path from 'node:path';
import { openPosDatabase } from '../apps/desktop/dist/local-db/schema.js';
import { createSqliteBackup } from '../apps/desktop/dist/electron/security/sqlite-backup.js';

function parseArgs(argv) {
  const cmd = argv[2];
  const args = { cmd };
  for (let i = 3; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--') && i + 1 < argv.length) args[k.slice(2)] = argv[++i];
  }
  return args;
}

const args = parseArgs(process.argv);

if (args.cmd === 'backup') {
  const dbPath = path.resolve(args.db || 'apps/desktop/woopos-local.sqlite');
  const outDir = path.resolve(args.dir || 'backups');
  const db = openPosDatabase(dbPath);
  const created = createSqliteBackup(db, outDir, 10);
  db.close();
  console.log(`Backup created: ${created}`);
} else if (args.cmd === 'verify') {
  const filePath = path.resolve(args.file || '');
  if (!filePath || !fs.existsSync(filePath)) {
    console.error('Pass --file <backup.sqlite>');
    process.exit(1);
  }
  const db = openPosDatabase(filePath);
  const res = db.prepare('PRAGMA integrity_check;').get();
  const sales = db.prepare('SELECT COUNT(*) AS cnt FROM local_sales').get();
  const pending = db.prepare("SELECT COUNT(*) AS cnt FROM outbox_events WHERE status = 'PENDING'").get();
  db.close();
  console.log(`Integrity: ${res.integrity_check}, Sales: ${sales.cnt}, Pending Outbox: ${pending.cnt}`);
  if (res.integrity_check !== 'ok') process.exit(1);
} else {
  console.error('Usage: backup-restore.mjs <backup|verify> ...');
  process.exit(1);
}

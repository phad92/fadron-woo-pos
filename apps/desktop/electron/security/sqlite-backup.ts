import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Performs an online SQLite WAL backup using VACUUM INTO and prunes old backups.
 */
export function createSqliteBackup(
  db: DatabaseSync,
  backupDir: string,
  retainCount = 10,
): string {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.join(backupDir, `woopos-backup-${stamp}.sqlite`);
  const escaped = destPath.replace(/'/g, "''");

  db.exec(`VACUUM INTO '${escaped}';`);

  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.startsWith('woopos-backup-') && f.endsWith('.sqlite'))
    .sort()
    .reverse();

  for (const old of files.slice(retainCount)) {
    fs.unlinkSync(path.join(backupDir, old));
  }

  return destPath;
}

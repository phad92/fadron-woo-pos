import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const BACKUP_MAGIC = Buffer.from('WOOPOSBAK1', 'ascii');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function deriveBackupKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32);
}

/**
 * Creates a transient SQLite WAL snapshot via VACUUM INTO, encrypts it with
 * AES-256-GCM using a scrypt-derived key, and immediately deletes the temp file
 * so no unencrypted backup remains on the server.
 */
export function createEncryptedSqliteBackupBuffer(
  db: DatabaseSync,
  passphrase: string,
): { fileName: string; buffer: Buffer } {
  if (passphrase.length < 8) {
    throw new RangeError('Backup passphrase must be at least 8 characters.');
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmpPath = path.join(os.tmpdir(), `woopos-tmp-${crypto.randomUUID()}.sqlite`);
  const escaped = tmpPath.replace(/'/g, "''");

  try {
    db.exec(`VACUUM INTO '${escaped}';`);
    const plain = fs.readFileSync(tmpPath);
    const salt = crypto.randomBytes(SALT_BYTES);
    const iv = crypto.randomBytes(IV_BYTES);
    const key = deriveBackupKey(passphrase, salt);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      fileName: `woopos-backup-${stamp}.wooposbak`,
      buffer: Buffer.concat([BACKUP_MAGIC, salt, iv, tag, ciphertext]),
    };
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Decrypts a `.wooposbak` payload created by `createEncryptedSqliteBackupBuffer`.
 */
export function decryptSqliteBackupBuffer(payload: Buffer, passphrase: string): Buffer {
  const minLen = BACKUP_MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES + 1;
  if (payload.length < minLen || !payload.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new RangeError('Invalid WooPOS encrypted backup file.');
  }
  let offset = BACKUP_MAGIC.length;
  const salt = payload.subarray(offset, offset + SALT_BYTES);
  offset += SALT_BYTES;
  const iv = payload.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const tag = payload.subarray(offset, offset + TAG_BYTES);
  offset += TAG_BYTES;
  const ciphertext = payload.subarray(offset);

  const key = deriveBackupKey(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new RangeError('Incorrect passphrase or corrupted backup file.');
  }
}

/**
 * Writes an encrypted `.wooposbak` snapshot to `targetDir` (e.g. Desktop) and
 * prunes older `.wooposbak` files beyond `retainCount`.
 */
export function runPeriodicEncryptedBackup(
  db: DatabaseSync,
  targetDir: string,
  passphrase: string,
  retainCount = 7,
): { fileName: string; filePath: string; sizeBytes: number } {
  fs.mkdirSync(targetDir, { recursive: true });
  const { fileName, buffer } = createEncryptedSqliteBackupBuffer(db, passphrase);
  const filePath = path.join(targetDir, fileName);
  fs.writeFileSync(filePath, buffer);

  const files = fs
    .readdirSync(targetDir)
    .filter((f) => f.startsWith('woopos-backup-') && f.endsWith('.wooposbak'))
    .sort()
    .reverse();

  for (const old of files.slice(Math.max(1, retainCount))) {
    try {
      fs.unlinkSync(path.join(targetDir, old));
    } catch {
      // ignore prune error
    }
  }

  return { fileName, filePath, sizeBytes: buffer.length };
}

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

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import type { PrinterSettings } from './printing/escpos-receipt.js';
import {
  ConfigurableGraEvatClient,
  GraFiscalService,
  HttpGraEvatClient,
  StubGraEvatClient,
  UnconfiguredGraEvatClient,
} from './sync/gra-evat.js';
import { PosController } from './ipc/pos-controller.js';
import { createPosUiServer } from './ui-server.js';
import { ConnectorClient } from './sync/connector-client.js';
import { MonotonicClockGuard } from './security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from './security/offline-auth.js';
import { CatalogueSyncService } from './sync/catalogue-sync.js';
import { OutboxWorker } from './sync/outbox-worker.js';
import { createRuntimeAdapters, loadEnvFiles, resolveRuntimeConfig } from './runtime-config.js';
import { runPeriodicEncryptedBackup } from './security/sqlite-backup.js';
import { createPosLogger } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnvFiles([
  ...(process.env.WOOPOS_ENV_FILE ? [process.env.WOOPOS_ENV_FILE] : []),
  ...(process.env.WOOPOS_DB_PATH ? [path.join(path.dirname(process.env.WOOPOS_DB_PATH), '.env')] : []),
  path.resolve(__dirname, '../../.env'),
  path.resolve(__dirname, '../../../../.env'),
  path.join(process.cwd(), '.env'),
]);
const cfg = resolveRuntimeConfig(process.env);
const dbPath = process.env.WOOPOS_DB_PATH ?? path.resolve(__dirname, '../../woopos-local.sqlite');
const pendingRestorePath = `${dbPath}.pending-restore`;
if (fs.existsSync(pendingRestorePath)) {
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${dbPath}${suffix}`)) {
      fs.unlinkSync(`${dbPath}${suffix}`);
    }
  }
  fs.renameSync(pendingRestorePath, dbPath);
}
const logger = createPosLogger(path.join(path.dirname(dbPath), 'logs'));
const { protector, printer, graClient } = createRuntimeAdapters(cfg);

const uiDir = path.resolve(__dirname, '../../src/ui');

const db = openPosDatabase(dbPath);
const repo = new SqlitePosRepository(db);
const configurableGraClient = new ConfigurableGraEvatClient(graClient);
const graFiscal = new GraFiscalService(db, configurableGraClient);

const defaultPrinterSettings: PrinterSettings = {
  printerName: cfg.printerName,
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: cfg.shopName,
  ...(cfg.shopTin ? { shopTin: cfg.shopTin } : {}),
};

let printerSettings: PrinterSettings = { ...defaultPrinterSettings };
const savedPrinterJson = repo.getSetting('printer_settings');
if (savedPrinterJson) {
  try {
    const parsed = JSON.parse(savedPrinterJson) as Partial<PrinterSettings>;
    printerSettings = { ...defaultPrinterSettings, ...parsed };
  } catch {
    // Keep defaults on malformed saved JSON
  }
}

if (cfg.allowDemoSeeding) {
  if (repo.searchProducts('', 1).length === 0) {
    repo.upsertProducts(
      [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          barcode: '6031234567890',
          name: 'Wood piggy bank',
          priceMinor: 11000,
          taxClass: 'standard',
          manageStock: true,
          stockQuantity: 12,
          status: 'publish',
          updatedAt: new Date().toISOString(),
        },
      ],
      'seed-v1',
    );
  }

  const existingCashiers = db.prepare('SELECT COUNT(*) AS cnt FROM cached_cashiers').get() as { cnt: number };
  if (existingCashiers.cnt === 0) {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
    repo.upsertCashiers(
      [
        {
          id: 'cashier-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 'salt-c1', cfg.hmacSecret),
          salt: 'salt-c1',
          expiresAt: expiresIso,
        },
        {
          id: 'supervisor-1',
          name: 'Kwame Boateng',
          surname: 'Boateng',
          othernames: 'Kwame',
          phone: '0240000002',
          role: 'supervisor',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('9999', 'salt-s1', cfg.hmacSecret),
          salt: 'salt-s1',
          expiresAt: expiresIso,
        },
      ],
      nowIso,
    );
  }
}

const clockGuard = new MonotonicClockGuard(repo, protector);
let activeWpUrl: string | null = repo.getSetting('wp_url')?.trim() || cfg.wpUrl;
let activeHmacSecret: string = cfg.hmacSecret;
const savedEncSecret = repo.getSetting('wp_hmac_secret_enc');
if (savedEncSecret) {
  try {
    activeHmacSecret = protector.unprotect(savedEncSecret);
  } catch {
    // Fall back to runtime env secret if DPAPI unprotect fails
  }
}
const authService = new OfflineAuthService(db, clockGuard, cfg.hmacSecret, {
  getSyncSecret: () => activeHmacSecret,
});

let connector: ConnectorClient | null = null;
let catalogueSync: CatalogueSyncService | null = null;
let outboxWorker: OutboxWorker | null = null;

let activeGraUrl: string | null = repo.getSetting('gra_url')?.trim() || cfg.graUrl;
let activeGraKey: string | null = cfg.graKey;
const savedEncGraKey = repo.getSetting('gra_key_enc');
if (savedEncGraKey) {
  try {
    activeGraKey = protector.unprotect(savedEncGraKey);
  } catch {
    // Fall back to runtime env key if DPAPI unprotect fails
  }
}
if (activeGraUrl && activeGraKey) {
  configurableGraClient.setClient(new HttpGraEvatClient(activeGraUrl, activeGraKey));
}

function rebuildConnector(wpUrl: string | null, hmacSecret: string): void {
  activeWpUrl = wpUrl;
  activeHmacSecret = hmacSecret;
  connector = wpUrl
    ? new ConnectorClient({ baseUrl: wpUrl, terminalId: cfg.terminalId, hmacSecret })
    : null;
  catalogueSync = connector ? new CatalogueSyncService(connector, repo, clockGuard) : null;
  outboxWorker = connector ? new OutboxWorker(db, repo, connector, configurableGraClient) : null;
}

rebuildConnector(activeWpUrl, activeHmacSecret);

const DEFAULT_PERIODIC_BACKUP_DIR = path.join(os.homedir(), 'Desktop', 'WooPOS Backups');

function readPeriodicPassphrase(): string | null {
  const enc = repo.getSetting('periodic_backup_passphrase_enc');
  if (!enc) return null;
  try {
    return protector.unprotect(enc);
  } catch {
    return null;
  }
}

const execFileAsync = promisify(execFile);

async function pickBackupFolder(currentPath?: string): Promise<string | null> {
  const defaultPath = currentPath && fs.existsSync(currentPath) ? currentPath : DEFAULT_PERIODIC_BACKUP_DIR;
  if (process.versions.electron) {
    try {
      const req = createRequire(import.meta.url);
      const { dialog } = req('electron') as {
        dialog: {
          showOpenDialog(opts: Record<string, unknown>): Promise<{ canceled: boolean; filePaths: string[] }>;
        };
      };
      const res = await dialog.showOpenDialog({
        title: 'Select WooPOS Backup Folder',
        defaultPath,
        properties: ['openDirectory', 'createDirectory'],
      });
      return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]!;
    } catch {
      return null;
    }
  }
  const escaped = defaultPath.replace(/'/g, "''");
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
    "$d.Description = 'Select WooPOS Backup Folder';",
    `$d.SelectedPath = '${escaped}';`,
    'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $d.SelectedPath }',
  ].join(' ');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script]);
  const chosen = stdout.trim();
  return chosen || null;
}

function getPeriodicBackupSettingsState() {
  const rawFreq = repo.getSetting('periodic_backup_frequency');
  const frequency: 'off' | 'daily' | 'weekly' =
    rawFreq === 'daily' || rawFreq === 'weekly' ? rawFreq : 'off';
  const retainCount = Math.max(1, Math.min(90, Number(repo.getSetting('periodic_backup_retain') ?? 7) || 7));
  const targetDir = repo.getSetting('periodic_backup_dir')?.trim() || DEFAULT_PERIODIC_BACKUP_DIR;
  const lastBackupAt = repo.getSetting('periodic_backup_last_at') || null;
  return {
    frequency,
    retainCount,
    targetDir,
    hasPassphrase: Boolean(readPeriodicPassphrase()),
    lastBackupAt,
  };
}

function maybeRunPeriodicBackup(): void {
  const s = getPeriodicBackupSettingsState();
  if (s.frequency === 'off') return;
  const passphrase = readPeriodicPassphrase();
  if (!passphrase) return;
  const intervalMs = s.frequency === 'weekly' ? 7 * 24 * 3600 * 1000 : 24 * 3600 * 1000;
  const lastMs = s.lastBackupAt ? Date.parse(s.lastBackupAt) : 0;
  if (Number.isFinite(lastMs) && lastMs > 0 && Date.now() - lastMs < intervalMs) {
    return;
  }
  try {
    const result = runPeriodicEncryptedBackup(db, s.targetDir, passphrase, s.retainCount);
    const nowIso = new Date().toISOString();
    repo.setSetting('periodic_backup_last_at', nowIso);
    repo.appendAuditLog('system', 'PERIODIC_BACKUP_CREATED', {
      frequency: s.frequency,
      fileName: result.fileName,
      targetDir: s.targetDir,
      sizeBytes: result.sizeBytes,
    });
    logger.info('PERIODIC_BACKUP_CREATED', {
      frequency: s.frequency,
      filePath: result.filePath,
      sizeBytes: result.sizeBytes,
    });
  } catch (err) {
    logger.warn('PERIODIC_BACKUP_FAILED', { error: err instanceof Error ? err.message : String(err) });
  }
}

async function reconcileOrdersFromWooCommerce(): Promise<{ imported: number; skipped: number }> {
  if (!connector) {
    throw new Error('Store WordPress URL is not configured.');
  }
  const currency = repo.getSetting('store_currency') || 'GHS';
  let page = 1;
  let imported = 0;
  let skipped = 0;
  while (true) {
    const res = await connector.getOrderHistory(cfg.terminalId, page);
    if (res.orders.length > 0) {
      const counts = repo.reconcileSyncedOrders(res.orders, currency);
      imported += counts.imported;
      skipped += counts.skipped;
    }
    if (!res.hasMore) break;
    page += 1;
  }
  return { imported, skipped };
}

const controller = new PosController(db, repo, graFiscal, printer, () => printerSettings);
const server = createPosUiServer({
  db,
  repo,
  controller,
  authService,
  terminalSecret: cfg.hmacSecret,
  terminalId: cfg.terminalId,
  uiDir,
  dbPath,
  backupDir: path.join(path.dirname(dbPath), 'backups'),
  logger,
  getPrinterSettings: () => printerSettings,
  updatePrinterSettings: (next) => {
    printerSettings = { ...printerSettings, ...next };
    repo.setSetting('printer_settings', JSON.stringify(printerSettings));
  },
  getConnectorSettings: () => ({
    wpUrl: activeWpUrl,
    hasHmacSecret: Boolean(activeHmacSecret),
  }),
  updateConnectorSettings: (next) => {
    repo.setSetting('wp_url', next.wpUrl);
    if (next.hmacSecret) {
      repo.setSetting('wp_hmac_secret_enc', protector.protect(next.hmacSecret));
    }
    rebuildConnector(next.wpUrl, next.hmacSecret ?? activeHmacSecret);
  },
  getGraSettings: () => ({
    graUrl: activeGraUrl,
    hasGraKey: Boolean(activeGraKey),
  }),
  updateGraSettings: (next) => {
    activeGraUrl = next.graUrl;
    repo.setSetting('gra_url', next.graUrl);
    if (next.graKey) {
      activeGraKey = next.graKey;
      repo.setSetting('gra_key_enc', protector.protect(next.graKey));
    }
    if (activeGraUrl && activeGraKey) {
      configurableGraClient.setClient(new HttpGraEvatClient(activeGraUrl, activeGraKey));
    } else {
      configurableGraClient.setClient(
        cfg.env === 'production' ? new UnconfiguredGraEvatClient() : new StubGraEvatClient(false),
      );
    }
  },
  getPeriodicBackupSettings: () => getPeriodicBackupSettingsState(),
  updatePeriodicBackupSettings: (next) => {
    repo.setSetting('periodic_backup_frequency', next.frequency);
    repo.setSetting('periodic_backup_retain', String(next.retainCount));
    repo.setSetting('periodic_backup_dir', next.targetDir);
    if (next.passphrase) {
      repo.setSetting('periodic_backup_passphrase_enc', protector.protect(next.passphrase));
    }
    return getPeriodicBackupSettingsState();
  },
  onPickBackupFolder: pickBackupFolder,
  onTestConnection: async (override) => {
    const testUrl = override?.wpUrl ?? activeWpUrl;
    const testSecret = override?.hmacSecret ?? activeHmacSecret;
    const client = testUrl
      ? new ConnectorClient({ baseUrl: testUrl, terminalId: cfg.terminalId, hmacSecret: testSecret })
      : connector;
    if (!client) {
      return { ok: false, error: 'Store WordPress URL is not configured.' };
    }
    try {
      const res = await client.getCashiers();
      return { ok: true, serverTime: res.serverTime };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Connection failed' };
    }
  },
  onReconcileOrders: reconcileOrdersFromWooCommerce,
  onSyncNow: async () => {
    logger.info('SYNC_MANUAL_START', { terminalId: cfg.terminalId });
    if (catalogueSync) {
      const cat = await catalogueSync.syncOnce();
      logger.info('SYNC_CATALOGUE_DONE', { mode: cat.mode, productsUpserted: cat.productsUpserted });
    }
    if (outboxWorker) {
      const res = await outboxWorker.runOnce();
      const sa = await outboxWorker.syncPendingShiftsAndAudits(cfg.terminalId);
      logger.info('SYNC_OUTBOX_DONE', {
        synced: res.synced,
        failed: res.failed,
        quarantined: res.quarantined,
        shiftsSynced: sa.shiftsSynced,
        auditsSynced: sa.auditsSynced,
        stockMovementsSynced: sa.stockMovementsSynced,
      });
      return { synced: res.synced + sa.shiftsSynced + sa.auditsSynced + sa.stockMovementsSynced };
    }
    return { synced: 0 };
  },
});

let isSyncRunning = false;
let lastOutboxRunAt = 0;
let lastCatalogueRunAt = 0;

if (catalogueSync || outboxWorker) {
  setInterval(async () => {
    if (isSyncRunning) return;
    if (repo.getSetting('auto_sync_enabled') === 'false') return;

    const outboxMs = Math.max(10, Number(repo.getSetting('outbox_interval_sec') ?? 30) || 30) * 1000;
    const catalogueMs = Math.max(1, Number(repo.getSetting('catalogue_interval_min') ?? 5) || 5) * 60_000;
    const nowMs = Date.now();

    const dueCatalogue = Boolean(catalogueSync) && nowMs - lastCatalogueRunAt >= catalogueMs;
    const dueOutbox = Boolean(outboxWorker) && nowMs - lastOutboxRunAt >= outboxMs;
    if (!dueCatalogue && !dueOutbox) return;

    isSyncRunning = true;
    try {
      if (dueCatalogue && catalogueSync) {
        lastCatalogueRunAt = nowMs;
        const cat = await catalogueSync.syncOnce();
        logger.info('AUTO_SYNC_CATALOGUE', { mode: cat.mode, productsUpserted: cat.productsUpserted });
      }
      if (dueOutbox && outboxWorker) {
        lastOutboxRunAt = nowMs;
        const res = await outboxWorker.runOnce();
        const sa = await outboxWorker.syncPendingShiftsAndAudits(cfg.terminalId);
        if (
          res.processed > 0 ||
          res.refundsCreditNoted > 0 ||
          sa.shiftsSynced > 0 ||
          sa.auditsSynced > 0 ||
          sa.stockMovementsSynced > 0
        ) {
          logger.info('AUTO_SYNC_OUTBOX', {
            processed: res.processed,
            synced: res.synced,
            failed: res.failed,
            quarantined: res.quarantined,
            refundsCreditNoted: res.refundsCreditNoted,
            shiftsSynced: sa.shiftsSynced,
            auditsSynced: sa.auditsSynced,
            stockMovementsSynced: sa.stockMovementsSynced,
          });
        }
      }
    } catch (err) {
      logger.warn('AUTO_SYNC_ERROR', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      isSyncRunning = false;
    }
  }, 5000);
}

setTimeout(maybeRunPeriodicBackup, 3000);
setInterval(maybeRunPeriodicBackup, 60_000);

server.listen(cfg.port, '127.0.0.1', () => {
  logger.info('SERVER_STARTED', {
    env: cfg.env,
    terminalId: cfg.terminalId,
    port: cfg.port,
    logFile: logger.getLogFilePath(),
  });
  if (catalogueSync) {
    const cashierCount = (db.prepare('SELECT COUNT(*) AS cnt FROM cached_cashiers').get() as { cnt: number }).cnt;
    if (cashierCount === 0) {
      lastCatalogueRunAt = Date.now();
      catalogueSync
        .syncOnce()
        .then((cat) => {
          logger.info('STARTUP_SYNC_CATALOGUE', { mode: cat.mode, productsUpserted: cat.productsUpserted });
        })
        .catch((err) => {
          logger.warn('STARTUP_SYNC_ERROR', { error: err instanceof Error ? err.message : String(err) });
        });
    }
  }
  if (connector) {
    const salesCount = (db.prepare('SELECT COUNT(*) AS cnt FROM local_sales').get() as { cnt: number }).cnt;
    if (salesCount === 0) {
      reconcileOrdersFromWooCommerce()
        .then((res) => {
          if (res.imported > 0) {
            logger.info('STARTUP_RECONCILE_ORDERS', res);
          }
        })
        .catch((err) => {
          logger.warn('STARTUP_RECONCILE_ERROR', { error: err instanceof Error ? err.message : String(err) });
        });
    }
  }
});

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import type { PrinterSettings } from './printing/escpos-receipt.js';
import { GraFiscalService } from './sync/gra-evat.js';
import { PosController } from './ipc/pos-controller.js';
import { createPosUiServer } from './ui-server.js';
import { ConnectorClient } from './sync/connector-client.js';
import { MonotonicClockGuard } from './security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from './security/offline-auth.js';
import { CatalogueSyncService } from './sync/catalogue-sync.js';
import { OutboxWorker } from './sync/outbox-worker.js';
import { createRuntimeAdapters, loadEnvFiles, resolveRuntimeConfig } from './runtime-config.js';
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
const graFiscal = new GraFiscalService(db, graClient);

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

function rebuildConnector(wpUrl: string | null, hmacSecret: string): void {
  activeWpUrl = wpUrl;
  activeHmacSecret = hmacSecret;
  connector = wpUrl
    ? new ConnectorClient({ baseUrl: wpUrl, terminalId: cfg.terminalId, hmacSecret })
    : null;
  catalogueSync = connector ? new CatalogueSyncService(connector, repo, clockGuard) : null;
  outboxWorker = connector ? new OutboxWorker(db, repo, connector, graClient) : null;
}

rebuildConnector(activeWpUrl, activeHmacSecret);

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

server.listen(cfg.port, '127.0.0.1', () => {
  logger.info('SERVER_STARTED', {
    env: cfg.env,
    terminalId: cfg.terminalId,
    port: cfg.port,
    logFile: logger.getLogFilePath(),
  });
});

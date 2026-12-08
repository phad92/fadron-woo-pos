import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { MemoryPrinterTransport } from './printing/windows-spooler.js';
import type { PrinterSettings } from './printing/escpos-receipt.js';
import { GraFiscalService, StubGraEvatClient } from './sync/gra-evat.js';
import { PosController } from './ipc/pos-controller.js';
import { createPosUiServer } from './ui-server.js';
import { ConnectorClient } from './sync/connector-client.js';
import { InMemoryTestProtector } from './security/dpapi.js';
import { MonotonicClockGuard } from './security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from './security/offline-auth.js';
import { CatalogueSyncService } from './sync/catalogue-sync.js';
import { OutboxWorker } from './sync/outbox-worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.WOOPOS_UI_PORT ?? 4173);
const dbPath = process.env.WOOPOS_DB_PATH ?? path.resolve(__dirname, '../../woopos-local.sqlite');
const uiDir = path.resolve(__dirname, '../../src/ui');

const db = openPosDatabase(dbPath);
const repo = new SqlitePosRepository(db);
const graClient = new StubGraEvatClient(false);
const graFiscal = new GraFiscalService(db, graClient);
const printer = new MemoryPrinterTransport();

let printerSettings: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'WooPOS Ghana',
  shopTin: 'C0001234567',
};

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
      {
        wcProductId: 98,
        variationId: 0,
        sku: 'MUG-02',
        barcode: '6039876543210',
        name: 'Ceramic Coffee Mug',
        priceMinor: 6000,
        taxClass: 'standard',
        manageStock: true,
        stockQuantity: 25,
        status: 'publish',
        updatedAt: new Date().toISOString(),
      },
    ],
    'seed-v1',
  );
}

const wpUrl = process.env.WOOPOS_WP_URL;
const hmacSecret = process.env.WOOPOS_HMAC_SECRET;
const connector =
  wpUrl && hmacSecret
    ? new ConnectorClient({ baseUrl: wpUrl, terminalId: 'till-1', hmacSecret })
    : null;

const terminalSecret = process.env.WOOPOS_HMAC_SECRET || 'local-dev-terminal-secret';
const clockGuard = new MonotonicClockGuard(repo, new InMemoryTestProtector());
const authService = new OfflineAuthService(db, clockGuard, terminalSecret);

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
        offlineVerifier: deriveOfflinePinVerifier('1234', 'salt-c1', terminalSecret),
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
        offlineVerifier: deriveOfflinePinVerifier('9999', 'salt-s1', terminalSecret),
        salt: 'salt-s1',
        expiresAt: expiresIso,
      },
    ],
    nowIso,
  );
}

const catalogueSync = connector ? new CatalogueSyncService(connector, repo, clockGuard) : null;
const outboxWorker = connector ? new OutboxWorker(db, repo, connector, graClient) : null;

const controller = new PosController(db, repo, graFiscal, printer, () => printerSettings);
const server = createPosUiServer({
  db,
  repo,
  controller,
  authService,
  terminalSecret,
  uiDir,
  getPrinterSettings: () => printerSettings,
  updatePrinterSettings: (next) => {
    printerSettings = { ...printerSettings, ...next };
  },
  onSyncNow: async () => {
    if (catalogueSync) await catalogueSync.syncOnce();
    if (outboxWorker) {
      const res = await outboxWorker.runOnce();
      return { synced: res.synced };
    }
    return { synced: 0 };
  },
});

server.listen(port, '127.0.0.1', () => {
  console.log(`WooPOS UI running at http://127.0.0.1:${port}`);
});

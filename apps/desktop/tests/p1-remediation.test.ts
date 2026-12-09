import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { RefundChangeDto } from '@woopos/contracts';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { createSqliteBackup } from '../electron/security/sqlite-backup.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import { MemoryPrinterTransport, type RawPrinterTransport } from '../electron/printing/windows-spooler.js';
import type { PrinterSettings } from '../electron/printing/escpos-receipt.js';
import { GraFiscalService, StubGraEvatClient, type GraEvatClient, type GraFiscalResponse } from '../electron/sync/gra-evat.js';
import { ConnectorClient } from '../electron/sync/connector-client.js';
import { CatalogueSyncService } from '../electron/sync/catalogue-sync.js';
import { OutboxWorker } from '../electron/sync/outbox-worker.js';
import { PosController } from '../electron/ipc/pos-controller.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-p1-'));
}

const DEFAULT_SETTINGS: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'Accra Test Shop',
};

describe('Stage 2 P1 Remediation Tests (T05-T10, T12-T14)', () => {
  it('T05 & T06: rejects second open shift on same terminal and rejects duplicate shift close', () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const ctrl = new PosController(
      db,
      repo,
      new GraFiscalService(db, new StubGraEvatClient(false)),
      new MemoryPrinterTransport(),
      () => DEFAULT_SETTINGS,
    );

    const shiftId = ctrl.openShift('till-1', 'cashier-1', 10000);
    assert.throws(
      () => ctrl.openShift('till-1', 'cashier-2', 10000),
      /already has an open shift/,
    );

    const z = ctrl.closeShift(shiftId, 'cashier-1', 10000);
    assert.equal(z.expectedCashMinor, 10000);

    assert.throws(
      () => ctrl.closeShift(shiftId, 'cashier-1', 10000),
      /already closed/,
    );

    db.close();
  });

  it('T07: keeps sale committed and returns printStatus=FAILED when printer disconnects', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const failingPrinter: RawPrinterTransport = {
      async sendRaw() {
        throw new Error('USB printer disconnected');
      },
    };
    const ctrl = new PosController(
      db,
      repo,
      new GraFiscalService(db, new StubGraEvatClient(false)),
      failingPrinter,
      () => DEFAULT_SETTINGS,
    );

    repo.upsertProducts(
      [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          barcode: '603',
          name: 'Piggy',
          priceMinor: 12000,
          taxClass: 'standard',
          manageStock: true,
          stockQuantity: 10,
          status: 'publish',
          updatedAt: '2026-12-08T17:00:00Z',
        },
      ],
      'v1',
    );

    const shiftId = ctrl.openShift('till-1', 'cashier-1', 0);
    const res = await ctrl.completeCashSale({
      terminalId: 'till-1',
      cashierId: 'cashier-1',
      shiftId,
      pricesIncludeTax: true,
      receivedMinor: 12000,
      items: [{ wcProductId: 97, variationId: 0, quantity: 1 }],
    });

    assert.equal(res.printStatus, 'FAILED');
    assert.match(res.printError ?? '', /disconnected/);
    assert.equal(repo.listSales().length, 1);
    assert.equal(await repo.getPendingOutboxCount(), 2); // SHIFT_SYNC + ORDER_CREATE
    db.close();
  });

  it('T09 & T10: paginates >200 products and marks trashed remote products unsellable', async () => {
    const secret = 'sync-secret';
    const page1Products = Array.from({ length: 150 }, (_, i) => ({
      wcProductId: i + 1,
      variationId: 0,
      sku: `SKU-${i + 1}`,
      barcode: `BC-${i + 1}`,
      name: `Item ${i + 1}`,
      priceMinor: 1000,
      taxClass: 'standard',
      manageStock: false,
      stockQuantity: null,
      status: 'publish',
      updatedAt: '2026-12-08T17:00:00Z',
    }));
    const page2Products = Array.from({ length: 100 }, (_, i) => ({
      wcProductId: i + 151,
      variationId: 0,
      sku: `SKU-${i + 151}`,
      barcode: `BC-${i + 151}`,
      name: `Item ${i + 151}`,
      priceMinor: 1000,
      taxClass: 'standard',
      manageStock: false,
      stockQuantity: null,
      status: 'publish',
      updatedAt: '2026-12-08T17:00:00Z',
    }));

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = url.pathname.replace(/^\/wp-json/, '');
      const page = Number(url.searchParams.get('page') || '1');

      if (route === '/woopos/v1/bootstrap') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            currency: 'GHS',
            pricesIncludeTax: true,
            serverTime: '2026-12-08T17:00:00Z',
            cashiers: [],
            products: page === 1 ? page1Products : page2Products,
            nextCursor: '2026-12-08T17:00:00Z',
            hasMore: page === 1,
            nextPage: page + 1,
          }),
        );
        return;
      }

      if (route === '/woopos/v1/products/changes') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            products: [
              {
                ...page1Products[0],
                status: 'trash',
                updatedAt: '2026-12-08T17:05:00Z',
              },
            ],
            nextCursor: '2026-12-08T17:05:00Z',
            hasMore: false,
          }),
        );
        return;
      }

      if (route === '/woopos/v1/cashiers') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ cashiers: [], serverTime: '2026-12-08T17:05:00Z' }));
        return;
      }

      res.writeHead(404);
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    try {
      const client = new ConnectorClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        terminalId: 'till-1',
        hmacSecret: secret,
      });
      const sync = new CatalogueSyncService(client, repo, new MonotonicClockGuard(repo, new InMemoryTestProtector()));

      const bootRes = await sync.syncOnce();
      assert.equal(bootRes.productsUpserted, 250);
      assert.ok(repo.findProductByBarcode('BC-250'));

      // Incremental sync trashes product 1 -> must no longer be findable/sellable
      await sync.syncOnce();
      assert.equal(repo.findProductByBarcode('BC-1'), null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('T12 & T13: quarantines unknown outbox events and makes partial refund batches idempotent', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at)
       VALUES ('unk-1', 'UNKNOWN_EVENT', 'agg-1', '{}', 'PENDING', 0, ?, ?)`,
    ).run(now, now);

    let failSecondRefund = true;
    const submittedRefunds: number[] = [];
    const graClient: GraEvatClient = {
      async submitInvoice() {
        return { sdcId: 'SDC-1', qrPayload: 'qr', signedAt: now };
      },
      async submitCreditNote(refund: RefundChangeDto): Promise<GraFiscalResponse> {
        if (refund.wcRefundId === 202 && failSecondRefund) {
          throw new Error('Transient GRA error on 2nd refund');
        }
        submittedRefunds.push(refund.wcRefundId);
        return { sdcId: `CN-${refund.wcRefundId}`, qrPayload: 'qr', signedAt: now };
      },
    };

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.endsWith('/refunds/changes')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            refunds: [
              { wcRefundId: 201, wcOrderId: 1, saleId: 's1', receiptNumber: 'R1', amountMinor: 1000, reason: 'r1', createdAt: now },
              { wcRefundId: 202, wcOrderId: 2, saleId: 's2', receiptNumber: 'R2', amountMinor: 2000, reason: 'r2', createdAt: now },
            ],
            nextCursor: '2026-12-08T18:00:00Z',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const connector = new ConnectorClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        terminalId: 'till-1',
        hmacSecret: 'sec',
      });
      const worker = new OutboxWorker(db, repo, connector, graClient);

      const run1 = await worker.runOnce();
      assert.equal(run1.quarantined, 1);
      assert.equal(run1.refundsCreditNoted, 1); // 201 succeeded, 202 failed
      assert.deepEqual(submittedRefunds, [201]);

      const unk = db.prepare("SELECT status FROM outbox_events WHERE id = 'unk-1'").get() as { status: string };
      assert.equal(unk.status, 'QUARANTINED');

      // Second run: 201 must NOT be resubmitted; 202 succeeds
      failSecondRefund = false;
      const run2 = await worker.runOnce();
      assert.equal(run2.refundsCreditNoted, 1);
      assert.deepEqual(submittedRefunds, [201, 202]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('T14: restored SQLite backup passes integrity_check and retains pending sales', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'pos.sqlite');
    const db = openPosDatabase(dbPath);
    const repo = new SqlitePosRepository(db);
    const ctrl = new PosController(
      db,
      repo,
      new GraFiscalService(db, new StubGraEvatClient(false)),
      new MemoryPrinterTransport(),
      () => DEFAULT_SETTINGS,
    );

    repo.upsertProducts(
      [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          barcode: '603',
          name: 'Piggy',
          priceMinor: 12000,
          taxClass: 'standard',
          manageStock: true,
          stockQuantity: 10,
          status: 'publish',
          updatedAt: '2026-12-08T17:00:00Z',
        },
      ],
      'v1',
    );
    const shiftId = ctrl.openShift('till-1', 'cashier-1', 0);
    await ctrl.completeCashSale({
      terminalId: 'till-1',
      cashierId: 'cashier-1',
      shiftId,
      pricesIncludeTax: true,
      receivedMinor: 12000,
      items: [{ wcProductId: 97, variationId: 0, quantity: 1 }],
    });

    const backupFile = createSqliteBackup(db, path.join(dir, 'backups'), 3);
    db.close();

    // Restore by copying backup file to a fresh path and opening it
    const restoredPath = path.join(dir, 'restored.sqlite');
    fs.copyFileSync(backupFile, restoredPath);
    const restoredDb = openPosDatabase(restoredPath);
    const integrity = restoredDb.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
    assert.equal(integrity.integrity_check, 'ok');

    const restoredRepo = new SqlitePosRepository(restoredDb);
    assert.equal(restoredRepo.listSales().length, 1);
    assert.equal(await restoredRepo.getPendingOutboxCount(), 2); // SHIFT_SYNC + ORDER_CREATE
    restoredDb.close();
  });
});

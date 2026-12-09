import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { createSqliteBackup } from '../electron/security/sqlite-backup.js';
import { MemoryPrinterTransport } from '../electron/printing/windows-spooler.js';
import type { PrinterSettings } from '../electron/printing/escpos-receipt.js';
import { GraFiscalService, StubGraEvatClient } from '../electron/sync/gra-evat.js';
import { PosController } from '../electron/ipc/pos-controller.js';
import { ConnectorClient } from '../electron/sync/connector-client.js';
import { OutboxWorker } from '../electron/sync/outbox-worker.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from '../electron/security/offline-auth.js';
import { createPosUiServer } from '../electron/ui-server.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-p4-'));
}

const DEFAULT_SETTINGS: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'Accra Test Shop',
};

describe('Phase 4: Outbox Worker, Backup & POS UI Server', () => {
  it('reconciles timed-out order creation via /orders/by-sale and polls refunds for GRA credit notes', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const graClient = new StubGraEvatClient(false);
    const gra = new GraFiscalService(db, graClient);
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    repo.upsertProducts(
      [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          barcode: '6031234567890',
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
    const { sale } = await ctrl.completeCashSale({
      terminalId: 'till-1',
      cashierId: 'cashier-1',
      shiftId,
      pricesIncludeTax: true,
      receivedMinor: 12000,
      items: [
        { wcProductId: 97, variationId: 0, sku: 'PIG-01', name: 'Piggy', quantity: 1, unitPriceMinor: 12000 },
      ],
    });

    // Mock server that fails POST /orders (simulating timeout after WC saved it)
    // and returns wcOrderId=777 on GET /orders/by-sale/{saleId}.
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = url.pathname.replace(/^\/wp-json/, '');

      if (req.method === 'POST' && route === '/woopos/v1/shifts') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && route === '/woopos/v1/orders') {
        res.writeHead(504);
        res.end('Gateway Timeout');
        return;
      }
      if (req.method === 'GET' && route === `/woopos/v1/orders/by-sale/${sale.id}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ saleId: sale.id, wcOrderId: 777, wcTotalMinor: 12000 }));
        return;
      }
      if (req.method === 'GET' && route === '/woopos/v1/refunds/changes') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            refunds: [
              {
                wcRefundId: 901,
                wcOrderId: 777,
                saleId: sale.id,
                receiptNumber: sale.receiptNumber,
                amountMinor: 12000,
                reason: 'Customer return',
                createdAt: '2026-12-08T17:40:00Z',
              },
            ],
            nextCursor: '2026-12-08T17:40:00Z',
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
      const res = await worker.runOnce();

      assert.equal(res.synced, 2); // SHIFT_SYNC + ORDER_CREATE
      assert.equal(res.failed, 0);
      assert.equal(res.refundsCreditNoted, 1);
      assert.equal(await repo.getPendingOutboxCount(), 0);
      const updated = repo.listSales().find((s) => s.id === sale.id);
      assert.equal(updated?.syncStatus, 'SYNCED');
      assert.equal(updated?.wcOrderId, 777);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('creates online SQLite WAL backups via VACUUM INTO', () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const backupDir = path.join(dir, 'backups');
    const file1 = createSqliteBackup(db, backupDir, 2);
    assert.ok(fs.existsSync(file1));
    assert.ok(fs.statSync(file1).size > 0);
    db.close();
  });

  it('serves the POS UI and processes shift + sale API requests', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new StubGraEvatClient(false));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    repo.upsertProducts(
      [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          barcode: '6031234567890',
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
    const terminalSecret = 'test-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, terminalSecret);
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
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', terminalSecret),
          salt: 's1',
          expiresAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
        },
      ],
      new Date().toISOString(),
    );
    let settings = { ...DEFAULT_SETTINGS };

    const uiServer = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret,
      uiDir: path.resolve('src/ui'),
      getPrinterSettings: () => settings,
      updatePrinterSettings: (next) => {
        settings = { ...settings, ...next };
      },
    });

    await new Promise<void>((resolve) => uiServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = uiServer.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('WooPOS'));

      const stateRes = await fetch(`${base}/api/state`);
      assert.equal(stateRes.status, 200);
      const preCookie = stateRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const preState = (await stateRes.json()) as { csrfToken: string };

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: preCookie,
          'X-CSRF-Token': preState.csrfToken,
        },
        body: JSON.stringify({ cashierId: 'cashier-1', pin: '1234' }),
      });
      assert.equal(loginRes.status, 200);
      const authCookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const loginJson = (await loginRes.json()) as { csrfToken: string };

      const shiftRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: authCookie,
          'X-CSRF-Token': loginJson.csrfToken,
        },
        body: JSON.stringify({ openingFloatMinor: 10000 }),
      });
      assert.equal(shiftRes.status, 201);

      const saleRes = await fetch(`${base}/api/sales`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: authCookie,
          'X-CSRF-Token': loginJson.csrfToken,
        },
        body: JSON.stringify({
          receivedMinor: 12000,
          items: [{ wcProductId: 97, variationId: 0, quantity: 1 }],
        }),
      });
      assert.equal(saleRes.status, 201);
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      db.close();
    }
  });
});

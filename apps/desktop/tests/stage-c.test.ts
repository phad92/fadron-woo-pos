import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { MemoryPrinterTransport } from '../electron/printing/windows-spooler.js';
import type { PrinterSettings } from '../electron/printing/escpos-receipt.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from '../electron/security/offline-auth.js';
import { GraFiscalService, MockGraEvatClient } from '../electron/sync/gra-evat.js';
import { ConnectorClient } from '../electron/sync/connector-client.js';
import { OutboxWorker } from '../electron/sync/outbox-worker.js';
import { PosController } from '../electron/ipc/pos-controller.js';
import { createPosUiServer } from '../electron/ui-server.js';
import { decryptSqliteBackupBuffer, runPeriodicEncryptedBackup } from '../electron/security/sqlite-backup.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-stagec-'));
}

const DEFAULT_SETTINGS: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'Accra Test Shop',
};

describe('Stage C Offline Financial Integrity Tests (P1-01, P1-03..P1-06, P1-09)', () => {
  it('P1-01: allows expired shift owner to log in after restart while rejecting unrelated expired cashier', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'stage-c-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    const pastIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString(); // Expired 2h ago
    repo.upsertCashiers(
      [
        {
          id: 'owner-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: pastIso,
        },
        {
          id: 'other-2',
          name: 'Kofi Owusu',
          surname: 'Owusu',
          othernames: 'Kofi',
          phone: '0240000002',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('2345', 's2', secret),
          salt: 's2',
          expiresAt: pastIso,
        },
      ],
      new Date().toISOString(),
    );

    ctrl.openShift('till-1', 'owner-1', 1000);
    let settings = { ...DEFAULT_SETTINGS };
    const server = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
      uiDir: path.resolve('src/ui'),
      getPrinterSettings: () => settings,
      updatePrinterSettings: (next) => {
        settings = { ...settings, ...next };
      },
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const s = await fetch(`${base}/api/state`);
      const cookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };

      // Unrelated expired cashier is rejected
      const otherRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId: 'other-2', pin: '2345' }),
      });
      assert.equal(otherRes.status, 401);

      // Persisted shift owner IS allowed to log in to recover shift
      const ownerRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId: 'owner-1', pin: '1234' }),
      });
      assert.equal(ownerRes.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('P1-03 & P1-04 & P1-05: enforces atomic offline stock, preserves discount snapshot on reprint, and validates shift amounts', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);

    repo.upsertProducts(
      [
        {
          wcProductId: 50,
          variationId: 0,
          sku: 'LAST-1',
          barcode: 'BC-LAST-1',
          name: 'Last Unit Item',
          priceMinor: 10000,
          taxClass: 'standard',
          manageStock: true,
          stockQuantity: 1,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );

    assert.throws(() => ctrl.openShift('till-1', 'c-1', -100), /non-negative integer/);
    assert.throws(() => ctrl.openShift('till-1', 'c-1', 12.5), /non-negative integer/);
    const shiftId = ctrl.openShift('till-1', 'c-1', 5000);

    // Concurrent attempt to buy the last 1 unit: exactly one succeeds, one fails
    const outcomes = await Promise.allSettled([
      ctrl.completeCashSale({
        terminalId: 'till-1',
        cashierId: 'c-1',
        shiftId,
        pricesIncludeTax: true,
        items: [{ wcProductId: 50, variationId: 0, quantity: 1, discountMinor: 1000 }],
        receivedMinor: 9000,
      }),
      ctrl.completeCashSale({
        terminalId: 'till-1',
        cashierId: 'c-1',
        shiftId,
        pricesIncludeTax: true,
        items: [{ wcProductId: 50, variationId: 0, quantity: 1 }],
        receivedMinor: 10000,
      }),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);

    const committedSale = fulfilled[0].value.sale;
    const itemRow = db
      .prepare('SELECT subtotal_minor, discount_minor FROM local_sale_items WHERE sale_id = ?')
      .get(committedSale.id) as { subtotal_minor: number; discount_minor: number };
    assert.equal(itemRow.subtotal_minor, 10000);
    assert.equal(itemRow.discount_minor, 1000);

    await ctrl.reprintReceipt(committedSale.id, 'c-1');
    assert.equal(printer.jobs.length, 2);

    assert.throws(() => ctrl.closeShift(shiftId, 'c-1', -1), /non-negative integer/);
    const z = ctrl.closeShift(shiftId, 'c-1', 14000);
    assert.equal(z.expectedCashMinor, 14000);
    db.close();
  });

  it('P1-06 & P1-09: syncs SHIFT_SYNC remotely and serves >200 products via paginated /api/products & barcode', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'stage-c-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        },
      ],
      new Date().toISOString(),
    );

    const bulk = Array.from({ length: 240 }, (_, i) => ({
      wcProductId: i + 1,
      variationId: 0,
      sku: `SKU-${String(i + 1).padStart(3, '0')}`,
      barcode: `BC-${String(i + 1).padStart(3, '0')}`,
      name: `Item ${String(i + 1).padStart(3, '0')}`,
      priceMinor: 1000,
      taxClass: 'standard',
      manageStock: false,
      stockQuantity: null,
      status: 'publish' as const,
      updatedAt: '2026-12-09T12:00:00Z',
    }));
    repo.upsertProducts(bulk, 'v1');

    const shiftId = ctrl.openShift('till-1', 'c-1', 0);

    let shiftSyncPosted = 0;
    const wpMock = http.createServer((req, res) => {
      if (req.url?.includes('/woopos/v1/shifts') && req.method === 'POST') {
        shiftSyncPosted++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ refunds: [], nextCursor: '2026-12-09T12:00:00Z' }));
    });
    await new Promise<void>((resolve) => wpMock.listen(0, '127.0.0.1', () => resolve()));
    const wpAddr = wpMock.address();
    assert.ok(wpAddr && typeof wpAddr === 'object');

    let settings = { ...DEFAULT_SETTINGS };
    const uiServer = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
      uiDir: path.resolve('src/ui'),
      getPrinterSettings: () => settings,
      updatePrinterSettings: (next) => {
        settings = { ...settings, ...next };
      },
    });
    await new Promise<void>((resolve) => uiServer.listen(0, '127.0.0.1', () => resolve()));
    const uiAddr = uiServer.address();
    assert.ok(uiAddr && typeof uiAddr === 'object');
    const base = `http://127.0.0.1:${uiAddr.port}`;

    try {
      const connector = new ConnectorClient({
        baseUrl: `http://127.0.0.1:${wpAddr.port}`,
        terminalId: 'till-1',
        hmacSecret: 'sec',
      });
      const worker = new OutboxWorker(db, repo, connector, new MockGraEvatClient('accepted'));
      await worker.runOnce();
      assert.equal(shiftSyncPosted, 1);
      const shiftRow = db.prepare('SELECT sync_status FROM local_shifts WHERE id = ?').get(shiftId) as {
        sync_status: string;
      };
      assert.equal(shiftRow.sync_status, 'SYNCED');

      const s = await fetch(`${base}/api/state`);
      const preCookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };
      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: preCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId: 'c-1', pin: '1234' }),
      });
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

      const page5 = (await (
        await fetch(`${base}/api/products?page=5&limit=50`, { headers: { Cookie: cookie } })
      ).json()) as { products: Array<{ sku: string }>; total: number };
      assert.equal(page5.total, 240);
      assert.equal(page5.products.length, 40);

      const bcRes = await fetch(`${base}/api/products/barcode/BC-235`, { headers: { Cookie: cookie } });
      assert.equal(bcRes.status, 200);
      const bcJson = (await bcRes.json()) as { product: { sku: string } };
      assert.equal(bcJson.product.sku, 'SKU-235');
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      await new Promise<void>((resolve) => wpMock.close(() => resolve()));
      db.close();
    }
  });

  it('P2-4: concurrent worker.runOnce() calls share the active run without double-processing', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);

    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', 'sec'),
          salt: 's1',
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        },
      ],
      new Date().toISOString(),
    );
    ctrl.openShift('till-1', 'c-1', 0);

    let shiftSyncPosted = 0;
    const wpMock = http.createServer((req, res) => {
      if (req.url?.includes('/woopos/v1/shifts') && req.method === 'POST') {
        shiftSyncPosted++;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }, 30);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ refunds: [], nextCursor: '2026-12-09T12:00:00Z' }));
    });
    await new Promise<void>((resolve) => wpMock.listen(0, '127.0.0.1', () => resolve()));
    const wpAddr = wpMock.address();
    assert.ok(wpAddr && typeof wpAddr === 'object');

    try {
      const connector = new ConnectorClient({
        baseUrl: `http://127.0.0.1:${wpAddr.port}`,
        terminalId: 'till-1',
        hmacSecret: 'sec',
      });
      const worker = new OutboxWorker(db, repo, connector, new MockGraEvatClient('accepted'));
      const [r1, r2] = await Promise.all([worker.runOnce(), worker.runOnce()]);
      assert.equal(shiftSyncPosted, 1);
      assert.equal(r1.synced, 1);
      assert.equal(r2.synced, 1);
    } finally {
      await new Promise<void>((resolve) => wpMock.close(() => resolve()));
      db.close();
    }
  });

  it('P1-02: signing a pending sale propagates fiscalSdcId, fiscalQr, and fiscalStatus into PENDING ORDER_CREATE outbox payload', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const offlineGra = new GraFiscalService(db, new MockGraEvatClient('unavailable'));
    const ctrl = new PosController(db, repo, offlineGra, printer, () => DEFAULT_SETTINGS);

    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', 'sec'),
          salt: 's1',
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        },
      ],
      new Date().toISOString(),
    );
    repo.upsertProducts(
      [
        {
          wcProductId: 10,
          variationId: 0,
          sku: 'SKU-010',
          barcode: 'BC-010',
          name: 'Test Item',
          priceMinor: 1000,
          taxClass: 'standard',
          manageStock: false,
          stockQuantity: null,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );
    const shiftId = ctrl.openShift('till-1', 'c-1', 0);
    const receipt = await ctrl.completeCashSale({
      shiftId,
      cashierId: 'c-1',
      terminalId: 'till-1',
      pricesIncludeTax: true,
      items: [{ wcProductId: 10, variationId: 0, sku: 'SKU-010', name: 'Test Item', quantity: 1, unitPriceMinor: 1000 }],
      receivedMinor: 1000,
    });

    const onlineGra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const signed = await onlineGra.submitInvoiceIdempotent(receipt.sale, []);
    assert.ok(signed.sdcId);
    assert.ok(signed.qrPayload);

    const outboxRow = db
      .prepare("SELECT payload FROM outbox_events WHERE event_type = 'ORDER_CREATE' AND status = 'PENDING'")
      .get() as { payload: string } | undefined;
    assert.ok(outboxRow);
    const payload = JSON.parse(outboxRow.payload) as {
      fiscalStatus?: string;
      fiscalSdcId?: string;
      fiscalQr?: string;
    };
    assert.equal(payload.fiscalStatus, 'SIGNED');
    assert.equal(payload.fiscalSdcId, signed.sdcId);
    assert.equal(payload.fiscalQr, signed.qrPayload);

    db.close();
  });

  it('Cashier scoping: cashiers only see and access their own sales and paid-outs, while supervisors see all', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'cashier-scope-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    const exp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: exp,
        },
        {
          id: 'c-2',
          name: 'Kofi Owusu',
          surname: 'Owusu',
          othernames: 'Kofi',
          phone: '0240000003',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('2345', 's2', secret),
          salt: 's2',
          expiresAt: exp,
        },
        {
          id: 'sup-1',
          name: 'Kwame Boateng',
          surname: 'Boateng',
          othernames: 'Kwame',
          phone: '0240000002',
          role: 'supervisor',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('9999', 's3', secret),
          salt: 's3',
          expiresAt: exp,
        },
      ],
      new Date().toISOString(),
    );
    repo.upsertProducts(
      [
        {
          wcProductId: 10,
          variationId: 0,
          sku: 'SKU-010',
          barcode: 'BC-010',
          name: 'Test Item',
          priceMinor: 1000,
          taxClass: 'standard',
          manageStock: false,
          stockQuantity: null,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );

    const shift1 = ctrl.openShift('till-1', 'c-1', 10000);
    const sale1 = await ctrl.completeCashSale({
      shiftId: shift1,
      cashierId: 'c-1',
      terminalId: 'till-1',
      pricesIncludeTax: true,
      items: [{ wcProductId: 10, variationId: 0, sku: 'SKU-010', name: 'Test Item', quantity: 1, unitPriceMinor: 1000 }],
      receivedMinor: 1000,
    });
    ctrl.recordCashPaidOut(shift1, 'c-1', 500, 'Change coins', 'sup-1');
    ctrl.closeShift(shift1, 'c-1', 10500);

    const shift2 = ctrl.openShift('till-1', 'c-2', 5000);
    const sale2 = await ctrl.completeCashSale({
      shiftId: shift2,
      cashierId: 'c-2',
      terminalId: 'till-1',
      pricesIncludeTax: true,
      items: [{ wcProductId: 10, variationId: 0, sku: 'SKU-010', name: 'Test Item', quantity: 1, unitPriceMinor: 1000 }],
      receivedMinor: 1000,
    });
    ctrl.recordCashPaidOut(shift2, 'c-2', 300, 'Cleaning supplies');

    let settings = { ...DEFAULT_SETTINGS };
    const uiServer = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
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

    const loginAs = async (cashierId: string, pin: string) => {
      const s = await fetch(`${base}/api/state`);
      const preCookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: preCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId, pin }),
      });
      assert.equal(res.status, 200);
      const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
      const s2 = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
      const { csrfToken: authedCsrf } = (await s2.json()) as { csrfToken: string };
      return { cookie, csrfToken: authedCsrf };
    };

    try {
      const c2 = await loginAs('c-2', '2345');
      const c2Sales = (await (await fetch(`${base}/api/sales`, { headers: { Cookie: c2.cookie } })).json()) as {
        sales: Array<{ id: string; cashierId: string }>;
      };
      assert.equal(c2Sales.sales.length, 1);
      assert.equal(c2Sales.sales[0].id, sale2.sale.id);
      assert.equal(c2Sales.sales[0].cashierId, 'c-2');

      const c2PaidOuts = (await (
        await fetch(`${base}/api/shifts/paid-outs`, { headers: { Cookie: c2.cookie } })
      ).json()) as { records: Array<{ actorId: string }> };
      assert.equal(c2PaidOuts.records.length, 1);
      assert.equal(c2PaidOuts.records[0].actorId, 'c-2');

      const c2OtherDetail = await fetch(`${base}/api/sales/${sale1.sale.id}`, { headers: { Cookie: c2.cookie } });
      assert.equal(c2OtherDetail.status, 403);

      const c2OtherReprint = await fetch(`${base}/api/sales/${sale1.sale.id}/reprint`, {
        method: 'POST',
        headers: { Origin: base, Cookie: c2.cookie, 'X-CSRF-Token': c2.csrfToken },
      });
      assert.equal(c2OtherReprint.status, 403);

      const sup = await loginAs('sup-1', '9999');
      const supSales = (await (await fetch(`${base}/api/sales`, { headers: { Cookie: sup.cookie } })).json()) as {
        sales: Array<{ id: string }>;
      };
      assert.equal(supSales.sales.length, 2);

      const supPaidOuts = (await (
        await fetch(`${base}/api/shifts/paid-outs`, { headers: { Cookie: sup.cookie } })
      ).json()) as { records: Array<{ actorId: string }> };
      assert.equal(supPaidOuts.records.length, 2);
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      db.close();
    }
  });

  it('PR-007: enforces cashier discount limit, requires reason & supervisor approval above limit, and logs DISCOUNT_APPLIED', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'pr007-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    const exp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: exp,
        },
        {
          id: 'sup-1',
          name: 'Kwame Boateng',
          surname: 'Boateng',
          othernames: 'Kwame',
          phone: '0240000002',
          role: 'supervisor',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('9999', 's2', secret),
          salt: 's2',
          expiresAt: exp,
        },
      ],
      new Date().toISOString(),
    );
    repo.upsertProducts(
      [
        {
          wcProductId: 10,
          variationId: 0,
          sku: 'SKU-010',
          barcode: 'BC-010',
          name: 'Test Item',
          priceMinor: 5000,
          taxClass: 'standard',
          manageStock: false,
          stockQuantity: null,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );
    repo.setSetting('cashier_discount_limit_minor', '500');

    let settings = { ...DEFAULT_SETTINGS };
    const uiServer = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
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
      const s = await fetch(`${base}/api/state`);
      const preCookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: preCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId: 'c-1', pin: '1234' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const authedState = (await (await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).json()) as {
        csrfToken: string;
        shopSettings: { cashierDiscountLimitMinor: number };
      };
      assert.equal(authedState.shopSettings.cashierDiscountLimitMinor, 500);
      const csrf = authedState.csrfToken;

      const openRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({ openingFloatMinor: 0 }),
      });
      assert.equal(openRes.status, 201);

      // Missing discount reason -> 400
      const noReasonRes = await fetch(`${base}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          items: [{ wcProductId: 10, variationId: 0, quantity: 1, discountMinor: 400 }],
          receivedMinor: 4600,
        }),
      });
      assert.equal(noReasonRes.status, 400);

      // Above limit without supervisor PIN -> 403
      const deniedRes = await fetch(`${base}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          items: [{ wcProductId: 10, variationId: 0, quantity: 1, discountMinor: 1000 }],
          receivedMinor: 4000,
          discountReason: 'Damaged box',
        }),
      });
      assert.equal(deniedRes.status, 403);

      // Within limit with reason -> 201
      const withinRes = await fetch(`${base}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          items: [{ wcProductId: 10, variationId: 0, quantity: 1, discountMinor: 400 }],
          receivedMinor: 4600,
          discountReason: 'Loyalty',
        }),
      });
      assert.equal(withinRes.status, 201);

      // Above limit with supervisor approval -> 201
      const approvedRes = await fetch(`${base}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          items: [{ wcProductId: 10, variationId: 0, quantity: 1, discountMinor: 1000 }],
          receivedMinor: 4000,
          discountReason: 'Damaged box',
          supervisorId: 'sup-1',
          supervisorPin: '9999',
        }),
      });
      assert.equal(approvedRes.status, 201);

      const discountAudits = db
        .prepare("SELECT payload FROM local_audit_logs WHERE action = 'DISCOUNT_APPLIED' ORDER BY created_at ASC")
        .all() as Array<{ payload: string }>;
      assert.equal(discountAudits.length, 2);
      const p1 = JSON.parse(discountAudits[0].payload) as { reason: string; authorizedBy: string; discountMinor: number };
      const p2 = JSON.parse(discountAudits[1].payload) as { reason: string; authorizedBy: string; discountMinor: number };
      assert.equal(p1.discountMinor, 400);
      assert.equal(p1.reason, 'Loyalty');
      assert.equal(p1.authorizedBy, 'c-1');
      assert.equal(p2.discountMinor, 1000);
      assert.equal(p2.reason, 'Damaged box');
      assert.equal(p2.authorizedBy, 'sup-1');
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      db.close();
    }
  });

  it('PR-008: ConnectorClient HMAC signature matches WooPOS_Auth::verify_request in WordPress plugin', async (t) => {
    const phpCheck = spawnSync('php', ['-v'], { encoding: 'utf8' });
    if (phpCheck.error || phpCheck.status !== 0) {
      t.skip('PHP CLI not available on runner');
      return;
    }

    const secret = 'pr008-shared-hmac-secret';
    const captured: Array<{
      method: string;
      route: string;
      query: Record<string, string>;
      headers: Record<string, string>;
      body: string;
    }> = [];

    const wpMock = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const route = u.pathname.replace(/^\/wp-json/, '');
        const query: Record<string, string> = {};
        u.searchParams.forEach((v, k) => {
          query[k] = v;
        });
        captured.push({
          method: req.method ?? 'GET',
          route,
          query,
          headers: {
            'x-woopos-terminal': String(req.headers['x-woopos-terminal'] ?? ''),
            'x-woopos-timestamp': String(req.headers['x-woopos-timestamp'] ?? ''),
            'x-woopos-nonce': String(req.headers['x-woopos-nonce'] ?? ''),
            'x-woopos-signature': String(req.headers['x-woopos-signature'] ?? ''),
          },
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ products: [], nextCursor: '2026-12-09T12:00:00Z', ok: true }));
      });
    });
    await new Promise<void>((resolve) => wpMock.listen(0, '127.0.0.1', () => resolve()));
    const addr = wpMock.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const client = new ConnectorClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        terminalId: 'till-1',
        hmacSecret: secret,
      });
      await client.getProductChanges('2026-12-09 12:00:00', 2);
      await client.syncShift({ shiftId: 's-1', terminalId: 'till-1', openingFloatMinor: 1000 });
      assert.equal(captured.length, 2);

      const authPhpPath = path.resolve('..', 'wp-plugin', 'woopos-connector', 'includes', 'class-auth.php');
      const phpScript = `
        define('ABSPATH', __DIR__);
        $GLOBALS['transients'] = [];
        $GLOBALS['options'] = [
          'woopos_connector_hmac_secret' => ${JSON.stringify(secret)},
          'woopos_allowed_terminals' => 'till-1',
        ];
        function get_option($k, $d = false) { return $GLOBALS['options'][$k] ?? $d; }
        function get_transient($k) { return $GLOBALS['transients'][$k] ?? false; }
        function set_transient($k, $v, $ttl) { $GLOBALS['transients'][$k] = $v; return true; }
        class WP_Error {
          public $code; public $message; public $data;
          public function __construct($c, $m, $d = []) { $this->code = $c; $this->message = $m; $this->data = $d; }
        }
        class WP_REST_Request {
          private $h; private $m; private $r; private $q; private $b;
          public function __construct($d) { $this->h = $d['headers']; $this->m = $d['method']; $this->r = $d['route']; $this->q = $d['query']; $this->b = $d['body']; }
          public function get_header($k) { return $this->h[strtolower($k)] ?? ''; }
          public function get_method() { return $this->m; }
          public function get_route() { return $this->r; }
          public function get_query_params() { return $this->q; }
          public function get_body() { return $this->b; }
        }
        require ${JSON.stringify(authPhpPath)};
        $cases = json_decode(stream_get_contents(STDIN), true);
        $out = [];
        foreach ($cases as $c) {
          $req = new WP_REST_Request($c);
          $r1 = WooPOS_Auth::verify_request($req);
          $r2 = WooPOS_Auth::verify_request($req);
          $out[] = [
            'first' => $r1 === true ? 'OK' : $r1->code,
            'replay' => $r2 === true ? 'OK' : $r2->code,
          ];
        }
        echo json_encode($out);
      `;

      const res = spawnSync('php', ['-r', phpScript], {
        input: JSON.stringify(captured),
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout) as Array<{ first: string; replay: string }>;
      assert.equal(parsed[0].first, 'OK');
      assert.equal(parsed[0].replay, 'woopos_replay_detected');
      assert.equal(parsed[1].first, 'OK');
      assert.equal(parsed[1].replay, 'woopos_replay_detected');
    } finally {
      await new Promise<void>((resolve) => wpMock.close(() => resolve()));
    }
  });

  it('Workstream C: completes Mobile Money sale, prints MoMo receipt without drawer kick, and excludes MoMo from expected drawer cash', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'momo-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    const exp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: exp,
        },
      ],
      new Date().toISOString(),
    );
    repo.upsertProducts(
      [
        {
          wcProductId: 10,
          variationId: 0,
          sku: 'SKU-010',
          barcode: 'BC-010',
          name: 'Supermarket Item',
          priceMinor: 2500,
          taxClass: 'standard',
          manageStock: false,
          stockQuantity: null,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );

    let settings = { ...DEFAULT_SETTINGS };
    const uiServer = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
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
      const s = await fetch(`${base}/api/state`);
      const preCookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: preCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId: 'c-1', pin: '1234' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const authedState = (await (await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).json()) as {
        csrfToken: string;
      };
      const csrf = authedState.csrfToken;

      const openRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({ openingFloatMinor: 10000 }),
      });
      assert.equal(openRes.status, 201);

      // Missing MoMo reference -> 400
      const badMomo = await fetch(`${base}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          items: [{ wcProductId: 10, variationId: 0, quantity: 1, discountMinor: 0 }],
          paymentMethod: 'MOMO',
          paymentProvider: 'MTN MoMo',
        }),
      });
      assert.equal(badMomo.status, 400);

      // Valid MoMo checkout -> 201
      const okMomo = await fetch(`${base}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          items: [{ wcProductId: 10, variationId: 0, quantity: 1, discountMinor: 0 }],
          paymentMethod: 'MOMO',
          paymentProvider: 'MTN MoMo',
          paymentReference: 'MOMO-123456',
        }),
      });
      assert.equal(okMomo.status, 201);
      const created = (await okMomo.json()) as {
        sale: { id: string };
        paymentMethod: string;
        paymentProvider: string;
        paymentReference: string;
        changeMinor: number;
      };
      assert.equal(created.paymentMethod, 'MOMO');
      assert.equal(created.paymentProvider, 'MTN MoMo');
      assert.equal(created.paymentReference, 'MOMO-123456');
      assert.equal(created.changeMinor, 0);

      // Printed receipt shows MoMo details and does NOT kick cash drawer
      assert.equal(printer.jobs.length, 1);
      const printedText = printer.jobs[0].payload.toString('latin1');
      assert.ok(printedText.includes('MoMo (MTN MoMo)'));
      assert.ok(printedText.includes('MOMO-123456'));
      assert.ok(!printedText.includes('\x1bp\x00'));

      // Detail endpoint returns MoMo metadata
      const detail = (await (
        await fetch(`${base}/api/sales/${created.sale.id}`, { headers: { Cookie: cookie } })
      ).json()) as { paymentMethod: string; paymentProvider: string; paymentReference: string };
      assert.equal(detail.paymentMethod, 'MOMO');
      assert.equal(detail.paymentProvider, 'MTN MoMo');
      assert.equal(detail.paymentReference, 'MOMO-123456');

      // Outbox ORDER_CREATE payload includes paymentMethod & paymentReference
      const outboxRow = db
        .prepare("SELECT payload FROM outbox_events WHERE event_type = 'ORDER_CREATE' AND aggregate_id = ?")
        .get(created.sale.id) as { payload: string } | undefined;
      assert.ok(outboxRow);
      const outboxPayload = JSON.parse(outboxRow.payload) as {
        paymentMethod?: string;
        paymentProvider?: string;
        paymentReference?: string;
      };
      assert.equal(outboxPayload.paymentMethod, 'MOMO');
      assert.equal(outboxPayload.paymentProvider, 'MTN MoMo');
      assert.equal(outboxPayload.paymentReference, 'MOMO-123456');

      // Closing shift expects only openingFloatMinor (MoMo does not add drawer cash)
      const closeRes = await fetch(`${base}/api/shifts/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({ closingCashMinor: 10000 }),
      });
      assert.equal(closeRes.status, 200);
      const z = (await closeRes.json()) as { expectedCashMinor: number; varianceMinor: number };
      assert.equal(z.expectedCashMinor, 10000);
      assert.equal(z.varianceMinor, 0);
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      db.close();
    }
  });

  it('Workstream D & PR-003: supervisor records damaged/expired stock adjustments and catalogue sync preserves pending local movements', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'stock-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    const exp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: exp,
        },
        {
          id: 'sup-1',
          name: 'Kwame Boateng',
          surname: 'Boateng',
          othernames: 'Kwame',
          phone: '0240000002',
          role: 'supervisor',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('9999', 's2', secret),
          salt: 's2',
          expiresAt: exp,
        },
      ],
      new Date().toISOString(),
    );
    repo.upsertProducts(
      [
        {
          wcProductId: 10,
          variationId: 0,
          sku: 'SKU-010',
          barcode: 'BC-010',
          name: 'Milk Carton',
          priceMinor: 1500,
          taxClass: 'standard',
          manageStock: true,
          stockQuantity: 10,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );

    let settings = { ...DEFAULT_SETTINGS };
    const uiServer = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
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

    const loginAs = async (cashierId: string, pin: string) => {
      const s = await fetch(`${base}/api/state`);
      const preCookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: preCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId, pin }),
      });
      assert.equal(res.status, 200);
      const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
      const s2 = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
      const { csrfToken: authedCsrf } = (await s2.json()) as { csrfToken: string };
      return { cookie, csrfToken: authedCsrf };
    };

    try {
      const c1 = await loginAs('c-1', '1234');
      const cashierForbidden = await fetch(`${base}/api/products/stock-adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: c1.cookie, 'X-CSRF-Token': c1.csrfToken },
        body: JSON.stringify({ wcProductId: 10, variationId: 0, movementType: 'DAMAGED', deltaQty: 1, reason: 'Drop' }),
      });
      assert.equal(cashierForbidden.status, 403);

      const sup = await loginAs('sup-1', '9999');
      const dmgRes = await fetch(`${base}/api/products/stock-adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ wcProductId: 10, variationId: 0, movementType: 'DAMAGED', deltaQty: 2, reason: 'Broken seal' }),
      });
      assert.equal(dmgRes.status, 201);
      const dmgJson = (await dmgRes.json()) as { movement: { deltaQty: number; newQty: number } };
      assert.equal(dmgJson.movement.deltaQty, -2);
      assert.equal(dmgJson.movement.newQty, 8);

      const expRes = await fetch(`${base}/api/products/stock-adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ wcProductId: 10, variationId: 0, movementType: 'EXPIRED', deltaQty: 1, reason: 'Past expiry' }),
      });
      assert.equal(expRes.status, 201);

      const overRes = await fetch(`${base}/api/products/stock-adjust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ wcProductId: 10, variationId: 0, movementType: 'DAMAGED', deltaQty: 10, reason: 'Too many' }),
      });
      assert.equal(overRes.status, 400);

      const movRes = await fetch(`${base}/api/products/stock-movements`, { headers: { Cookie: sup.cookie } });
      assert.equal(movRes.status, 200);
      const movJson = (await movRes.json()) as { movements: Array<{ movementType: string; deltaQty: number }> };
      assert.equal(movJson.movements.length, 2);

      // Catalogue refresh with stale remote stock (10) must preserve pending local movements (-3 -> 7)
      repo.upsertProducts(
        [
          {
            wcProductId: 10,
            variationId: 0,
            sku: 'SKU-010',
            barcode: 'BC-010',
            name: 'Milk Carton',
            priceMinor: 1500,
            taxClass: 'standard',
            manageStock: true,
            stockQuantity: 10,
            status: 'publish',
            updatedAt: '2026-12-09T12:05:00Z',
          },
        ],
        'v2',
      );
      const refreshed = repo.findProductByBarcode('BC-010');
      assert.equal(refreshed?.stockQuantity, 7);
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      db.close();
    }
  });

  it('Quarantined outbox visibility & retry: surfaces QUARANTINED sales in /api/sales and lets supervisor requeue them', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'quarantine-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    const exp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: exp,
        },
        {
          id: 'sup-1',
          name: 'Kwame Boateng',
          surname: 'Boateng',
          othernames: 'Kwame',
          phone: '0240000002',
          role: 'supervisor',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('9999', 's2', secret),
          salt: 's2',
          expiresAt: exp,
        },
      ],
      new Date().toISOString(),
    );
    repo.upsertProducts(
      [
        {
          wcProductId: 10,
          variationId: 0,
          sku: 'SKU-010',
          barcode: 'BC-010',
          name: 'Milk Carton',
          priceMinor: 1500,
          taxClass: 'standard',
          manageStock: false,
          stockQuantity: null,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );

    const shiftId = ctrl.openShift('till-1', 'c-1', 0);
    const res = await ctrl.completeCashSale({
      shiftId,
      cashierId: 'c-1',
      terminalId: 'till-1',
      pricesIncludeTax: true,
      items: [{ wcProductId: 10, variationId: 0, sku: 'SKU-010', name: 'Milk Carton', quantity: 1, unitPriceMinor: 1500 }],
      receivedMinor: 1500,
    });
    const outboxRow = db.prepare('SELECT id FROM outbox_events WHERE aggregate_id = ?').get(res.sale.id) as { id: string };
    db.prepare("UPDATE outbox_events SET status = 'QUARANTINED', attempts = 10 WHERE id = ?").run(outboxRow.id);
    repo.appendAuditLog('system', 'OUTBOX_MAX_RETRIES_QUARANTINED', {
      outboxId: outboxRow.id,
      eventType: 'ORDER_CREATE',
      error: 'Product 98 not found in WooCommerce',
    });
    db.prepare(
      "INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at) VALUES ('unk-1', 'UNKNOWN_EVT', 'agg-1', '{}', 'QUARANTINED', 1, ?, ?)",
    ).run(new Date().toISOString(), new Date().toISOString());

    let syncTriggered = 0;
    let settings = { ...DEFAULT_SETTINGS };
    const uiServer = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
      uiDir: path.resolve('src/ui'),
      getPrinterSettings: () => settings,
      updatePrinterSettings: (next) => {
        settings = { ...settings, ...next };
      },
      onSyncNow: async () => {
        syncTriggered++;
        return { synced: 1 };
      },
    });
    await new Promise<void>((resolve) => uiServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = uiServer.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    const loginAs = async (cashierId: string, pin: string) => {
      const s = await fetch(`${base}/api/state`);
      const preCookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: preCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId, pin }),
      });
      assert.equal(r.status, 200);
      const cookie = r.headers.get('set-cookie')?.split(';')[0] ?? '';
      const s2 = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
      const { csrfToken: authedCsrf } = (await s2.json()) as { csrfToken: string };
      return { cookie, csrfToken: authedCsrf };
    };

    try {
      const c1 = await loginAs('c-1', '1234');
      const salesJson = (await (await fetch(`${base}/api/sales`, { headers: { Cookie: c1.cookie } })).json()) as {
        sales: Array<{ id: string; syncStatus: string; quarantineReason?: string }>;
      };
      assert.equal(salesJson.sales[0].syncStatus, 'QUARANTINED');
      assert.equal(salesJson.sales[0].quarantineReason, 'Product 98 not found in WooCommerce');

      const c1Retry = await fetch(`${base}/api/sync/retry-quarantined`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: c1.cookie, 'X-CSRF-Token': c1.csrfToken },
        body: JSON.stringify({}),
      });
      assert.equal(c1Retry.status, 403);

      const sup = await loginAs('sup-1', '9999');
      const supRetry = await fetch(`${base}/api/sync/retry-quarantined`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({}),
      });
      assert.equal(supRetry.status, 200);
      const retryJson = (await supRetry.json()) as { requeued: number; synced: number };
      assert.equal(retryJson.requeued, 1);
      assert.equal(retryJson.synced, 1);
      assert.equal(syncTriggered, 1);

      const unkRow = db.prepare("SELECT status FROM outbox_events WHERE id = 'unk-1'").get() as { status: string };
      assert.equal(unkRow.status, 'QUARANTINED');
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      db.close();
    }
  });

  it('Stock movement sync: syncPendingShiftsAndAudits pushes local_stock_movements to /woopos/v1/stock-adjust', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);

    repo.upsertProducts(
      [
        {
          wcProductId: 10,
          variationId: 0,
          sku: 'SKU-010',
          barcode: 'BC-010',
          name: 'Milk Carton',
          priceMinor: 1500,
          taxClass: 'standard',
          manageStock: true,
          stockQuantity: 10,
          status: 'publish',
          updatedAt: '2026-12-09T12:00:00Z',
        },
      ],
      'v1',
    );
    const movement = repo.adjustStock({
      wcProductId: 10,
      variationId: 0,
      movementType: 'DAMAGED',
      deltaQty: 2,
      reason: 'Leaking carton',
      actorId: 'sup-1',
    });

    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    const wpMock = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        posted.push({ url: req.url ?? '', body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => wpMock.listen(0, '127.0.0.1', () => resolve()));
    const addr = wpMock.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const connector = new ConnectorClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        terminalId: 'till-1',
        hmacSecret: 'sec',
      });
      const worker = new OutboxWorker(db, repo, connector, new MockGraEvatClient('accepted'));
      const res = await worker.syncPendingShiftsAndAudits('till-1');
      assert.equal(res.stockMovementsSynced, 1);
      assert.equal(res.auditsSynced, 1);

      const stockReq = posted.find((p) => p.url.includes('/woopos/v1/stock-adjust'));
      assert.ok(stockReq);
      assert.equal(stockReq.body.id, movement.id);
      assert.equal(stockReq.body.deltaQty, -2);
      assert.equal(stockReq.body.movementType, 'DAMAGED');

      const row = db
        .prepare('SELECT sync_status FROM local_stock_movements WHERE id = ?')
        .get(movement.id) as { sync_status: string };
      assert.equal(row.sync_status, 'SYNCED');

      // Concurrent remote stock drop below pending local movements logs STOCK_RECONCILIATION_CONFLICT
      repo.adjustStock({
        wcProductId: 10,
        variationId: 0,
        movementType: 'DAMAGED',
        deltaQty: 3,
        reason: 'Broken',
        actorId: 'sup-1',
      });
      repo.upsertProducts(
        [
          {
            wcProductId: 10,
            variationId: 0,
            sku: 'SKU-010',
            barcode: 'BC-010',
            name: 'Milk Carton',
            priceMinor: 1500,
            taxClass: 'standard',
            manageStock: true,
            stockQuantity: 1,
            status: 'publish',
            updatedAt: '2026-12-09T12:10:00Z',
          },
        ],
        'v2',
      );
      assert.equal(repo.findProductByBarcode('BC-010')?.stockQuantity, 0);
      const conflictRow = db
        .prepare("SELECT payload FROM local_audit_logs WHERE action = 'STOCK_RECONCILIATION_CONFLICT'")
        .get() as { payload: string } | undefined;
      assert.ok(conflictRow);
    } finally {
      await new Promise<void>((resolve) => wpMock.close(() => resolve()));
      db.close();
    }
  });

  it('Backups UI & shift-close auto-backup: enforces supervisor guard, verifies integrity, and auto-backups on shift close', async () => {
    const dir = makeTempDir();
    const backupDir = path.join(dir, 'backups');
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new MockGraEvatClient('accepted'));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'backup-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);

    const exp = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', 's1', secret),
          salt: 's1',
          expiresAt: exp,
        },
        {
          id: 'sup-1',
          name: 'Kwame Boateng',
          surname: 'Boateng',
          othernames: 'Kwame',
          phone: '0240000002',
          role: 'supervisor',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('9999', 's2', secret),
          salt: 's2',
          expiresAt: exp,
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
      terminalSecret: secret,
      terminalId: 'till-1',
      uiDir: path.resolve('src/ui'),
      dbPath: path.join(dir, 'pos.sqlite'),
      backupDir,
      onReconcileOrders: async () =>
        repo.reconcileSyncedOrders([
          {
            saleId: 'wc-sale-14',
            wcOrderId: 181,
            receiptNumber: 'POS-000014',
            receiptSeq: 14,
            cashierId: 'sup-1',
            paymentMethod: 'CASH',
            fiscalSdcId: null,
            fiscalStatus: 'PENDING',
            discountMinor: 0,
            netMinor: 44600,
            nhilMinor: 1115,
            getfundMinor: 1115,
            vatMinor: 6690,
            totalMinor: 53520,
            createdAt: new Date().toISOString(),
            items: [
              {
                wcProductId: 97,
                variationId: 0,
                sku: 'PIG-01',
                name: 'Wood piggy bank',
                quantity: 1,
                unitPriceMinor: 53520,
                subtotalMinor: 53520,
                discountMinor: 0,
                netMinor: 44600,
                nhilMinor: 1115,
                getfundMinor: 1115,
                vatMinor: 6690,
                lineTotalMinor: 53520,
              },
            ],
          },
        ]),
      getPrinterSettings: () => settings,
      updatePrinterSettings: (next) => {
        settings = { ...settings, ...next };
      },
    });
    await new Promise<void>((resolve) => uiServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = uiServer.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    const loginAs = async (cashierId: string, pin: string) => {
      const s = await fetch(`${base}/api/state`);
      const preCookie = s.headers.get('set-cookie')?.split(';')[0] ?? '';
      const { csrfToken } = (await s.json()) as { csrfToken: string };
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: preCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ cashierId, pin }),
      });
      assert.equal(r.status, 200);
      const cookie = r.headers.get('set-cookie')?.split(';')[0] ?? '';
      const s2 = await fetch(`${base}/api/state`, { headers: { Cookie: cookie } });
      const { csrfToken: authedCsrf } = (await s2.json()) as { csrfToken: string };
      return { cookie, csrfToken: authedCsrf };
    };

    try {
      const c1 = await loginAs('c-1', '1234');
      assert.equal((await fetch(`${base}/api/backups`, { headers: { Cookie: c1.cookie } })).status, 403);
      assert.equal(
        (
          await fetch(`${base}/api/backups/export`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base, Cookie: c1.cookie, 'X-CSRF-Token': c1.csrfToken },
            body: JSON.stringify({ passphrase: 'strong-passphrase' }),
          })
        ).status,
        403,
      );

      const sup = await loginAs('sup-1', '9999');
      assert.equal(
        (
          await fetch(`${base}/api/backups/export`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
            body: JSON.stringify({ passphrase: 'short' }),
          })
        ).status,
        400,
      );

      const exportRes = await fetch(`${base}/api/backups/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ passphrase: 'strong-passphrase' }),
      });
      assert.equal(exportRes.status, 200);
      assert.match(exportRes.headers.get('content-disposition') ?? '', /attachment; filename="woopos-backup-.*\.wooposbak"/);
      const encryptedBuf = Buffer.from(await exportRes.arrayBuffer());
      assert.equal(encryptedBuf.subarray(0, 10).toString('ascii'), 'WOOPOSBAK1');
      assert.notEqual(encryptedBuf.subarray(0, 15).toString('ascii'), 'SQLite format 3');
      assert.equal(fs.existsSync(backupDir), false);

      const openRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ openingFloatMinor: 5000 }),
      });
      assert.equal(openRes.status, 201);

      const closeRes = await fetch(`${base}/api/shifts/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ closingCashMinor: 5000 }),
      });
      assert.equal(closeRes.status, 200);
      assert.equal(fs.existsSync(backupDir), false);

      const healthRes = (await (await fetch(`${base}/api/backups`, { headers: { Cookie: sup.cookie } })).json()) as {
        integrityOk: boolean;
      };
      assert.equal(healthRes.integrityOk, true);

      const dataBase64 = encryptedBuf.toString('base64');
      assert.equal(
        (
          await fetch(`${base}/api/backups/restore-upload`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base, Cookie: c1.cookie, 'X-CSRF-Token': c1.csrfToken },
            body: JSON.stringify({ fileName: 'test.wooposbak', dataBase64, passphrase: 'strong-passphrase' }),
          })
        ).status,
        403,
      );

      assert.equal(
        (
          await fetch(`${base}/api/backups/restore-upload`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
            body: JSON.stringify({ fileName: 'test.wooposbak', dataBase64, passphrase: 'wrong-passphrase' }),
          })
        ).status,
        400,
      );

      const restoreRes = await fetch(`${base}/api/backups/restore-upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ fileName: 'test.wooposbak', dataBase64, passphrase: 'strong-passphrase' }),
      });
      assert.equal(restoreRes.status, 200);
      const restoreBody = (await restoreRes.json()) as { ok: boolean; restartRequired: boolean };
      assert.equal(restoreBody.ok, true);
      assert.equal(restoreBody.restartRequired, true);
      assert.ok(fs.existsSync(`${path.join(dir, 'pos.sqlite')}.pending-restore`));

      assert.equal(
        (
          await fetch(`${base}/api/gra/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base, Cookie: c1.cookie, 'X-CSRF-Token': c1.csrfToken },
            body: JSON.stringify({ graUrl: 'https://evat.gra.gov.gh/api', graKey: 'gra-secret' }),
          })
        ).status,
        403,
      );

      assert.equal(
        (
          await fetch(`${base}/api/gra/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
            body: JSON.stringify({ graUrl: 'http://evat.gra.gov.gh/api', graKey: 'gra-secret' }),
          })
        ).status,
        400,
      );

      const graRes = await fetch(`${base}/api/gra/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({ graUrl: 'https://evat.gra.gov.gh/api/', graKey: 'gra-secret' }),
      });
      assert.equal(graRes.status, 200);
      const graBody = (await graRes.json()) as { graSettings: { graUrl: string; hasGraKey: boolean } };
      assert.equal(graBody.graSettings.graUrl, 'https://evat.gra.gov.gh/api');
      assert.equal(graBody.graSettings.hasGraKey, true);

      assert.equal(
        (
          await fetch(`${base}/api/sales/reconcile`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: base, Cookie: c1.cookie, 'X-CSRF-Token': c1.csrfToken },
            body: JSON.stringify({}),
          })
        ).status,
        403,
      );

      const rec1 = await fetch(`${base}/api/sales/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
        body: JSON.stringify({}),
      });
      assert.equal(rec1.status, 200);
      const rec1Body = (await rec1.json()) as { ok: boolean; imported: number; skipped: number };
      assert.equal(rec1Body.ok, true);
      assert.equal(rec1Body.imported, 1);
      assert.equal(rec1Body.skipped, 0);

      const rec2 = (await (
        await fetch(`${base}/api/sales/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base, Cookie: sup.cookie, 'X-CSRF-Token': sup.csrfToken },
          body: JSON.stringify({}),
        })
      ).json()) as { imported: number; skipped: number };
      assert.equal(rec2.imported, 0);
      assert.equal(rec2.skipped, 1);

      const nextCoords = await repo.nextReceiptCoordinates();
      assert.equal(nextCoords.receiptSeq, 15);
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS cnt FROM outbox_events WHERE event_type = 'ORDER_CREATE'").get() as { cnt: number }).cnt,
        0,
      );

      const supAnalytics = (await (
        await fetch(`${base}/api/dashboard/analytics`, { headers: { Cookie: sup.cookie } })
      ).json()) as {
        topProducts: Array<{ name: string; unitsSold: number }>;
        paymentMix: Array<{ method: string; orders: number }>;
        summary: { totalOrders: number; totalUnitsSold: number };
      };
      assert.equal(supAnalytics.summary.totalOrders, 1);
      assert.equal(supAnalytics.summary.totalUnitsSold, 1);
      assert.equal(supAnalytics.topProducts[0]?.name, 'Wood piggy bank');
      assert.equal(supAnalytics.paymentMix[0]?.method, 'CASH');

      const c1Analytics = (await (
        await fetch(`${base}/api/dashboard/analytics`, { headers: { Cookie: c1.cookie } })
      ).json()) as { summary: { totalOrders: number } };
      assert.equal(c1Analytics.summary.totalOrders, 0);

      const periodicDir = path.join(dir, 'desktop-backups');
      const p1 = runPeriodicEncryptedBackup(db, periodicDir, 'periodic-secret', 2);
      assert.ok(fs.existsSync(p1.filePath));
      const dec1 = decryptSqliteBackupBuffer(fs.readFileSync(p1.filePath), 'periodic-secret');
      assert.equal(dec1.subarray(0, 15).toString('ascii'), 'SQLite format 3');
    } finally {
      await new Promise<void>((resolve) => uiServer.close(() => resolve()));
      db.close();
    }
  });
});

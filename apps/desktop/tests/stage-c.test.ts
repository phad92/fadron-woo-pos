import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
});

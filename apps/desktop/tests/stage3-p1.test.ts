import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from '../electron/security/offline-auth.js';
import { ConnectorClient } from '../electron/sync/connector-client.js';
import { CatalogueSyncService } from '../electron/sync/catalogue-sync.js';
import { GraFiscalService, StubGraEvatClient, type GraEvatClient, type GraFiscalResponse } from '../electron/sync/gra-evat.js';
import { OutboxWorker } from '../electron/sync/outbox-worker.js';
import { resolveRuntimeConfig } from '../electron/runtime-config.js';
import type { RefundChangeDto } from '@woopos/contracts';
import { MemoryPrinterTransport } from '../electron/printing/windows-spooler.js';
import type { PrinterSettings } from '../electron/printing/escpos-receipt.js';
import { PosController } from '../electron/ipc/pos-controller.js';
import { createPosUiServer } from '../electron/ui-server.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-s3-p1-'));
}

const DEFAULT_SETTINGS: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'Accra Test Shop',
};

describe('Stage 3 P1 Remediation Tests (P1-02, P1-03)', () => {
  it('P1-02: preserves duplicate open shifts during migration, logs audit event, and blocks sales until reconciled', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'legacy.sqlite');

    // Create legacy database without the partial unique index and insert two open shifts on till-1
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE local_shifts (
        id TEXT PRIMARY KEY,
        terminal_id TEXT NOT NULL,
        cashier_id TEXT NOT NULL,
        opening_float_minor INTEGER NOT NULL DEFAULT 0,
        cash_paid_out_minor INTEGER NOT NULL DEFAULT 0,
        closing_cash_minor INTEGER DEFAULT NULL,
        opened_at TEXT NOT NULL,
        closed_at TEXT DEFAULT NULL,
        sync_status TEXT NOT NULL DEFAULT 'PENDING'
      );
      INSERT INTO local_shifts (id, terminal_id, cashier_id, opening_float_minor, opened_at)
      VALUES
        ('shift-old', 'till-1', 'c-1', 1000, '2026-12-08T08:00:00Z'),
        ('shift-new', 'till-1', 'c-1', 2000, '2026-12-09T08:00:00Z');
    `);
    legacyDb.close();

    const db = openPosDatabase(dbPath);
    const repo = new SqlitePosRepository(db);

    // Original rows must remain untouched (closed_at IS NULL)
    const openShifts = db
      .prepare("SELECT id, closed_at FROM local_shifts WHERE terminal_id = 'till-1' AND closed_at IS NULL")
      .all() as Array<{ id: string; closed_at: string | null }>;
    assert.equal(openShifts.length, 2);

    const migAudit = db
      .prepare("SELECT payload FROM local_audit_logs WHERE action = 'MIGRATION_DUPLICATE_OPEN_SHIFTS'")
      .get() as { payload: string } | undefined;
    assert.ok(migAudit);
    assert.ok(migAudit.payload.includes('shift-old'));
    assert.ok(migAudit.payload.includes('shift-new'));

    const secret = 's3-p1-secret';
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
          expiresAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
        },
      ],
      new Date().toISOString(),
    );

    const ctrl = new PosController(
      db,
      repo,
      new GraFiscalService(db, new StubGraEvatClient(false)),
      new MemoryPrinterTransport(),
      () => DEFAULT_SETTINGS,
    );
    const server = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-1',
      uiDir: path.resolve('src/ui'),
      getPrinterSettings: () => DEFAULT_SETTINGS,
      updatePrinterSettings: () => {},
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const stateRes = await fetch(`${base}/api/state`);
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
        body: JSON.stringify({ cashierId: 'c-1', pin: '1234' }),
      });
      const authCookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const loginJson = (await loginRes.json()) as { csrfToken: string };

      const authState = (await (await fetch(`${base}/api/state`, { headers: { Cookie: authCookie } })).json()) as {
        shiftIntegrityError: boolean;
      };
      assert.equal(authState.shiftIntegrityError, true);

      const openRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: authCookie,
          'X-CSRF-Token': loginJson.csrfToken,
        },
        body: JSON.stringify({ openingFloatMinor: 1000 }),
      });
      assert.equal(openRes.status, 409);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('P1-03: handles empty first page, variation removal, draft/restore lifecycle, and interrupted bootstrap', async () => {
    const now = '2026-12-09T10:00:00Z';
    let failBootstrapPage2 = true;
    let incPhase = 0;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.endsWith('/bootstrap')) {
        const page = Number(url.searchParams.get('page') ?? '1');
        if (page === 1) {
          // Empty first page with hasMore=true
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              serverTime: now,
              currency: 'GHS',
              pricesIncludeTax: true,
              products: [],
              cashiers: [],
              hasMore: true,
              nextPage: 2,
              nextCursor: '2026-12-09T10:00:00Z',
            }),
          );
          return;
        }
        if (failBootstrapPage2) {
          res.writeHead(500);
          res.end('Simulated page 2 failure');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            serverTime: now,
            currency: 'GHS',
            pricesIncludeTax: true,
            products: [
              {
                wcProductId: 10,
                variationId: 0,
                sku: 'PARENT-10',
                barcode: 'BC-10',
                name: 'Parent Shirt',
                priceMinor: 5000,
                taxClass: 'standard',
                manageStock: false,
                stockQuantity: null,
                status: 'publish',
                updatedAt: now,
              },
              {
                wcProductId: 10,
                variationId: 101,
                sku: 'VAR-101',
                barcode: 'BC-101',
                name: 'Parent Shirt - Red',
                priceMinor: 5500,
                taxClass: 'standard',
                manageStock: true,
                stockQuantity: 5,
                status: 'publish',
                updatedAt: now,
              },
            ],
            cashiers: [],
            hasMore: false,
            nextCursor: '2026-12-09T10:05:00Z',
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/products/changes')) {
        incPhase++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (incPhase === 1) {
          // Variation 101 trashed while parent 10 stays published
          res.end(
            JSON.stringify({
              products: [
                {
                  wcProductId: 10,
                  variationId: 101,
                  sku: 'VAR-101',
                  barcode: 'BC-101',
                  name: 'Parent Shirt - Red',
                  priceMinor: 5500,
                  taxClass: 'standard',
                  manageStock: true,
                  stockQuantity: 5,
                  status: 'trash',
                  updatedAt: '2026-12-09T10:06:00Z',
                },
              ],
              hasMore: false,
              nextCursor: '2026-12-09T10:06:00Z',
            }),
          );
          return;
        }
        // Parent moved to draft then restored
        res.end(
          JSON.stringify({
            products: [
              {
                wcProductId: 10,
                variationId: 0,
                sku: 'PARENT-10',
                barcode: 'BC-10',
                name: 'Parent Shirt',
                priceMinor: 5000,
                taxClass: 'standard',
                manageStock: false,
                stockQuantity: null,
                status: incPhase === 2 ? 'draft' : 'publish',
                updatedAt: '2026-12-09T10:07:00Z',
              },
            ],
            hasMore: false,
            nextCursor: `2026-12-09T10:0${6 + incPhase}:00Z`,
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/cashiers')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ serverTime: now, cashiers: [] }));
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
        hmacSecret: 'sec',
      });
      const sync = new CatalogueSyncService(client, repo, new MonotonicClockGuard(repo, new InMemoryTestProtector()));

      // Interrupted bootstrap must fail and NOT set cursor
      await assert.rejects(() => sync.syncOnce());
      assert.equal(repo.getSyncCursor('products'), null);

      // Retry succeeds across empty page 1 + populated page 2
      failBootstrapPage2 = false;
      const boot = await sync.syncOnce();
      assert.equal(boot.mode, 'bootstrap');
      assert.equal(boot.productsUpserted, 2);
      assert.ok(repo.findProductByBarcode('BC-10'));
      assert.ok(repo.findProductByBarcode('BC-101'));

      // Variation trashed -> unsellable, parent remains sellable
      await sync.syncOnce();
      assert.equal(repo.findProductByBarcode('BC-101'), null);
      assert.ok(repo.findProductByBarcode('BC-10'));

      // Parent drafted -> unsellable; restored -> sellable again
      await sync.syncOnce();
      assert.equal(repo.findProductByBarcode('BC-10'), null);
      await sync.syncOnce();
      assert.ok(repo.findProductByBarcode('BC-10'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('P1-01: validates terminalId format and propagates configured terminalId without till-1 fallback', () => {
    assert.throws(
      () => resolveRuntimeConfig({ WOOPOS_ENV: 'development', WOOPOS_TERMINAL_ID: 'bad id!' }),
      /Invalid WOOPOS_TERMINAL_ID/,
    );
    const cfg = resolveRuntimeConfig({ WOOPOS_ENV: 'development', WOOPOS_TERMINAL_ID: 'accra-till-02' });
    assert.equal(cfg.terminalId, 'accra-till-02');
  });

  it('P1-04: reconciles credit note after crash between remote acceptance and local commit without duplicate', async () => {
    const now = '2026-12-09T11:00:00Z';
    let submitCalls = 0;
    const graClient: GraEvatClient = {
      async submitInvoice() {
        return { sdcId: 'SDC-1', qrPayload: 'qr', signedAt: now };
      },
      async submitCreditNote() {
        submitCalls++;
        throw new Error('Simulated crash/timeout after remote credit-note acceptance');
      },
      async reconcileCreditNote(submissionRef: string): Promise<GraFiscalResponse | null> {
        return {
          sdcId: `SDC-CN-RECON-${submissionRef.slice(-4)}`,
          qrPayload: `https://evat.gra.gov.gh/verify?ref=${submissionRef}`,
          signedAt: now,
        };
      },
    };

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.endsWith('/refunds/changes')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            refunds: [
              {
                wcRefundId: 501,
                wcOrderId: 10,
                saleId: 'sale-501',
                receiptNumber: 'POS-000501',
                amountMinor: 5000,
                reason: 'Damaged item',
                createdAt: now,
              } satisfies RefundChangeDto,
            ],
            nextCursor: '2026-12-09T11:05:00Z',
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

    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    try {
      const connector = new ConnectorClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        terminalId: 'till-2',
        hmacSecret: 'sec',
      });
      const worker = new OutboxWorker(db, repo, connector, graClient);

      // Run 1: remote times out -> cursor must NOT advance, submission marked UNKNOWN
      const run1 = await worker.runOnce();
      assert.equal(run1.refundsCreditNoted, 0);
      assert.equal(submitCalls, 1);
      assert.equal(repo.getSyncCursor('refunds'), null);

      // Run 2: reconciles via reconcileCreditNote without calling submitCreditNote again,
      // commits processed_refunds + audit log atomically, and advances cursor.
      const run2 = await worker.runOnce();
      assert.equal(run2.refundsCreditNoted, 1);
      assert.equal(submitCalls, 1, 'Must reconcile instead of submitting a duplicate credit note');
      assert.equal(repo.getSyncCursor('refunds'), '2026-12-09T11:05:00Z');
      const processed = db.prepare('SELECT sdc_id FROM processed_refunds WHERE wc_refund_id = 501').get() as
        | { sdc_id: string }
        | undefined;
      assert.ok(processed?.sdc_id.startsWith('SDC-CN-RECON-'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('Cash Paid Out: blocks payouts exceeding available drawer cash and allows valid payouts within float', () => {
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
    try {
      const shiftId = ctrl.openShift('till-1', 'c-1', 5000); // GHS 50.00 float
      assert.throws(
        () => ctrl.recordCashPaidOut(shiftId, 'c-1', 6000, 'Excess payout', 'sup-1'),
        /Insufficient drawer cash/,
      );
      const res = ctrl.recordCashPaidOut(shiftId, 'c-1', 3000, 'Courier fee', 'sup-1');
      assert.equal(res.availableCashMinor, 2000);
      assert.throws(
        () => ctrl.recordCashPaidOut(shiftId, 'c-1', 2500, 'Second excess payout', 'sup-1'),
        /Insufficient drawer cash/,
      );
    } finally {
      db.close();
    }
  });

  it('Outbox lease: skips locked events until lease expires and clears lock after completion', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const nowMs = 1_700_000_000_000;
    const nowIso = new Date(nowMs).toISOString();
    const futureLeaseIso = new Date(nowMs + 30_000).toISOString();

    db.prepare(
      `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, locked_until, created_at)
       VALUES
         ('ev-locked', 'SHIFT_SYNC', 'sh-1', '{}', 'PENDING', 0, ?, ?, ?),
         ('ev-free', 'SHIFT_SYNC', 'sh-2', '{}', 'PENDING', 0, ?, NULL, ?)`,
    ).run(nowIso, futureLeaseIso, nowIso, nowIso, nowIso);

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ refunds: [], nextCursor: nowIso }));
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
      const worker = new OutboxWorker(db, repo, connector, new StubGraEvatClient(false));

      // First run claims only ev-free (ev-locked is held by another worker's lease)
      const r1 = await worker.runOnce(nowMs);
      assert.equal(r1.processed, 1);
      assert.equal(r1.synced, 1);

      // Once lease expires (nowMs + 60s), worker claims and completes ev-locked
      const r2 = await worker.runOnce(nowMs + 60_000);
      assert.equal(r2.processed, 1);
      assert.equal(r2.synced, 1);

      const lockedRow = db
        .prepare("SELECT status, locked_until FROM outbox_events WHERE id = 'ev-locked'")
        .get() as { status: string; locked_until: string | null };
      assert.equal(lockedRow.status, 'SYNCED');
      assert.equal(lockedRow.locked_until, null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});

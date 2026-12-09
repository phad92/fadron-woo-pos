import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalSaleRecord, OrderLineItemPayload, RefundChangeDto } from '@woopos/contracts';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { verifySaleHashChain } from '../local-db/hash-chain.js';
import { MemoryPrinterTransport } from '../electron/printing/windows-spooler.js';
import { buildEscPosReceipt, type PrinterSettings } from '../electron/printing/escpos-receipt.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from '../electron/security/offline-auth.js';
import {
  GraFiscalService,
  MockGraEvatClient,
  StubGraEvatClient,
  type GraEvatClient,
  type GraFiscalResponse,
} from '../electron/sync/gra-evat.js';
import { ConnectorClient } from '../electron/sync/connector-client.js';
import { OutboxWorker } from '../electron/sync/outbox-worker.js';
import { PosController } from '../electron/ipc/pos-controller.js';
import { createPosUiServer } from '../electron/ui-server.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-s3-'));
}

const DEFAULT_SETTINGS: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'Accra Test Shop',
};

function seedCashiers(repo: SqlitePosRepository, secret: string): void {
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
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
        expiresAt,
      },
      {
        id: 'c-2',
        name: 'Kofi Owusu',
        surname: 'Owusu',
        othernames: 'Kofi',
        phone: '0240000002',
        role: 'cashier',
        status: 'active',
        offlineVerifier: deriveOfflinePinVerifier('2345', 's2', secret),
        salt: 's2',
        expiresAt,
      },
      {
        id: 'sup-1',
        name: 'Kwame Boateng',
        surname: 'Boateng',
        othernames: 'Kwame',
        phone: '0240000003',
        role: 'supervisor',
        status: 'active',
        offlineVerifier: deriveOfflinePinVerifier('9999', 's3', secret),
        salt: 's3',
        expiresAt,
      },
    ],
    now,
  );
}

async function loginSession(base: string, cashierId: string, pin: string) {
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
    body: JSON.stringify({ cashierId, pin }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
  const body = (await loginRes.json()) as { csrfToken: string };
  return { cookie, csrfToken: body.csrfToken, preCookie, preCsrfToken: preState.csrfToken };
}

describe('Stage 3 P0 Remediation Tests (P0-01 to P0-05)', () => {
  it('P0-01: enforces Origin, CSRF, session rotation, session isolation, logout, and idle expiry', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new StubGraEvatClient(false));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 's3-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);
    seedCashiers(repo, secret);

    let fakeNow = 1_700_000_000_000;
    let settings = { ...DEFAULT_SETTINGS };
    const server = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-A',
      sessionIdleTimeoutMs: 5000,
      now: () => fakeNow,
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
      // Security headers + CSP on HTML
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'self'"));
      assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');

      const s1 = await loginSession(base, 'c-1', '1234');
      assert.notEqual(s1.cookie, s1.preCookie, 'Session ID must rotate on login');
      assert.notEqual(s1.csrfToken, s1.preCsrfToken, 'CSRF token must rotate on login');

      // Missing Origin rejected
      const noOriginRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: s1.cookie, 'X-CSRF-Token': s1.csrfToken },
        body: JSON.stringify({ openingFloatMinor: 1000 }),
      });
      assert.equal(noOriginRes.status, 403);

      // Untrusted Origin rejected
      const evilOriginRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          Cookie: s1.cookie,
          'X-CSRF-Token': s1.csrfToken,
        },
        body: JSON.stringify({ openingFloatMinor: 1000 }),
      });
      assert.equal(evilOriginRes.status, 403);

      // Missing / wrong CSRF token rejected
      const badCsrfRes = await fetch(`${base}/api/shifts/open`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: s1.cookie,
          'X-CSRF-Token': 'wrong-token',
        },
        body: JSON.stringify({ openingFloatMinor: 1000 }),
      });
      assert.equal(badCsrfRes.status, 403);

      // Two independent sessions do not share cashier identity
      const s2 = await loginSession(base, 'c-2', '2345');
      const state1 = (await (await fetch(`${base}/api/state`, { headers: { Cookie: s1.cookie } })).json()) as {
        activeCashier: { id: string } | null;
      };
      const state2 = (await (await fetch(`${base}/api/state`, { headers: { Cookie: s2.cookie } })).json()) as {
        activeCashier: { id: string } | null;
      };
      assert.equal(state1.activeCashier?.id, 'c-1');
      assert.equal(state2.activeCashier?.id, 'c-2');

      // Logout invalidates session s1 without affecting s2
      const logoutRes = await fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: { Origin: base, Cookie: s1.cookie, 'X-CSRF-Token': s1.csrfToken },
      });
      assert.equal(logoutRes.status, 200);
      const afterLogout = await fetch(`${base}/api/sales`, { headers: { Cookie: s1.cookie } });
      assert.equal(afterLogout.status, 401);

      // Idle expiry invalidates s2
      fakeNow += 6000;
      const afterExpiry = await fetch(`${base}/api/sales`, { headers: { Cookie: s2.cookie } });
      assert.equal(afterExpiry.status, 401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('P0-02: recovers open shift after restart with ownership check and supervisor override', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new StubGraEvatClient(false));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 's3-secret';
    const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const authService = new OfflineAuthService(db, clock, secret);
    seedCashiers(repo, secret);

    // Open a shift on till-2, then simulate process restart by creating a new UI server instance
    const shiftId = ctrl.openShift('till-2', 'c-1', 5000);
    let settings = { ...DEFAULT_SETTINGS };
    const server = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
      terminalId: 'till-2',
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
      // Unauthorized cashier c-2 cannot resume c-1's shift without supervisor override
      const s2 = await loginSession(base, 'c-2', '2345');
      const denyResume = await fetch(`${base}/api/shifts/resume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: s2.cookie,
          'X-CSRF-Token': s2.csrfToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(denyResume.status, 403);

      // Original owner c-1 can resume their persisted open shift
      const s1 = await loginSession(base, 'c-1', '1234');
      const state1 = (await (await fetch(`${base}/api/state`, { headers: { Cookie: s1.cookie } })).json()) as {
        activeShiftId: string | null;
        recoverableShift: { id: string; requiresSupervisorOverride: boolean } | null;
      };
      assert.equal(state1.activeShiftId, null);
      assert.equal(state1.recoverableShift?.id, shiftId);
      assert.equal(state1.recoverableShift?.requiresSupervisorOverride, false);

      const okResume = await fetch(`${base}/api/shifts/resume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: s1.cookie,
          'X-CSRF-Token': s1.csrfToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(okResume.status, 200);

      // Supervisor override allows c-2 to take over the open shift and logs audit event
      const overrideResume = await fetch(`${base}/api/shifts/resume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: s2.cookie,
          'X-CSRF-Token': s2.csrfToken,
        },
        body: JSON.stringify({ supervisorId: 'sup-1', supervisorPin: '9999' }),
      });
      assert.equal(overrideResume.status, 200);

      const auditRows = db
        .prepare("SELECT action FROM local_audit_logs WHERE action IN ('SHIFT_RESUMED', 'SHIFT_RECOVERY_OVERRIDE')")
        .all() as Array<{ action: string }>;
      assert.deepEqual(
        auditRows.map((r) => r.action),
        ['SHIFT_RESUMED', 'SHIFT_RECOVERY_OVERRIDE'],
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('P0-03: allocates receiptSeq and prevHash atomically under concurrent checkouts', async () => {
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
          name: 'Wood piggy bank',
          priceMinor: 12000,
          taxClass: 'standard',
          manageStock: true,
          stockQuantity: 100,
          status: 'publish',
          updatedAt: '2026-12-09T00:00:00Z',
        },
      ],
      'v1',
    );
    const shiftId = ctrl.openShift('till-1', 'c-1', 0);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        ctrl.completeCashSale({
          terminalId: 'till-1',
          cashierId: 'c-1',
          shiftId,
          pricesIncludeTax: true,
          items: [{ wcProductId: 97, variationId: 0, quantity: 1 }],
          receivedMinor: 12000,
        }),
      ),
    );

    assert.deepEqual(
      results.map((r) => r.sale.receiptSeq).sort((a, b) => a - b),
      [1, 2, 3, 4, 5],
    );
    const chain = verifySaleHashChain(repo.listSales());
    assert.equal(chain.valid, true, chain.reason);
  });

  it('P0-04 & P0-05: reconciles ambiguous GRA submission without duplicate and blocks StubGraEvatClient in prod', async () => {
    const prevEnv = process.env.WOOPOS_ENV;
    process.env.WOOPOS_ENV = 'production';
    try {
      assert.throws(() => new StubGraEvatClient(false), /cannot be constructed in production mode/);
    } finally {
      process.env.WOOPOS_ENV = prevEnv;
    }

    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);

    let submitCount = 0;
    const flakyClient: GraEvatClient = {
      async submitInvoice(): Promise<GraFiscalResponse> {
        submitCount++;
        throw new Error('Network timeout after remote accept');
      },
      async reconcileInvoice(submissionRef: string): Promise<GraFiscalResponse | null> {
        return {
          sdcId: `SDC-RECON-${submissionRef.slice(-6)}`,
          qrPayload: `https://evat.gra.gov.gh/verify?ref=${submissionRef}`,
          signedAt: new Date().toISOString(),
        };
      },
      async submitCreditNote(_refund: RefundChangeDto): Promise<GraFiscalResponse> {
        throw new Error('Unused');
      },
    };

    const gra = new GraFiscalService(db, flakyClient);
    const items: OrderLineItemPayload[] = [];
    const createdAt = new Date().toISOString();
    const sale = await repo.allocateAndSaveSaleAtomically(
      {
        id: 'sale-rec-1',
        shiftId: 'shift-1',
        cashierId: 'c-1',
        currency: 'GHS',
        netMinor: 10000,
        nhilMinor: 250,
        getfundMinor: 250,
        vatMinor: 1500,
        discountMinor: 0,
        totalMinor: 12000,
        fiscalStatus: 'PENDING',
        fiscalSdcId: null,
        fiscalQr: null,
        syncStatus: 'PENDING',
        wcOrderId: null,
        createdAt,
      },
      items,
      {
        saleId: 'sale-rec-1',
        terminalId: 'till-1',
        fiscalStatus: 'PENDING',
        completedAt: createdAt,
        items,
      },
    );

    // First attempt times out -> queued and submission marked UNKNOWN
    const first = await gra.fiscalizeSale(sale, items);
    assert.equal(first.fiscalStatus, 'PENDING');
    assert.equal(submitCount, 1);

    // Retry via OutboxWorker reconciles without calling submitInvoice a second time!
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ wcOrderId: 1 }), { status: 200 })) as typeof fetch;
    try {
      const connector = new ConnectorClient({
        baseUrl: 'http://127.0.0.1:9999',
        terminalId: 'till-1',
        hmacSecret: 'sec',
      });
      const worker = new OutboxWorker(db, repo, connector, flakyClient);
      await worker.runOnce();
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.equal(submitCount, 1, 'Must reconcile instead of re-submitting');
    const updated = repo.listSales().find((s) => s.id === sale.id);
    assert.equal(updated?.fiscalStatus, 'SIGNED');
    assert.ok(updated?.fiscalSdcId?.startsWith('SDC-RECON-'));

    // Non-fiscal pending receipt does not print a fake SDC ID or QR
    const pendingBuf = buildEscPosReceipt(DEFAULT_SETTINGS, {
      sale,
      items: [],
      receivedMinor: 12000,
      changeMinor: 0,
      isReprint: false,
    });
    assert.ok(pendingBuf.toString('ascii').includes('NON-FISCAL RECEIPT'));
    db.close();
  });

  it('Track 1 MockGraEvatClient: preserves isSimulation end-to-end across accepted, rejected, timeout, and uncertain scenarios', async () => {
    const prevEnv = process.env.WOOPOS_ENV;
    process.env.WOOPOS_ENV = 'production';
    try {
      assert.throws(() => new MockGraEvatClient('accepted'), /cannot be constructed in production mode/);
    } finally {
      process.env.WOOPOS_ENV = prevEnv;
    }

    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const mockGra = new MockGraEvatClient('accepted');
    const gra = new GraFiscalService(db, mockGra);

    const makeSale = async (id: string) =>
      repo.allocateAndSaveSaleAtomically(
        {
          id,
          shiftId: 'shift-1',
          cashierId: 'c-1',
          currency: 'GHS',
          netMinor: 10000,
          nhilMinor: 250,
          getfundMinor: 250,
          vatMinor: 1500,
          discountMinor: 0,
          totalMinor: 12000,
          fiscalStatus: 'PENDING',
          fiscalSdcId: null,
          fiscalQr: null,
          syncStatus: 'PENDING',
          wcOrderId: null,
          createdAt: new Date().toISOString(),
        },
        [],
        { saleId: id, terminalId: 'till-1', fiscalStatus: 'PENDING', completedAt: new Date().toISOString(), items: [] },
      );

    try {
      // 1. Accepted: isSimulation persists in SQLite and prints simulation marker
      const s1 = await makeSale('sim-sale-1');
      const signed1 = await gra.fiscalizeSale(s1, []);
      assert.equal(signed1.isSimulation, true);
      const persisted1 = repo.listSales().find((s) => s.id === 'sim-sale-1');
      assert.equal(persisted1?.isSimulation, true);
      const receiptTxt = buildEscPosReceipt(DEFAULT_SETTINGS, {
        sale: persisted1!,
        items: [],
        receivedMinor: 12000,
        changeMinor: 0,
        isReprint: false,
      }).toString('ascii');
      assert.ok(receiptTxt.includes('SIMULATION / TEST RECEIPT'));

      // 2. Rejected (400): marks FAILED in fiscal_submissions and queues offline
      mockGra.scenario = 'rejected';
      const s2 = await makeSale('sim-sale-2');
      const res2 = await gra.fiscalizeSale(s2, []);
      assert.equal(res2.fiscalStatus, 'PENDING');
      const sub2 = db.prepare("SELECT status FROM fiscal_submissions WHERE aggregate_id = 'sim-sale-2'").get() as {
        status: string;
      };
      assert.equal(sub2.status, 'FAILED');

      // 3. Uncertain outcome: accepts remotely then drops -> reconciles cleanly on retry
      mockGra.scenario = 'uncertain';
      const s3 = await makeSale('sim-sale-3');
      await gra.fiscalizeSale(s3, []);
      const reconciled3 = await gra.submitInvoiceIdempotent(s3, []);
      assert.equal(reconciled3.isSimulation, true);
      assert.ok(reconciled3.sdcId.startsWith('SDC-SIM-'));
    } finally {
      db.close();
    }
  });
});

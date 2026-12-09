import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { MemoryPrinterTransport } from '../electron/printing/windows-spooler.js';
import type { PrinterSettings } from '../electron/printing/escpos-receipt.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import { deriveOfflinePinVerifier, OfflineAuthService } from '../electron/security/offline-auth.js';
import { GraFiscalService, StubGraEvatClient } from '../electron/sync/gra-evat.js';
import { ConnectorClient } from '../electron/sync/connector-client.js';
import { OutboxWorker } from '../electron/sync/outbox-worker.js';
import { PosController } from '../electron/ipc/pos-controller.js';
import { createPosUiServer } from '../electron/ui-server.js';
import { resolveRuntimeConfig } from '../electron/runtime-config.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-p0-'));
}

const DEFAULT_SETTINGS: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'Accra Test Shop',
};

describe('Stage 1 P0 Remediation Tests (T01-T04, T11)', () => {
  it('T01 & T02: enforces 401 unauthenticated and 403 supervisor-only route guards with audit logs', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new StubGraEvatClient(false));
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);
    const secret = 'p0-secret';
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

    let settings = { ...DEFAULT_SETTINGS };
    const server = createPosUiServer({
      db,
      repo,
      controller: ctrl,
      authService,
      terminalSecret: secret,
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
      // Obtain pre-auth session + CSRF token
      const stateRes = await fetch(`${base}/api/state`);
      assert.equal(stateRes.status, 200);
      const stateCookie = stateRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const stateJson = (await stateRes.json()) as { csrfToken: string };
      assert.ok(stateCookie && stateJson.csrfToken);

      // T01: Unauthenticated requests (with valid Origin + CSRF) must be rejected with 401
      const protectedRoutes: Array<[string, string]> = [
        ['GET', '/api/users'],
        ['GET', '/api/sales'],
        ['GET', '/api/sales/nonexistent'],
        ['POST', '/api/sales'],
        ['POST', '/api/sales/nonexistent/reprint'],
        ['POST', '/api/shifts/open'],
        ['POST', '/api/shifts/close'],
        ['POST', '/api/hardware/settings'],
        ['POST', '/api/hardware/test'],
        ['POST', '/api/sync'],
      ];
      for (const [method, route] of protectedRoutes) {
        const res = await fetch(`${base}${route}`, {
          method,
          headers:
            method === 'GET'
              ? { Cookie: stateCookie }
              : { Origin: base, Cookie: stateCookie, 'X-CSRF-Token': stateJson.csrfToken },
        });
        assert.equal(res.status, 401, `Expected 401 on unauthenticated ${method} ${route}`);
      }

      // Sign in as regular cashier (rotates session + CSRF token)
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Cookie: stateCookie,
          'X-CSRF-Token': stateJson.csrfToken,
        },
        body: JSON.stringify({ cashierId: 'c-1', pin: '1234' }),
      });
      assert.equal(loginRes.status, 200);
      const authCookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const loginJson = (await loginRes.json()) as { csrfToken: string };
      assert.ok(authCookie && loginJson.csrfToken);

      // T02: Cashier attempting supervisor-only endpoints must receive 403 and log audit denial
      const supervisorRoutes: Array<[string, string]> = [
        ['GET', '/api/users'],
        ['POST', '/api/users'],
        ['POST', '/api/users/c-1/status'],
        ['POST', '/api/hardware/settings'],
        ['POST', '/api/hardware/test'],
      ];
      for (const [method, route] of supervisorRoutes) {
        const res = await fetch(`${base}${route}`, {
          method,
          headers:
            method === 'GET'
              ? { Cookie: authCookie }
              : { Origin: base, Cookie: authCookie, 'X-CSRF-Token': loginJson.csrfToken },
        });
        assert.equal(res.status, 403, `Expected 403 on cashier ${method} ${route}`);
      }

      const denials = db
        .prepare("SELECT COUNT(*) AS cnt FROM local_audit_logs WHERE action = 'AUTHORIZATION_DENIED'")
        .get() as { cnt: number };
      assert.equal(denials.cnt, supervisorRoutes.length);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it('T03: ignores caller-supplied price/taxClass and rejects unpublished products', async () => {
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
          stockQuantity: 10,
          status: 'publish',
          updatedAt: '2026-12-08T17:00:00Z',
        },
        {
          wcProductId: 99,
          variationId: 0,
          sku: 'DRAFT-01',
          barcode: '999',
          name: 'Unpublished Item',
          priceMinor: 5000,
          taxClass: 'standard',
          manageStock: false,
          stockQuantity: null,
          status: 'draft',
          updatedAt: '2026-12-08T17:00:00Z',
        },
      ],
      'v1',
    );

    const shiftId = ctrl.openShift('till-1', 'cashier-1', 0);

    // Attempt to tamper price to 1 pesewa and taxClass to 'exempt'
    const res = await ctrl.completeCashSale({
      terminalId: 'till-1',
      cashierId: 'cashier-1',
      shiftId,
      pricesIncludeTax: true,
      receivedMinor: 12000,
      items: [
        {
          wcProductId: 97,
          variationId: 0,
          quantity: 1,
          unitPriceMinor: 1,
          taxClass: 'exempt',
          name: 'Tampered Name',
          sku: 'HACK',
        },
      ],
    });

    assert.equal(res.sale.totalMinor, 12000);
    assert.ok(res.sale.vatMinor > 0);

    await assert.rejects(
      () =>
        ctrl.completeCashSale({
          terminalId: 'till-1',
          cashierId: 'cashier-1',
          shiftId,
          pricesIncludeTax: true,
          receivedMinor: 5000,
          items: [{ wcProductId: 99, variationId: 0, quantity: 1 }],
        }),
      /not sellable/,
    );

    db.close();
  });

  it('T04: startup config fails closed on missing/unknown WOOPOS_ENV or missing prod secrets/TIN', () => {
    assert.throws(() => resolveRuntimeConfig({}), /WOOPOS_ENV must be explicitly set/);
    assert.throws(() => resolveRuntimeConfig({ WOOPOS_ENV: 'prod' }), /WOOPOS_ENV must be explicitly set/);

    assert.throws(
      () => resolveRuntimeConfig({ WOOPOS_ENV: 'production' }),
      /Production startup aborted/,
    );

    const prod = resolveRuntimeConfig({
      WOOPOS_ENV: 'production',
      WOOPOS_WP_URL: 'https://shop.example.com',
      WOOPOS_HMAC_SECRET: 'real-secret',
      WOOPOS_GRA_URL: 'https://evat.gra.gov.gh/api',
      WOOPOS_GRA_KEY: 'gra-key',
      WOOPOS_PRINTER_NAME: 'EPSON TM-T20III',
      WOOPOS_SHOP_TIN: 'C0009998887',
    });
    assert.equal(prod.env, 'production');
    assert.equal(prod.allowDemoSeeding, false);
    assert.equal(prod.shopTin, 'C0009998887');
  });

  it('T11: records immutable fiscal_audit_logs and quarantines orphan GRA_INVOICE events', async () => {
    const dir = makeTempDir();
    const db = openPosDatabase(path.join(dir, 'pos.sqlite'));
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const offlineGra = new StubGraEvatClient(true);
    const gra = new GraFiscalService(db, offlineGra);
    const ctrl = new PosController(db, repo, gra, printer, () => DEFAULT_SETTINGS);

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
    const { sale } = await ctrl.completeCashSale({
      terminalId: 'till-1',
      cashierId: 'cashier-1',
      shiftId,
      pricesIncludeTax: true,
      receivedMinor: 12000,
      items: [{ wcProductId: 97, variationId: 0, quantity: 1 }],
    });

    const auditRows = db
      .prepare('SELECT event_type FROM fiscal_audit_logs WHERE sale_id = ? ORDER BY created_at ASC')
      .all(sale.id) as Array<{ event_type: string }>;
    assert.deepEqual(
      auditRows.map((r) => r.event_type),
      ['ATTEMPT', 'OFFLINE_QUEUED'],
    );

    // Insert an orphan GRA_INVOICE event for a non-existent saleId
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at)
       VALUES ('orphan-1', 'GRA_INVOICE', 'missing-sale', ?, 'PENDING', 0, ?, ?)`,
    ).run(JSON.stringify({ saleId: 'missing-sale', items: [] }), now, now);

    // Remove ORDER_CREATE so OutboxWorker only hits orphan-1
    db.prepare("DELETE FROM outbox_events WHERE event_type = 'ORDER_CREATE'").run();

    const connector = new ConnectorClient({
      baseUrl: 'http://127.0.0.1:1',
      terminalId: 'till-1',
      hmacSecret: 'sec',
    });
    const worker = new OutboxWorker(db, repo, connector, new StubGraEvatClient(false));
    await worker.runOnce();

    const orphanRow = db
      .prepare("SELECT status FROM outbox_events WHERE id = 'orphan-1'")
      .get() as { status: string };
    assert.equal(orphanRow.status, 'QUARANTINED');

    const orphanAudit = db
      .prepare("SELECT event_type FROM fiscal_audit_logs WHERE sale_id = 'missing-sale'")
      .get() as { event_type: string } | undefined;
    assert.equal(orphanAudit?.event_type, 'ORPHAN_QUARANTINED');

    db.close();
  });
});

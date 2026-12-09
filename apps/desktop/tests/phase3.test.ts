import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ESCPOS_COMMANDS } from '@woopos/shared-types';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { buildEscPosReceipt, type PrinterSettings } from '../electron/printing/escpos-receipt.js';
import { MemoryPrinterTransport } from '../electron/printing/windows-spooler.js';
import { KeyboardWedgeInterceptor } from '../electron/scanner/barcode-scanner.js';
import { GraFiscalService, StubGraEvatClient } from '../electron/sync/gra-evat.js';
import { PosController } from '../electron/ipc/pos-controller.js';

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-p3-'));
  return path.join(dir, 'pos.sqlite');
}

const DEFAULT_SETTINGS: PrinterSettings = {
  printerName: 'Generic / Text Only',
  paperWidth: '80mm',
  drawerPin: 'pin2',
  qrMode: 'native',
  autoCut: true,
  shopName: 'Accra Test Shop',
  shopTin: 'C0001234567',
};

describe('Phase 3: Hardware, GRA E-VAT & PosController', () => {
  it('formats 80mm ESC/POS receipt with GHS, Act 1151 lines, QR, cut, and Pin 2 kick', () => {
    const buf = buildEscPosReceipt(DEFAULT_SETTINGS, {
      sale: {
        id: 's1',
        shiftId: 'sh1',
        cashierId: 'c1',
        receiptSeq: 1,
        receiptNumber: 'POS-000001',
        prevHash: '0'.repeat(64),
        rowHash: 'a'.repeat(64),
        currency: 'GHS',
        netMinor: 10000,
        nhilMinor: 250,
        getfundMinor: 250,
        vatMinor: 1500,
        discountMinor: 0,
        totalMinor: 12000,
        fiscalStatus: 'SIGNED',
        fiscalSdcId: 'SDC-123',
        fiscalQr: 'https://evat.gra.gov.gh/verify?sdc=SDC-123',
        syncStatus: 'PENDING',
        wcOrderId: null,
        createdAt: '2026-12-08T17:00:00Z',
      },
      items: [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          name: 'Wood piggy bank',
          quantity: 1,
          unitPriceMinor: 12000,
          subtotalMinor: 10000,
          discountMinor: 0,
          netMinor: 10000,
          nhilMinor: 250,
          getfundMinor: 250,
          vatMinor: 1500,
          lineTotalMinor: 12000,
        },
      ],
      receivedMinor: 15000,
      changeMinor: 3000,
      kickDrawer: true,
    });

    const text = buf.toString('latin1');
    assert.ok(text.includes('GHS 120.00'));
    assert.ok(text.includes('NHIL (2.5%)'));
    assert.ok(text.includes('GETFund (2.5%)'));
    assert.ok(text.includes('VAT (15%)'));
    assert.ok(text.includes('GRA SDC ID: SDC-123'));
    assert.ok(!text.includes('₵'));
    assert.ok(buf.includes(Buffer.from(ESCPOS_COMMANDS.FEED_AND_CUT, 'binary')));
    assert.ok(buf.includes(Buffer.from(ESCPOS_COMMANDS.DRAWER_PIN_2, 'binary')));
  });

  it('intercepts rapid keyboard-wedge barcode bursts and ignores slow human typing', () => {
    const scanner = new KeyboardWedgeInterceptor({ maxInterKeyMs: 25, prefix: '$' });
    const events: string[] = [];
    scanner.onScan((ev) => events.push(ev.barcode));

    // Rapid burst: $6031234567890 + Enter (10ms apart)
    let t = 1000;
    for (const ch of '$6031234567890') {
      scanner.handleKey(ch, (t += 10));
    }
    assert.equal(scanner.handleKey('Enter', (t += 10)), true);
    assert.deepEqual(events, ['6031234567890']);

    // Slow human typing (100ms apart) should not emit a scan
    t = 5000;
    for (const ch of '12345') {
      scanner.handleKey(ch, (t += 100));
    }
    assert.equal(scanner.handleKey('Enter', (t += 100)), false);
    assert.equal(events.length, 1);
  });

  it('completes cash sale, fiscalizes with GRA, prints, kicks drawer, reprints without kick, and closes shift', async () => {
    const db = openPosDatabase(makeTempDbPath());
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
      ],
      'v1',
    );

    const shiftId = ctrl.openShift('till-1', 'cashier-1', 50000);
    const res = await ctrl.completeCashSale({
      terminalId: 'till-1',
      cashierId: 'cashier-1',
      shiftId,
      pricesIncludeTax: true,
      receivedMinor: 15000,
      items: [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          name: 'Wood piggy bank',
          quantity: 1,
          unitPriceMinor: 12000,
        },
      ],
    });

    assert.equal(res.changeMinor, 3000);
    assert.equal(res.sale.fiscalStatus, 'SIGNED');
    assert.ok(res.sale.fiscalSdcId?.startsWith('SDC-'));
    assert.equal(printer.jobs.length, 1);
    assert.ok(printer.jobs[0].payload.includes(Buffer.from(ESCPOS_COMMANDS.DRAWER_PIN_2, 'binary')));

    // Reprint MUST include *** REPRINT *** and MUST NOT include drawer kick
    await ctrl.reprintReceipt(res.sale.id, 'cashier-1');
    assert.equal(printer.jobs.length, 2);
    const reprintBuf = printer.jobs[1].payload;
    assert.ok(reprintBuf.toString('ascii').includes('*** REPRINT ***'));
    assert.equal(reprintBuf.includes(Buffer.from(ESCPOS_COMMANDS.DRAWER_PIN_2, 'binary')), false);

    // Cash paid out & shift close Z-report
    ctrl.recordCashPaidOut(shiftId, 'supervisor-1', 2000, 'WC Refund #158');
    // Expected = 50000 (float) + 12000 (sales) - 2000 (paid out) = 60000
    const zReport = ctrl.closeShift(shiftId, 'cashier-1', 60000);
    assert.equal(zReport.expectedCashMinor, 60000);
    assert.equal(zReport.varianceMinor, 0);
    assert.equal(zReport.saleCount, 1);

    // Hardware test panel actions
    await ctrl.runHardwareTest('test-print', 'cashier-1');
    await ctrl.runHardwareTest('test-qr', 'cashier-1');
    await ctrl.runHardwareTest('test-cut', 'cashier-1');
    await ctrl.runHardwareTest('test-drawer', 'cashier-1', 'pin5');
    assert.equal(printer.jobs.length, 6);
    assert.ok(printer.jobs[5].payload.includes(Buffer.from(ESCPOS_COMMANDS.DRAWER_PIN_5, 'binary')));

    db.close();
  });

  it('queues GRA_INVOICE in outbox when GRA E-VAT is offline', async () => {
    const db = openPosDatabase(makeTempDbPath());
    const repo = new SqlitePosRepository(db);
    const printer = new MemoryPrinterTransport();
    const gra = new GraFiscalService(db, new StubGraEvatClient(true));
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
      items: [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'PIG-01',
          name: 'Wood piggy bank',
          quantity: 1,
          unitPriceMinor: 12000,
        },
      ],
    });

    assert.equal(res.sale.fiscalStatus, 'PENDING');
    assert.equal(await repo.getPendingOutboxCount(), 3); // SHIFT_SYNC + ORDER_CREATE + GRA_INVOICE
    db.close();
  });
});

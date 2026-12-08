import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CreatePosOrderRequest, LocalSaleRecord, OrderLineItemPayload } from '@woopos/contracts';
import { calculateLineTax } from '@woopos/tax-engine';
import { openPosDatabase } from '../local-db/schema.js';
import { computeSaleRowHash, GENESIS_HASH, verifySaleHashChain } from '../local-db/hash-chain.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-db-'));
  return path.join(dir, 'pos.sqlite');
}

describe('SQLite WAL Repository & Hash Chain', () => {
  it('enables WAL mode and synchronous=FULL', () => {
    const dbPath = makeTempDbPath();
    const db = openPosDatabase(dbPath);
    const journal = db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    const sync = db.prepare('PRAGMA synchronous;').get() as { synchronous: number };

    assert.equal(journal.journal_mode.toLowerCase(), 'wal');
    assert.equal(sync.synchronous, 2); // 2 = FULL in SQLite
    db.close();
  });

  it('commits sales atomically with gap-free hash chain and detects tampering', async () => {
    const db = openPosDatabase(makeTempDbPath());
    const repo = new SqlitePosRepository(db);

    const tax = calculateLineTax(
      { unitPriceMinor: 12000, quantity: 1, discountMinor: 0, taxClass: 'standard' },
      true,
    );
    const item: OrderLineItemPayload = {
      wcProductId: 97,
      variationId: 0,
      sku: 'PIG-01',
      name: 'Wood piggy bank',
      quantity: 1,
      unitPriceMinor: 12000,
      subtotalMinor: tax.netMinor,
      discountMinor: 0,
      netMinor: tax.netMinor,
      nhilMinor: tax.nhilMinor,
      getfundMinor: tax.getfundMinor,
      vatMinor: tax.vatMinor,
      lineTotalMinor: tax.lineTotalMinor,
    };

    for (let seq = 1; seq <= 2; seq++) {
      const coords = await repo.nextReceiptCoordinates();
      assert.equal(coords.receiptSeq, seq);
      const saleId = `sale-${seq}`;
      const createdAt = `2026-12-08T10:0${seq}:00.000Z`;
      const base = {
        id: saleId,
        shiftId: 'shift-1',
        cashierId: 'cashier-1',
        receiptSeq: coords.receiptSeq,
        receiptNumber: `POS-000${seq}`,
        prevHash: coords.prevHash,
        currency: 'GHS',
        netMinor: tax.netMinor,
        nhilMinor: tax.nhilMinor,
        getfundMinor: tax.getfundMinor,
        vatMinor: tax.vatMinor,
        discountMinor: 0,
        totalMinor: tax.lineTotalMinor,
        createdAt,
      };
      const rowHash = computeSaleRowHash(base);
      const sale: LocalSaleRecord = {
        ...base,
        rowHash,
        fiscalStatus: 'PENDING',
        fiscalSdcId: null,
        fiscalQr: null,
        syncStatus: 'PENDING',
        wcOrderId: null,
      };
      const outbox: CreatePosOrderRequest = {
        ...base,
        saleId,
        terminalId: 'till-1',
        rowHash,
        fiscalStatus: 'PENDING',
        completedAt: createdAt,
        items: [item],
      };

      await repo.saveSaleAtomically(sale, [item], outbox, {
        id: `pay-${seq}`,
        amountMinor: tax.lineTotalMinor,
        receivedMinor: 15000,
        changeMinor: 3000,
      });
    }

    assert.equal(await repo.getPendingOutboxCount(), 2);
    const sales = repo.listSales();
    assert.equal(sales.length, 2);
    assert.equal(sales[0].prevHash, GENESIS_HASH);
    assert.equal(sales[1].prevHash, sales[0].rowHash);
    assert.equal(verifySaleHashChain(sales).valid, true);

    await repo.markSaleSynced('sale-1', 158);
    assert.equal(await repo.getPendingOutboxCount(), 1);

    // Tampering test
    const tampered = [...sales];
    tampered[0] = { ...tampered[0], totalMinor: 100 };
    const check = verifySaleHashChain(tampered);
    assert.equal(check.valid, false);
    assert.equal(check.brokenAtSeq, 1);

    db.close();
  });

  it('upserts products and finds by barcode or search query', () => {
    const db = openPosDatabase(makeTempDbPath());
    const repo = new SqlitePosRepository(db);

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
          stockQuantity: 5,
          status: 'publish',
          updatedAt: '2026-12-08T10:00:00Z',
        },
      ],
      'v1',
    );

    const byBarcode = repo.findProductByBarcode('6031234567890');
    assert.ok(byBarcode);
    assert.equal(byBarcode.wcProductId, 97);

    const search = repo.searchProducts('piggy');
    assert.equal(search.length, 1);
    assert.equal(search[0].sku, 'PIG-01');
    db.close();
  });
});

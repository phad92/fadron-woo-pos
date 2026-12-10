import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ESCPOS_COMMANDS,
  RECEIPT_CURRENCY_LABEL,
  type DrawerPin,
} from '@woopos/shared-types';
import type {
  CreatePosOrderRequest,
  LocalSaleRecord,
  OrderLineItemPayload,
  ProductChangeDto,
} from '@woopos/contracts';
import { calculateBasketTax, type TaxClass } from '@woopos/tax-engine';
import type { SqlitePosRepository } from '../../local-db/sqlite-repository.js';
import {
  buildDrawerKickBuffer,
  buildEscPosReceipt,
  buildNativeQrEscPos,
  buildRasterQrFallback,
  type PrinterSettings,
} from '../printing/escpos-receipt.js';
import type { RawPrinterTransport } from '../printing/windows-spooler.js';
import type { GraFiscalService } from '../sync/gra-evat.js';

export interface CartItemInput {
  wcProductId: number;
  variationId: number;
  quantity: number;
  discountMinor?: number;
  // Untrusted caller fields (ignored during authoritative resolution):
  sku?: string;
  name?: string;
  unitPriceMinor?: number;
  taxClass?: string;
}

export interface CompleteSaleInput {
  terminalId: string;
  cashierId: string;
  shiftId: string;
  pricesIncludeTax: boolean;
  items: CartItemInput[];
  receivedMinor: number;
  buyerName?: string;
  buyerTin?: string;
  paymentMethod?: 'CASH' | 'MOMO';
  paymentProvider?: string;
  paymentReference?: string;
  discountReason?: string;
  discountAuthorizedBy?: string;
}

export interface CompleteSaleResult {
  sale: LocalSaleRecord;
  changeMinor: number;
  paymentMethod: 'CASH' | 'MOMO';
  paymentProvider?: string;
  paymentReference?: string;
  printStatus: 'PRINTED' | 'FAILED';
  printError?: string;
}

export interface ShiftZReport {
  shiftId: string;
  cashierId: string;
  openingFloatMinor: number;
  cashSalesMinor: number;
  cashPaidOutMinor: number;
  expectedCashMinor: number;
  closingCashMinor: number;
  varianceMinor: number;
  saleCount: number;
}

export type HardwareTestAction = 'test-print' | 'test-qr' | 'test-cut' | 'test-drawer' | 'open-drawer';

function normalizeTaxClass(raw?: string): TaxClass {
  if (raw === 'zero-rate' || raw === 'exempt') {
    return raw;
  }
  return 'standard';
}

export class PosController {
  constructor(
    private readonly db: DatabaseSync,
    private readonly repo: SqlitePosRepository,
    private readonly graFiscal: GraFiscalService,
    private readonly printer: RawPrinterTransport,
    private readonly getPrinterSettings: () => PrinterSettings,
  ) {}

  searchProducts(query: string): ProductChangeDto[] {
    return this.repo.searchProducts(query);
  }

  findByBarcode(barcode: string): ProductChangeDto | null {
    return this.repo.findProductByBarcode(barcode);
  }

  openShift(terminalId: string, cashierId: string, openingFloatMinor: number): string {
    if (!Number.isInteger(openingFloatMinor) || openingFloatMinor < 0) {
      throw new RangeError('Opening float must be a non-negative integer in minor units');
    }

    const shiftId = crypto.randomUUID();
    const openedAt = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT id FROM local_shifts WHERE terminal_id = ? AND closed_at IS NULL LIMIT 1')
        .get(terminalId) as { id: string } | undefined;
      if (existing) {
        throw new Error(`Terminal ${terminalId} already has an open shift (${existing.id})`);
      }

      this.db
        .prepare(
          `INSERT INTO local_shifts (id, terminal_id, cashier_id, opening_float_minor, cash_paid_out_minor, opened_at, sync_status)
           VALUES (?, ?, ?, ?, 0, ?, 'PENDING')`,
        )
        .run(shiftId, terminalId, cashierId, openingFloatMinor, openedAt);

      this.repo.appendAuditLog(cashierId, 'SHIFT_OPEN', { shiftId, openingFloatMinor });
      this.db
        .prepare(
          `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at)
           VALUES (?, 'SHIFT_SYNC', ?, ?, 'PENDING', 0, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          shiftId,
          JSON.stringify({ shiftId, terminalId, cashierId, status: 'OPEN', openingFloatMinor, openedAt }),
          openedAt,
          openedAt,
        );
      this.db.exec('COMMIT');
      return shiftId;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  recordCashPaidOut(
    shiftId: string,
    actorId: string,
    amountMinor: number,
    reference: string,
    supervisorId?: string,
  ): { availableCashMinor: number } {
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      throw new RangeError('Cash paid out amount must be a positive integer in minor units');
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const shift = this.db
        .prepare('SELECT opening_float_minor, cash_paid_out_minor, closed_at FROM local_shifts WHERE id = ?')
        .get(shiftId) as
        | { opening_float_minor: number; cash_paid_out_minor: number; closed_at: string | null }
        | undefined;

      if (!shift || shift.closed_at !== null) {
        throw new Error(`Cannot record cash paid out: open shift ${shiftId} not found`);
      }

      const salesAgg = this.db
        .prepare(
          `SELECT COALESCE(SUM(p.amount_minor), 0) AS total_cash
           FROM local_sales s
           JOIN local_payments p ON p.sale_id = s.id
           WHERE s.shift_id = ? AND s.status = 'COMPLETED' AND p.method = 'CASH'`,
        )
        .get(shiftId) as { total_cash: number };

      const availableCashMinor =
        Number(shift.opening_float_minor) + Number(salesAgg.total_cash) - Number(shift.cash_paid_out_minor);

      if (amountMinor > availableCashMinor) {
        throw new RangeError(
          `Insufficient drawer cash: available GHS ${(availableCashMinor / 100).toFixed(2)}, requested GHS ${(amountMinor / 100).toFixed(2)}`,
        );
      }

      this.db
        .prepare(
          `UPDATE local_shifts
           SET cash_paid_out_minor = cash_paid_out_minor + ?
           WHERE id = ? AND closed_at IS NULL`,
        )
        .run(amountMinor, shiftId);

      this.repo.appendAuditLog(actorId, 'CASH_PAID_OUT', {
        shiftId,
        amountMinor,
        reference,
        ...(supervisorId ? { supervisorId } : {}),
      });

      this.db.exec('COMMIT');
      return { availableCashMinor: availableCashMinor - amountMinor };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  closeShift(shiftId: string, cashierId: string, closingCashMinor: number): ShiftZReport {
    if (!Number.isInteger(closingCashMinor) || closingCashMinor < 0) {
      throw new RangeError('Closing cash must be a non-negative integer in minor units');
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const shift = this.db
        .prepare('SELECT * FROM local_shifts WHERE id = ?')
        .get(shiftId) as Record<string, unknown> | undefined;

      if (!shift) {
        throw new Error(`Shift ${shiftId} not found`);
      }
      if (shift.closed_at !== null) {
        throw new Error(`Shift ${shiftId} is already closed`);
      }

      const salesAgg = this.db
        .prepare(
          `SELECT COUNT(DISTINCT s.id) AS cnt, COALESCE(SUM(p.amount_minor), 0) AS total_cash
           FROM local_sales s
           JOIN local_payments p ON p.sale_id = s.id
           WHERE s.shift_id = ? AND s.status = 'COMPLETED' AND p.method = 'CASH'`,
        )
        .get(shiftId) as { cnt: number; total_cash: number };

      const openingFloatMinor = Number(shift.opening_float_minor);
      const cashPaidOutMinor = Number(shift.cash_paid_out_minor);
      const cashSalesMinor = Number(salesAgg.total_cash);
      const expectedCashMinor = openingFloatMinor + cashSalesMinor - cashPaidOutMinor;
      const varianceMinor = closingCashMinor - expectedCashMinor;
      const closedAt = new Date().toISOString();

      const updateRes = this.db
        .prepare(
          "UPDATE local_shifts SET closing_cash_minor = ?, closed_at = ?, sync_status = 'PENDING' WHERE id = ? AND closed_at IS NULL",
        )
        .run(closingCashMinor, closedAt, shiftId);

      if (updateRes.changes !== 1) {
        throw new Error(`Shift ${shiftId} is already closed`);
      }

      this.repo.appendAuditLog(cashierId, 'SHIFT_CLOSE', {
        shiftId,
        expectedCashMinor,
        closingCashMinor,
        varianceMinor,
      });

      this.db
        .prepare(
          `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at)
           VALUES (?, 'SHIFT_SYNC', ?, ?, 'PENDING', 0, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          shiftId,
          JSON.stringify({
            shiftId,
            terminalId: String(shift.terminal_id),
            cashierId: String(shift.cashier_id),
            status: 'CLOSED',
            openingFloatMinor,
            cashPaidOutMinor,
            closingCashMinor,
            expectedCashMinor,
            varianceMinor,
            openedAt: String(shift.opened_at),
            closedAt,
          }),
          closedAt,
          closedAt,
        );

      this.db.exec('COMMIT');
      return {
        shiftId,
        cashierId: String(shift.cashier_id),
        openingFloatMinor,
        cashSalesMinor,
        cashPaidOutMinor,
        expectedCashMinor,
        closingCashMinor,
        varianceMinor,
        saleCount: Number(salesAgg.cnt),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async completeCashSale(input: CompleteSaleInput): Promise<CompleteSaleResult> {
    if (input.items.length === 0) {
      throw new Error('Cannot complete sale with empty cart');
    }

    // 1. Verify active shift ownership and open status.
    const shiftRow = this.db
      .prepare('SELECT id, terminal_id, cashier_id, closed_at FROM local_shifts WHERE id = ?')
      .get(input.shiftId) as
      | { id: string; terminal_id: string; cashier_id: string; closed_at: string | null }
      | undefined;
    if (!shiftRow || shiftRow.closed_at !== null) {
      throw new Error('Active open shift is required to complete a sale');
    }
    if (shiftRow.cashier_id !== input.cashierId || shiftRow.terminal_id !== input.terminalId) {
      throw new Error('Shift does not belong to the authenticated cashier/terminal');
    }

    // 2. Resolve authoritative product attributes from trusted local_products table.
    const lookupProduct = this.db.prepare(
      'SELECT wc_product_id, variation_id, sku, name, price_minor, tax_class, manage_stock, cached_stock, status FROM local_products WHERE wc_product_id = ? AND variation_id = ?',
    );
    const resolvedItems = input.items.map((item) => {
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        throw new RangeError(`Invalid item quantity: ${item.quantity}`);
      }
      const discountMinor = item.discountMinor ?? 0;
      if (!Number.isInteger(discountMinor) || discountMinor < 0) {
        throw new RangeError(`Invalid discountMinor: ${discountMinor}`);
      }

      const row = lookupProduct.get(item.wcProductId, item.variationId ?? 0) as
        | {
            wc_product_id: number;
            variation_id: number;
            sku: string;
            name: string;
            price_minor: number;
            tax_class: string;
            manage_stock: number;
            cached_stock: number | null;
            status: string;
          }
        | undefined;

      if (!row) {
        throw new Error(`Product (${item.wcProductId}, ${item.variationId ?? 0}) not found in local catalogue`);
      }
      if (row.status !== 'publish') {
        throw new Error(`Product "${row.name}" is not sellable (status: ${row.status})`);
      }
      if (row.manage_stock === 1 && (row.cached_stock === null || row.cached_stock < item.quantity)) {
        throw new Error(
          `Insufficient local stock for "${row.name}": available ${row.cached_stock ?? 0}, requested ${item.quantity}`,
        );
      }

      return {
        wcProductId: row.wc_product_id,
        variationId: row.variation_id,
        sku: row.sku,
        name: row.name,
        quantity: item.quantity,
        unitPriceMinor: row.price_minor,
        discountMinor,
        taxClass: normalizeTaxClass(row.tax_class),
      };
    });

    const basket = calculateBasketTax(
      resolvedItems.map((item) => ({
        unitPriceMinor: item.unitPriceMinor,
        quantity: item.quantity,
        discountMinor: item.discountMinor,
        taxClass: item.taxClass,
      })),
      input.pricesIncludeTax,
    );

    const paymentMethod: 'CASH' | 'MOMO' = input.paymentMethod === 'MOMO' ? 'MOMO' : 'CASH';
    const paymentProvider =
      typeof input.paymentProvider === 'string' && input.paymentProvider.trim()
        ? input.paymentProvider.trim().slice(0, 64)
        : paymentMethod === 'MOMO'
          ? 'Mobile Money'
          : undefined;
    const paymentReference =
      typeof input.paymentReference === 'string' && input.paymentReference.trim()
        ? input.paymentReference.trim().slice(0, 64)
        : undefined;
    if (paymentMethod === 'MOMO' && !paymentReference) {
      throw new RangeError('Mobile Money transaction reference is required.');
    }

    const effectiveReceivedMinor = paymentMethod === 'MOMO' ? basket.totalMinor : input.receivedMinor;
    if (paymentMethod === 'CASH' && (!Number.isInteger(effectiveReceivedMinor) || effectiveReceivedMinor < basket.totalMinor)) {
      throw new Error(
        `Insufficient cash tender: received ${effectiveReceivedMinor}, total ${basket.totalMinor}`,
      );
    }

    const changeMinor = paymentMethod === 'CASH' ? effectiveReceivedMinor - basket.totalMinor : 0;
    const saleId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    const linePayloads: OrderLineItemPayload[] = resolvedItems.map((item, idx) => {
      const taxLine = basket.lines[idx];
      return {
        wcProductId: item.wcProductId,
        variationId: item.variationId,
        sku: item.sku,
        name: item.name,
        quantity: item.quantity,
        unitPriceMinor: item.unitPriceMinor,
        subtotalMinor: taxLine.subtotalMinor,
        discountMinor: taxLine.discountMinor,
        netMinor: taxLine.netMinor,
        nhilMinor: taxLine.nhilMinor,
        getfundMinor: taxLine.getfundMinor,
        vatMinor: taxLine.vatMinor,
        lineTotalMinor: taxLine.lineTotalMinor,
      };
    });

    const cashierRow = this.db
      .prepare('SELECT name FROM cached_cashiers WHERE id = ?')
      .get(input.cashierId) as { name: string } | undefined;

    // 1. Local durability first: allocate receiptSeq/prevHash and commit inside one BEGIN IMMEDIATE transaction.
    const saleRecord = await this.repo.allocateAndSaveSaleAtomically(
      {
        id: saleId,
        shiftId: input.shiftId,
        cashierId: input.cashierId,
        currency: RECEIPT_CURRENCY_LABEL,
        netMinor: basket.netMinor,
        nhilMinor: basket.nhilMinor,
        getfundMinor: basket.getfundMinor,
        vatMinor: basket.vatMinor,
        discountMinor: basket.discountMinor,
        totalMinor: basket.totalMinor,
        buyerName: input.buyerName,
        buyerTin: input.buyerTin,
        fiscalStatus: 'PENDING',
        fiscalSdcId: null,
        fiscalQr: null,
        syncStatus: 'PENDING',
        wcOrderId: null,
        createdAt,
      },
      linePayloads,
      {
        saleId,
        terminalId: input.terminalId,
        cashierName: cashierRow?.name,
        buyerName: input.buyerName,
        buyerTin: input.buyerTin,
        paymentMethod,
        paymentProvider,
        paymentReference,
        fiscalStatus: 'PENDING',
        completedAt: createdAt,
        items: linePayloads,
      },
      {
        id: crypto.randomUUID(),
        method: paymentMethod,
        amountMinor: basket.totalMinor,
        receivedMinor: effectiveReceivedMinor,
        changeMinor,
        provider: paymentProvider,
        reference: paymentReference,
      },
    );

    if (basket.discountMinor > 0) {
      this.repo.appendAuditLog(input.cashierId, 'DISCOUNT_APPLIED', {
        saleId,
        receiptNumber: saleRecord.receiptNumber,
        discountMinor: basket.discountMinor,
        reason: input.discountReason ?? null,
        authorizedBy: input.discountAuthorizedBy ?? input.cashierId,
      });
    }

    // 2. Attempt online GRA E-VAT fiscalization (falls back to offline queue on error).
    const fiscalizedSale = await this.graFiscal.fiscalizeSale(
      saleRecord,
      linePayloads,
      input.buyerName,
      input.buyerTin,
    );

    // 3. Print thermal receipt and kick cash drawer without failing the committed sale.
    const settings = this.getPrinterSettings();
    let printStatus: 'PRINTED' | 'FAILED' = 'PRINTED';
    let printError: string | undefined;
    try {
      const escpos = buildEscPosReceipt(settings, {
        sale: fiscalizedSale,
        items: linePayloads,
        receivedMinor: effectiveReceivedMinor,
        changeMinor,
        buyerName: input.buyerName,
        buyerTin: input.buyerTin,
        paymentMethod,
        paymentProvider,
        paymentReference,
        isReprint: false,
        kickDrawer: paymentMethod === 'CASH',
      });
      await this.printer.sendRaw(settings.printerName, escpos);
    } catch (err) {
      printStatus = 'FAILED';
      printError = err instanceof Error ? err.message : 'Printer error';
      this.repo.appendAuditLog(input.cashierId, 'PRINT_FAILED', {
        saleId: fiscalizedSale.id,
        receiptNumber: fiscalizedSale.receiptNumber,
        error: printError,
      });
    }

    return {
      sale: fiscalizedSale,
      changeMinor,
      paymentMethod,
      paymentProvider,
      paymentReference,
      printStatus,
      printError,
    };
  }

  async reprintReceipt(saleId: string, actorId: string): Promise<void> {
    const sale = this.repo.listSales().find((s) => s.id === saleId);
    if (!sale) {
      throw new Error(`Sale ${saleId} not found`);
    }

    const itemRows = this.db
      .prepare('SELECT * FROM local_sale_items WHERE sale_id = ?')
      .all(saleId) as Array<Record<string, unknown>>;

    const items: OrderLineItemPayload[] = itemRows.map((r) => ({
      wcProductId: Number(r.wc_product_id),
      variationId: Number(r.variation_id),
      sku: String(r.sku_snapshot),
      name: String(r.name_snapshot),
      quantity: Number(r.quantity),
      unitPriceMinor: Number(r.unit_price_minor),
      subtotalMinor: Number(r.subtotal_minor) || Number(r.unit_price_minor) * Number(r.quantity),
      discountMinor: Number(r.discount_minor ?? 0),
      netMinor: Number(r.net_minor),
      nhilMinor: Number(r.nhil_minor),
      getfundMinor: Number(r.getfund_minor),
      vatMinor: Number(r.vat_minor),
      lineTotalMinor: Number(r.line_total_minor),
    }));

    const payment = this.db
      .prepare('SELECT method, received_minor, change_minor, provider, reference FROM local_payments WHERE sale_id = ? LIMIT 1')
      .get(saleId) as
      | {
          method: string;
          received_minor: number;
          change_minor: number;
          provider: string | null;
          reference: string | null;
        }
      | undefined;

    const settings = this.getPrinterSettings();
    const escpos = buildEscPosReceipt(settings, {
      sale,
      items,
      receivedMinor: payment?.received_minor ?? sale.totalMinor,
      changeMinor: payment?.change_minor ?? 0,
      paymentMethod: payment?.method === 'MOMO' ? 'MOMO' : 'CASH',
      paymentProvider: payment?.provider ?? undefined,
      paymentReference: payment?.reference ?? undefined,
      isReprint: true,
      kickDrawer: false,
    });

    await this.printer.sendRaw(settings.printerName, escpos);
    this.repo.appendAuditLog(actorId, 'RECEIPT_REPRINT', { saleId, receiptNumber: sale.receiptNumber });
  }

  async runHardwareTest(
    action: HardwareTestAction,
    actorId: string,
    overridePin?: DrawerPin,
  ): Promise<void> {
    const settings = this.getPrinterSettings();
    const pin = overridePin ?? settings.drawerPin;

    if (action === 'test-drawer' || action === 'open-drawer') {
      await this.printer.sendRaw(settings.printerName, buildDrawerKickBuffer(pin));
      if (action === 'open-drawer') {
        this.repo.appendAuditLog(actorId, 'MANUAL_DRAWER_OPEN', { pin });
      }
      return;
    }

    if (action === 'test-cut') {
      const buf = Buffer.concat([
        Buffer.from(ESCPOS_COMMANDS.INIT, 'binary'),
        Buffer.from('WooPOS Auto-Cut Test\n\n\n', 'ascii'),
        Buffer.from(ESCPOS_COMMANDS.FEED_AND_CUT, 'binary'),
      ]);
      await this.printer.sendRaw(settings.printerName, buf);
      return;
    }

    if (action === 'test-qr') {
      const payload = 'https://evat.gra.gov.gh/verify?sdc=TEST-12345';
      const width = settings.paperWidth === '58mm' ? 32 : 48;
      const qr =
        settings.qrMode === 'native'
          ? buildNativeQrEscPos(payload)
          : buildRasterQrFallback(payload, width);
      const buf = Buffer.concat([
        Buffer.from(ESCPOS_COMMANDS.INIT, 'binary'),
        Buffer.from('WooPOS GRA QR Test\n', 'ascii'),
        qr,
        Buffer.from('\n\n\n', 'ascii'),
        settings.autoCut ? Buffer.from(ESCPOS_COMMANDS.FEED_AND_CUT, 'binary') : Buffer.alloc(0),
      ]);
      await this.printer.sendRaw(settings.printerName, buf);
      return;
    }

    // test-print: sample GHS + Act 1151 receipt
    const sampleSale: LocalSaleRecord = {
      id: 'test-print',
      shiftId: 'test-shift',
      cashierId: actorId,
      receiptSeq: 0,
      receiptNumber: 'POS-TEST-000',
      prevHash: '0'.repeat(64),
      rowHash: '0'.repeat(64),
      currency: RECEIPT_CURRENCY_LABEL,
      netMinor: 10000,
      nhilMinor: 250,
      getfundMinor: 250,
      vatMinor: 1500,
      discountMinor: 0,
      totalMinor: 12000,
      fiscalStatus: 'SIGNED',
      fiscalSdcId: 'SDC-TEST-001',
      fiscalQr: 'https://evat.gra.gov.gh/verify?sdc=SDC-TEST-001',
      syncStatus: 'SYNCED',
      wcOrderId: null,
      createdAt: new Date().toISOString(),
    };
    const buf = buildEscPosReceipt(settings, {
      sale: sampleSale,
      items: [
        {
          wcProductId: 0,
          variationId: 0,
          sku: 'TEST-01',
          name: 'Sample Act 1151 Item',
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
      receivedMinor: 12000,
      changeMinor: 0,
      isReprint: false,
      kickDrawer: false,
    });
    await this.printer.sendRaw(settings.printerName, buf);
  }
}

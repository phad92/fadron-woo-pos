import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CashierDto,
  CreatePosOrderRequest,
  LocalSaleRecord,
  OrderLineItemPayload,
  PosRepository,
  ProductChangeDto,
} from '@woopos/contracts';
import { computeSaleRowHash, GENESIS_HASH } from './hash-chain.js';

export interface LocalPaymentInput {
  id: string;
  method?: string;
  amountMinor: number;
  receivedMinor: number;
  changeMinor: number;
  provider?: string;
  reference?: string;
}

export interface LocalShiftRecord {
  id: string;
  terminalId: string;
  cashierId: string;
  openingFloatMinor: number;
  cashPaidOutMinor: number;
  closingCashMinor: number | null;
  openedAt: string;
  closedAt: string | null;
  syncStatus: string;
}

export interface OutboxEventRecord {
  id: string;
  eventType: string;
  aggregateId: string;
  payload: string;
  status: string;
  attempts: number;
  nextAttemptAt: string;
  createdAt: string;
}

export interface SaleDraftInput {
  id: string;
  shiftId: string;
  cashierId: string;
  currency: string;
  netMinor: number;
  nhilMinor: number;
  getfundMinor: number;
  vatMinor: number;
  discountMinor: number;
  totalMinor: number;
  buyerName?: string;
  buyerTin?: string;
  fiscalStatus: LocalSaleRecord['fiscalStatus'];
  fiscalSdcId: string | null;
  fiscalQr: string | null;
  syncStatus: LocalSaleRecord['syncStatus'];
  wcOrderId: number | null;
  createdAt: string;
}

export interface OutboxOrderDraft {
  saleId: string;
  terminalId: string;
  buyerName?: string;
  buyerTin?: string;
  paymentMethod?: 'CASH' | 'MOMO';
  paymentProvider?: string;
  paymentReference?: string;
  fiscalStatus: LocalSaleRecord['fiscalStatus'];
  completedAt: string;
  items: OrderLineItemPayload[];
}

/**
 * SQLite-backed implementation of PosRepository and local POS store operations.
 */
export class SqlitePosRepository implements PosRepository {
  constructor(private readonly db: DatabaseSync) {}

  private insertSaleWithinTransaction(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    outboxPayload: CreatePosOrderRequest,
    payment?: LocalPaymentInput,
  ): void {
    this.db
      .prepare(
        `INSERT INTO local_sales (
          id, shift_id, cashier_id, receipt_seq, receipt_number, prev_hash, row_hash,
          status, currency, net_minor, nhil_minor, getfund_minor, vat_minor, discount_minor,
          total_minor, buyer_name, buyer_tin, fiscal_status, fiscal_sdc_id, fiscal_qr,
          is_simulation, sync_status, wc_order_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sale.id,
        sale.shiftId,
        sale.cashierId,
        sale.receiptSeq,
        sale.receiptNumber,
        sale.prevHash,
        sale.rowHash,
        sale.currency,
        sale.netMinor,
        sale.nhilMinor,
        sale.getfundMinor,
        sale.vatMinor,
        sale.discountMinor,
        sale.totalMinor,
        outboxPayload.buyerName ?? null,
        outboxPayload.buyerTin ?? null,
        sale.fiscalStatus,
        sale.fiscalSdcId,
        sale.fiscalQr,
        sale.isSimulation ? 1 : 0,
        sale.syncStatus,
        sale.wcOrderId,
        sale.createdAt,
      );

    const insertItem = this.db.prepare(
      `INSERT INTO local_sale_items (
        id, sale_id, wc_product_id, variation_id, sku_snapshot, name_snapshot,
        quantity, unit_price_minor, subtotal_minor, discount_minor, net_minor, nhil_minor, getfund_minor, vat_minor, line_total_minor
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const decrementStock = this.db.prepare(
      `UPDATE local_products
       SET cached_stock = cached_stock - ?
       WHERE wc_product_id = ? AND variation_id = ? AND manage_stock = 1 AND cached_stock >= ?`,
    );
    const checkManaged = this.db.prepare(
      'SELECT manage_stock, name FROM local_products WHERE wc_product_id = ? AND variation_id = ?',
    );

    for (const item of items) {
      const prodRow = checkManaged.get(item.wcProductId, item.variationId) as
        | { manage_stock: number; name: string }
        | undefined;
      if (prodRow && prodRow.manage_stock === 1) {
        const decRes = decrementStock.run(item.quantity, item.wcProductId, item.variationId, item.quantity);
        if (decRes.changes !== 1) {
          throw new Error(`Insufficient local stock for "${prodRow.name}"`);
        }
      }

      insertItem.run(
        crypto.randomUUID(),
        sale.id,
        item.wcProductId,
        item.variationId,
        item.sku,
        item.name,
        item.quantity,
        item.unitPriceMinor,
        item.subtotalMinor,
        item.discountMinor,
        item.netMinor,
        item.nhilMinor,
        item.getfundMinor,
        item.vatMinor,
        item.lineTotalMinor,
      );
    }

    if (payment) {
      this.db
        .prepare(
          `INSERT INTO local_payments (id, sale_id, method, amount_minor, received_minor, change_minor, provider, reference)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          payment.id,
          sale.id,
          payment.method ?? 'CASH',
          payment.amountMinor,
          payment.receivedMinor,
          payment.changeMinor,
          payment.provider ?? null,
          payment.reference ?? null,
        );
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at)
         VALUES (?, 'ORDER_CREATE', ?, ?, 'PENDING', 0, ?, ?)`,
      )
      .run(crypto.randomUUID(), sale.id, JSON.stringify(outboxPayload), now, now);
  }

  async getLastSaleHash(): Promise<{ receiptSeq: number; rowHash: string } | null> {
    const row = this.db
      .prepare('SELECT receipt_seq, row_hash FROM local_sales ORDER BY receipt_seq DESC LIMIT 1')
      .get() as { receipt_seq: number; row_hash: string } | undefined;

    if (!row) {
      return null;
    }
    return { receiptSeq: row.receipt_seq, rowHash: row.row_hash };
  }

  async nextReceiptCoordinates(): Promise<{ receiptSeq: number; prevHash: string }> {
    const last = await this.getLastSaleHash();
    if (!last) {
      return { receiptSeq: 1, prevHash: GENESIS_HASH };
    }
    return { receiptSeq: last.receiptSeq + 1, prevHash: last.rowHash };
  }

  async allocateAndSaveSaleAtomically(
    draft: SaleDraftInput,
    items: OrderLineItemPayload[],
    outboxDraft: OutboxOrderDraft,
    payment?: LocalPaymentInput,
  ): Promise<LocalSaleRecord> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const last = this.db
        .prepare('SELECT receipt_seq, row_hash FROM local_sales ORDER BY receipt_seq DESC LIMIT 1')
        .get() as { receipt_seq: number; row_hash: string } | undefined;

      const receiptSeq = last ? last.receipt_seq + 1 : 1;
      const prevHash = last ? last.row_hash : GENESIS_HASH;
      const receiptNumber = `POS-${String(receiptSeq).padStart(6, '0')}`;

      const hashBase = {
        id: draft.id,
        shiftId: draft.shiftId,
        cashierId: draft.cashierId,
        receiptSeq,
        receiptNumber,
        prevHash,
        currency: draft.currency,
        netMinor: draft.netMinor,
        nhilMinor: draft.nhilMinor,
        getfundMinor: draft.getfundMinor,
        vatMinor: draft.vatMinor,
        discountMinor: draft.discountMinor,
        totalMinor: draft.totalMinor,
        createdAt: draft.createdAt,
      };
      const rowHash = computeSaleRowHash(hashBase);

      const sale: LocalSaleRecord = {
        ...hashBase,
        rowHash,
        fiscalStatus: draft.fiscalStatus,
        fiscalSdcId: draft.fiscalSdcId,
        fiscalQr: draft.fiscalQr,
        syncStatus: draft.syncStatus,
        wcOrderId: draft.wcOrderId,
      };

      const outboxPayload: CreatePosOrderRequest = {
        ...hashBase,
        ...outboxDraft,
        rowHash,
      };

      this.insertSaleWithinTransaction(sale, items, outboxPayload, payment);
      this.db.exec('COMMIT');
      return sale;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async saveSaleAtomically(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    outboxPayload: CreatePosOrderRequest,
    payment?: LocalPaymentInput,
  ): Promise<void> {
    const expectedHash = computeSaleRowHash(sale);
    if (sale.rowHash !== expectedHash) {
      throw new Error(`Invalid rowHash for sale ${sale.id}`);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.insertSaleWithinTransaction(sale, items, outboxPayload, payment);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async markSaleSynced(saleId: string, wcOrderId: number): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare("UPDATE local_sales SET sync_status = 'SYNCED', wc_order_id = ? WHERE id = ?")
        .run(wcOrderId, saleId);
      this.db
        .prepare("UPDATE outbox_events SET status = 'SYNCED' WHERE aggregate_id = ? AND event_type = 'ORDER_CREATE'")
        .run(saleId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async getPendingOutboxCount(): Promise<number> {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM outbox_events WHERE status = 'PENDING'")
      .get() as { cnt: number };
    return row.cnt;
  }

  listSales(): LocalSaleRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM local_sales ORDER BY receipt_seq ASC')
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      shiftId: String(r.shift_id),
      cashierId: String(r.cashier_id),
      receiptSeq: Number(r.receipt_seq),
      receiptNumber: String(r.receipt_number),
      prevHash: String(r.prev_hash),
      rowHash: String(r.row_hash),
      currency: String(r.currency),
      netMinor: Number(r.net_minor),
      nhilMinor: Number(r.nhil_minor),
      getfundMinor: Number(r.getfund_minor),
      vatMinor: Number(r.vat_minor),
      discountMinor: Number(r.discount_minor),
      totalMinor: Number(r.total_minor),
      fiscalStatus: r.fiscal_status as LocalSaleRecord['fiscalStatus'],
      fiscalSdcId: r.fiscal_sdc_id ? String(r.fiscal_sdc_id) : null,
      fiscalQr: r.fiscal_qr ? String(r.fiscal_qr) : null,
      isSimulation: Number(r.is_simulation ?? 0) === 1,
      syncStatus: r.sync_status as LocalSaleRecord['syncStatus'],
      wcOrderId: r.wc_order_id !== null ? Number(r.wc_order_id) : null,
      createdAt: String(r.created_at),
    }));
  }

  upsertProducts(products: ProductChangeDto[], catalogueVersion: string): void {
    const stmt = this.db.prepare(
      `INSERT INTO local_products (
        wc_product_id, variation_id, sku, barcode, name, category, image_url, price_minor,
        tax_class, manage_stock, cached_stock, status, catalogue_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wc_product_id, variation_id) DO UPDATE SET
        sku = excluded.sku,
        barcode = excluded.barcode,
        name = excluded.name,
        category = excluded.category,
        image_url = excluded.image_url,
        price_minor = excluded.price_minor,
        tax_class = excluded.tax_class,
        manage_stock = excluded.manage_stock,
        cached_stock = excluded.cached_stock,
        status = excluded.status,
        catalogue_version = excluded.catalogue_version`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const p of products) {
        stmt.run(
          p.wcProductId,
          p.variationId,
          p.sku,
          p.barcode,
          p.name,
          p.category ?? '',
          p.imageUrl ?? null,
          p.priceMinor,
          p.taxClass,
          p.manageStock ? 1 : 0,
          p.stockQuantity,
          p.status,
          catalogueVersion,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  findProductByBarcode(barcode: string): ProductChangeDto | null {
    const row = this.db
      .prepare("SELECT * FROM local_products WHERE barcode = ? AND status = 'publish' LIMIT 1")
      .get(barcode) as Record<string, unknown> | undefined;
    return row ? this.mapProductRow(row) : null;
  }

  searchProducts(query: string, limit = 50, offset = 0): ProductChangeDto[] {
    const pattern = `%${query}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM local_products
         WHERE status = 'publish' AND (name LIKE ? OR sku LIKE ? OR barcode LIKE ?)
         ORDER BY name ASC LIMIT ? OFFSET ?`,
      )
      .all(pattern, pattern, pattern, limit, offset) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProductRow(r));
  }

  countProducts(query: string): number {
    const pattern = `%${query}%`;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM local_products
         WHERE status = 'publish' AND (name LIKE ? OR sku LIKE ? OR barcode LIKE ?)`,
      )
      .get(pattern, pattern, pattern) as { cnt: number };
    return Number(row.cnt ?? 0);
  }

  upsertCashiers(cashiers: CashierDto[], cachedAtIso: string): void {
    const stmt = this.db.prepare(
      `INSERT INTO cached_cashiers (
        id, name, surname, othernames, phone, offline_verifier, salt, role, status, failed_attempts, locked_until, cached_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        surname = excluded.surname,
        othernames = excluded.othernames,
        phone = excluded.phone,
        offline_verifier = excluded.offline_verifier,
        salt = excluded.salt,
        role = excluded.role,
        status = excluded.status,
        cached_at = excluded.cached_at,
        expires_at = excluded.expires_at`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const c of cashiers) {
        const displayName = c.name || `${c.othernames} ${c.surname}`.trim();
        stmt.run(
          c.id,
          displayName,
          c.surname ?? '',
          c.othernames ?? '',
          c.phone ?? '',
          c.offlineVerifier,
          c.salt,
          c.role,
          c.status,
          cachedAtIso,
          c.expiresAt,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getSyncCursor(streamName: string): string | null {
    const row = this.db
      .prepare('SELECT last_cursor FROM sync_cursors WHERE stream_name = ?')
      .get(streamName) as { last_cursor: string } | undefined;
    return row ? row.last_cursor : null;
  }

  getLastSyncAt(streamName: string): string | null {
    const row = this.db
      .prepare('SELECT last_success_at FROM sync_cursors WHERE stream_name = ?')
      .get(streamName) as { last_success_at: string } | undefined;
    return row ? row.last_success_at : null;
  }

  setSyncCursor(streamName: string, cursor: string, successAtIso: string): void {
    this.db
      .prepare(
        `INSERT INTO sync_cursors (stream_name, last_cursor, last_success_at)
         VALUES (?, ?, ?)
         ON CONFLICT(stream_name) DO UPDATE SET
           last_cursor = excluded.last_cursor,
           last_success_at = excluded.last_success_at`,
      )
      .run(streamName, cursor, successAtIso);
  }

  getSetting(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM local_settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO local_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  appendAuditLog(actorId: string, action: string, payload: unknown): string {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO local_audit_logs (id, actor_id, action, payload, created_at, sync_status)
         VALUES (?, ?, ?, ?, ?, 'PENDING')`,
      )
      .run(id, actorId, action, payload === undefined ? null : JSON.stringify(payload), createdAt);
    return id;
  }

  private mapProductRow(r: Record<string, unknown>): ProductChangeDto {
    return {
      wcProductId: Number(r.wc_product_id),
      variationId: Number(r.variation_id),
      sku: String(r.sku),
      barcode: String(r.barcode),
      name: String(r.name),
      category: r.category ? String(r.category) : undefined,
      imageUrl: r.image_url ? String(r.image_url) : null,
      priceMinor: Number(r.price_minor),
      taxClass: String(r.tax_class),
      manageStock: Number(r.manage_stock) === 1,
      stockQuantity: r.cached_stock !== null ? Number(r.cached_stock) : null,
      status: r.status as ProductChangeDto['status'],
      updatedAt: String(r.catalogue_version),
    };
  }
}

import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CreatePosOrderRequest, OrderLineItemPayload } from '@woopos/contracts';
import type { SqlitePosRepository } from '../../local-db/sqlite-repository.js';
import type { ConnectorClient } from './connector-client.js';
import { GraFiscalService, type GraEvatClient } from './gra-evat.js';

const REFUNDS_CURSOR_STREAM = 'refunds';
const MAX_OUTBOX_ATTEMPTS = 10;
const OUTBOX_LEASE_MS = 60_000;

export interface OutboxRunResult {
  processed: number;
  synced: number;
  failed: number;
  quarantined: number;
  refundsCreditNoted: number;
}

/**
 * Durable outbox worker that syncs local sales to WooCommerce (with timeout reconciliation),
 * retries offline GRA E-VAT invoices with idempotency, and polls admin refunds for GRA credit notes.
 */
export class OutboxWorker {
  private readonly fiscalService: GraFiscalService;
  private inFlightRun: Promise<OutboxRunResult> | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly repo: SqlitePosRepository,
    private readonly connector: ConnectorClient,
    private readonly graClient: GraEvatClient,
  ) {
    this.fiscalService = new GraFiscalService(db, graClient);
  }

  async runOnce(nowMs: number = Date.now()): Promise<OutboxRunResult> {
    if (this.inFlightRun) {
      return this.inFlightRun;
    }
    this.inFlightRun = this.executeRunOnce(nowMs).finally(() => {
      this.inFlightRun = null;
    });
    return this.inFlightRun;
  }

  private async executeRunOnce(nowMs: number): Promise<OutboxRunResult> {
    const nowIso = new Date(nowMs).toISOString();
    const leaseUntilIso = new Date(nowMs + OUTBOX_LEASE_MS).toISOString();

    let events: Array<Record<string, unknown>> = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      events = this.db
        .prepare(
          `SELECT * FROM outbox_events
           WHERE status = 'PENDING'
             AND next_attempt_at <= ?
             AND (locked_until IS NULL OR locked_until <= ?)
           ORDER BY created_at ASC
           LIMIT 25`,
        )
        .all(nowIso, nowIso) as Array<Record<string, unknown>>;

      if (events.length > 0) {
        const lockStmt = this.db.prepare('UPDATE outbox_events SET locked_until = ? WHERE id = ?');
        for (const ev of events) {
          lockStmt.run(leaseUntilIso, String(ev.id));
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    let processed = 0;
    let synced = 0;
    let failed = 0;
    let quarantined = 0;

    for (const ev of events) {
      processed++;
      const id = String(ev.id);
      const eventType = String(ev.event_type);
      const aggregateId = String(ev.aggregate_id);
      const attempts = Number(ev.attempts);

      try {
        if (eventType === 'ORDER_CREATE') {
          const payload = JSON.parse(String(ev.payload)) as CreatePosOrderRequest;
          const wcOrderId = await this.syncOrderWithReconciliation(payload);
          await this.repo.markSaleSynced(aggregateId, wcOrderId);
          synced++;
        } else if (eventType === 'GRA_INVOICE') {
          const payload = JSON.parse(String(ev.payload)) as {
            saleId: string;
            buyerName?: string;
            buyerTin?: string;
            items: OrderLineItemPayload[];
          };
          const sale = this.repo.listSales().find((s) => s.id === payload.saleId);
          if (!sale) {
            this.db.prepare("UPDATE outbox_events SET status = 'QUARANTINED', locked_until = NULL WHERE id = ?").run(id);
            this.db
              .prepare(
                `INSERT INTO fiscal_audit_logs (id, sale_id, event_type, error_message, created_at)
                 VALUES (?, ?, 'ORPHAN_QUARANTINED', ?, ?)`,
              )
              .run(
                crypto.randomUUID(),
                payload.saleId,
                'Missing local_sales record for queued GRA_INVOICE',
                new Date(nowMs).toISOString(),
              );
            quarantined++;
            continue;
          }
          await this.fiscalService.submitInvoiceIdempotent(
            sale,
            payload.items,
            payload.buyerName,
            payload.buyerTin,
          );
          this.db.prepare("UPDATE outbox_events SET status = 'SYNCED', locked_until = NULL WHERE id = ?").run(id);
          synced++;
        } else if (eventType === 'SHIFT_SYNC') {
          const payload = JSON.parse(String(ev.payload)) as Record<string, unknown>;
          await this.connector.syncShift(payload);
          this.db.prepare("UPDATE local_shifts SET sync_status = 'SYNCED' WHERE id = ?").run(aggregateId);
          this.db.prepare("UPDATE outbox_events SET status = 'SYNCED', locked_until = NULL WHERE id = ?").run(id);
          synced++;
        } else if (eventType === 'AUDIT_SYNC') {
          const payload = JSON.parse(String(ev.payload)) as Record<string, unknown>;
          await this.connector.syncAudit(payload);
          this.db.prepare("UPDATE local_audit_logs SET sync_status = 'SYNCED' WHERE id = ?").run(aggregateId);
          this.db.prepare("UPDATE outbox_events SET status = 'SYNCED', locked_until = NULL WHERE id = ?").run(id);
          synced++;
        } else if (eventType === 'CASHIER_SYNC') {
          const payload = JSON.parse(String(ev.payload)) as Record<string, unknown>;
          await this.connector.syncCashier(payload);
          this.db.prepare("UPDATE outbox_events SET status = 'SYNCED', locked_until = NULL WHERE id = ?").run(id);
          synced++;
        } else {
          // Unknown event type: quarantine and surface to operator instead of marking SYNCED.
          this.db.prepare("UPDATE outbox_events SET status = 'QUARANTINED', locked_until = NULL WHERE id = ?").run(id);
          this.repo.appendAuditLog('system', 'OUTBOX_UNKNOWN_EVENT_QUARANTINED', {
            outboxId: id,
            eventType,
            aggregateId,
          });
          quarantined++;
        }
      } catch (err) {
        failed++;
        const nextAttempts = attempts + 1;
        if (nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
          this.db
            .prepare("UPDATE outbox_events SET status = 'QUARANTINED', attempts = ?, locked_until = NULL WHERE id = ?")
            .run(nextAttempts, id);
          this.repo.appendAuditLog('system', 'OUTBOX_MAX_RETRIES_QUARANTINED', {
            outboxId: id,
            eventType,
            error: err instanceof Error ? err.message : 'Unknown error',
          });
          quarantined++;
        } else {
          const backoffMs = Math.min(5 * 60_000, 1000 * 2 ** Math.min(nextAttempts, 8));
          const nextAttemptAt = new Date(nowMs + backoffMs).toISOString();
          this.db
            .prepare('UPDATE outbox_events SET attempts = ?, next_attempt_at = ?, locked_until = NULL WHERE id = ?')
            .run(nextAttempts, nextAttemptAt, id);
          this.repo.appendAuditLog('system', 'OUTBOX_RETRY_FAILED', {
            outboxId: id,
            eventType,
            aggregateId,
            attempt: nextAttempts,
            nextAttemptAt,
            error: err instanceof Error ? err.message : 'Unknown error',
          });
        }
      }
    }

    const refundsCreditNoted = await this.pollRefundsAndSubmitCreditNotes();
    return { processed, synced, failed, quarantined, refundsCreditNoted };
  }

  getDiagnostics(): {
    pendingCount: number;
    quarantinedCount: number;
    oldestPendingAt: string | null;
    unresolvedFiscalCount: number;
  } {
    const counts = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending_cnt,
           SUM(CASE WHEN status = 'QUARANTINED' THEN 1 ELSE 0 END) AS quarantined_cnt,
           MIN(CASE WHEN status = 'PENDING' THEN created_at ELSE NULL END) AS oldest_pending
         FROM outbox_events`,
      )
      .get() as { pending_cnt: number | null; quarantined_cnt: number | null; oldest_pending: string | null };

    const unresolvedFiscal = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM fiscal_submissions
         WHERE status IN ('UNKNOWN', 'FAILED', 'REQUIRES_RECONCILIATION')`,
      )
      .get() as { cnt: number };

    return {
      pendingCount: Number(counts.pending_cnt ?? 0),
      quarantinedCount: Number(counts.quarantined_cnt ?? 0),
      oldestPendingAt: counts.oldest_pending ?? null,
      unresolvedFiscalCount: Number(unresolvedFiscal.cnt ?? 0),
    };
  }

  private async syncOrderWithReconciliation(payload: CreatePosOrderRequest): Promise<number> {
    try {
      const created = await this.connector.createOrder(payload);
      return created.wcOrderId;
    } catch {
      // Timeout / mid-flight drop recovery: check if WooCommerce already created the order.
      const existing = await this.connector.getOrderBySaleId(payload.saleId);
      return existing.wcOrderId;
    }
  }

  private async pollRefundsAndSubmitCreditNotes(): Promise<number> {
    const cursor = this.repo.getSyncCursor(REFUNDS_CURSOR_STREAM) ?? '1970-01-01T00:00:00Z';
    let count = 0;
    const alreadyProcessedStmt = this.db.prepare(
      'SELECT wc_refund_id FROM processed_refunds WHERE wc_refund_id = ?',
    );

    try {
      const res = await this.connector.getRefundChanges(cursor);
      let allSucceeded = true;

      for (const refund of res.refunds) {
        if (alreadyProcessedStmt.get(refund.wcRefundId)) {
          continue;
        }
        try {
          await this.fiscalService.submitCreditNoteIdempotent(refund);
          count++;
        } catch {
          // Stop advancing cursor so failed refund is retried next run,
          // while earlier refunds stay recorded in processed_refunds.
          allSucceeded = false;
          break;
        }
      }

      if (allSucceeded) {
        this.repo.setSyncCursor(REFUNDS_CURSOR_STREAM, res.nextCursor, new Date().toISOString());
      }
    } catch {
      // Refund polling is best-effort when offline.
    }
    return count;
  }

  /**
   * Flushes any local shifts and audit logs still marked PENDING to WordPress (/shifts and /audit).
   */
  async syncPendingShiftsAndAudits(
    terminalId: string,
  ): Promise<{ shiftsSynced: number; auditsSynced: number; stockMovementsSynced: number }> {
    let shiftsSynced = 0;
    let auditsSynced = 0;
    let stockMovementsSynced = 0;

    const pendingShifts = this.db
      .prepare(
        `SELECT id, terminal_id, cashier_id, opening_float_minor, cash_paid_out_minor, closing_cash_minor, opened_at, closed_at
         FROM local_shifts WHERE sync_status != 'SYNCED' ORDER BY opened_at ASC LIMIT 25`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const s of pendingShifts) {
      await this.connector.syncShift({
        id: String(s.id),
        terminalId: String(s.terminal_id || terminalId),
        cashierId: String(s.cashier_id),
        openingFloatMinor: Number(s.opening_float_minor ?? 0),
        cashPaidOutMinor: Number(s.cash_paid_out_minor ?? 0),
        closingCashMinor: s.closing_cash_minor === null ? null : Number(s.closing_cash_minor),
        openedAt: String(s.opened_at),
        closedAt: s.closed_at ? String(s.closed_at) : null,
      });
      this.db.prepare("UPDATE local_shifts SET sync_status = 'SYNCED' WHERE id = ?").run(String(s.id));
      shiftsSynced++;
    }

    const pendingAudits = this.db
      .prepare(
        `SELECT id, actor_id, action, payload, created_at
         FROM local_audit_logs WHERE sync_status != 'SYNCED' ORDER BY created_at ASC LIMIT 50`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const a of pendingAudits) {
      let parsedPayload: unknown = null;
      if (a.payload) {
        try {
          parsedPayload = JSON.parse(String(a.payload));
        } catch {
          parsedPayload = String(a.payload);
        }
      }
      await this.connector.syncAudit({
        id: String(a.id),
        terminalId,
        actorId: String(a.actor_id),
        action: String(a.action),
        payload: parsedPayload,
        createdAt: String(a.created_at),
      });
      this.db.prepare("UPDATE local_audit_logs SET sync_status = 'SYNCED' WHERE id = ?").run(String(a.id));
      auditsSynced++;
    }

    const pendingStock = this.db
      .prepare(
        `SELECT id, wc_product_id, variation_id, movement_type, delta_qty, reason, actor_id, created_at
         FROM local_stock_movements WHERE sync_status != 'SYNCED' ORDER BY created_at ASC LIMIT 50`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const m of pendingStock) {
      await this.connector.syncStockMovement({
        id: String(m.id),
        terminalId,
        wcProductId: Number(m.wc_product_id),
        variationId: Number(m.variation_id),
        movementType: String(m.movement_type),
        deltaQty: Number(m.delta_qty),
        reason: String(m.reason),
        actorId: String(m.actor_id),
        createdAt: String(m.created_at),
      });
      this.db.prepare("UPDATE local_stock_movements SET sync_status = 'SYNCED' WHERE id = ?").run(String(m.id));
      stockMovementsSynced++;
    }

    return { shiftsSynced, auditsSynced, stockMovementsSynced };
  }
}

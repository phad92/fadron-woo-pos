import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CreatePosOrderRequest, OrderLineItemPayload } from '@woopos/contracts';
import type { SqlitePosRepository } from '../../local-db/sqlite-repository.js';
import type { ConnectorClient } from './connector-client.js';
import type { GraEvatClient } from './gra-evat.js';

const REFUNDS_CURSOR_STREAM = 'refunds';
const MAX_OUTBOX_ATTEMPTS = 10;

export interface OutboxRunResult {
  processed: number;
  synced: number;
  failed: number;
  quarantined: number;
  refundsCreditNoted: number;
}

/**
 * Durable outbox worker that syncs local sales to WooCommerce (with timeout reconciliation),
 * retries offline GRA E-VAT invoices, and polls admin refunds for GRA credit notes.
 */
export class OutboxWorker {
  constructor(
    private readonly db: DatabaseSync,
    private readonly repo: SqlitePosRepository,
    private readonly connector: ConnectorClient,
    private readonly graClient: GraEvatClient,
  ) {}

  async runOnce(nowMs: number = Date.now()): Promise<OutboxRunResult> {
    const nowIso = new Date(nowMs).toISOString();
    const events = this.db
      .prepare(
        `SELECT * FROM outbox_events
         WHERE status = 'PENDING' AND next_attempt_at <= ?
         ORDER BY created_at ASC
         LIMIT 25`,
      )
      .all(nowIso) as Array<Record<string, unknown>>;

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
            this.db.prepare("UPDATE outbox_events SET status = 'QUARANTINED' WHERE id = ?").run(id);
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
          const res = await this.graClient.submitInvoice(
            sale,
            payload.items,
            payload.buyerName,
            payload.buyerTin,
          );
          this.db
            .prepare("UPDATE local_sales SET fiscal_status = 'SIGNED', fiscal_sdc_id = ?, fiscal_qr = ? WHERE id = ?")
            .run(res.sdcId, res.qrPayload, sale.id);
          this.db
            .prepare(
              `INSERT INTO fiscal_audit_logs (id, sale_id, event_type, sdc_id, qr_payload, created_at)
               VALUES (?, ?, 'SIGNED', ?, ?, ?)`,
            )
            .run(crypto.randomUUID(), sale.id, res.sdcId, res.qrPayload, new Date(nowMs).toISOString());
          this.db.prepare("UPDATE outbox_events SET status = 'SYNCED' WHERE id = ?").run(id);
          synced++;
        } else if (eventType === 'SHIFT_SYNC' || eventType === 'AUDIT_SYNC') {
          this.db.prepare("UPDATE outbox_events SET status = 'SYNCED' WHERE id = ?").run(id);
          synced++;
        } else {
          // Unknown event type: quarantine and surface to operator instead of marking SYNCED.
          this.db.prepare("UPDATE outbox_events SET status = 'QUARANTINED' WHERE id = ?").run(id);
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
            .prepare("UPDATE outbox_events SET status = 'QUARANTINED', attempts = ? WHERE id = ?")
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
            .prepare('UPDATE outbox_events SET attempts = ?, next_attempt_at = ? WHERE id = ?')
            .run(nextAttempts, nextAttemptAt, id);
        }
      }
    }

    const refundsCreditNoted = await this.pollRefundsAndSubmitCreditNotes();
    return { processed, synced, failed, quarantined, refundsCreditNoted };
  }

  getDiagnostics(): { pendingCount: number; quarantinedCount: number; oldestPendingAt: string | null } {
    const counts = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending_cnt,
           SUM(CASE WHEN status = 'QUARANTINED' THEN 1 ELSE 0 END) AS quarantined_cnt,
           MIN(CASE WHEN status = 'PENDING' THEN created_at ELSE NULL END) AS oldest_pending
         FROM outbox_events`,
      )
      .get() as { pending_cnt: number | null; quarantined_cnt: number | null; oldest_pending: string | null };

    return {
      pendingCount: Number(counts.pending_cnt ?? 0),
      quarantinedCount: Number(counts.quarantined_cnt ?? 0),
      oldestPendingAt: counts.oldest_pending ?? null,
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
    const markProcessedStmt = this.db.prepare(
      'INSERT INTO processed_refunds (wc_refund_id, sale_id, sdc_id, processed_at) VALUES (?, ?, ?, ?)',
    );

    try {
      const res = await this.connector.getRefundChanges(cursor);
      let allSucceeded = true;

      for (const refund of res.refunds) {
        if (alreadyProcessedStmt.get(refund.wcRefundId)) {
          continue;
        }
        try {
          const cn = await this.graClient.submitCreditNote(refund);
          markProcessedStmt.run(
            refund.wcRefundId,
            refund.saleId,
            cn.sdcId,
            new Date().toISOString(),
          );
          this.repo.appendAuditLog('system', 'GRA_CREDIT_NOTE', {
            wcRefundId: refund.wcRefundId,
            saleId: refund.saleId,
            amountMinor: refund.amountMinor,
            sdcId: cn.sdcId,
          });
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
}

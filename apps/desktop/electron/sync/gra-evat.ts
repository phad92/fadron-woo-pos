import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LocalSaleRecord, OrderLineItemPayload, RefundChangeDto } from '@woopos/contracts';

export interface GraFiscalResponse {
  sdcId: string;
  qrPayload: string;
  signedAt: string;
  isSimulation?: boolean;
}

export interface GraEvatClient {
  submitInvoice(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    buyerName?: string,
    buyerTin?: string,
    submissionRef?: string,
  ): Promise<GraFiscalResponse>;
  submitCreditNote(refund: RefundChangeDto, submissionRef?: string): Promise<GraFiscalResponse>;
  reconcileInvoice?(submissionRef: string): Promise<GraFiscalResponse | null>;
  reconcileCreditNote?(submissionRef: string): Promise<GraFiscalResponse | null>;
}

function validateGraResponse(raw: unknown): GraFiscalResponse {
  const data = raw as Partial<GraFiscalResponse> | null;
  if (
    !data ||
    typeof data.sdcId !== 'string' ||
    !data.sdcId.trim() ||
    typeof data.qrPayload !== 'string' ||
    !data.qrPayload.trim()
  ) {
    throw new Error('Invalid GRA E-VAT response: missing sdcId or qrPayload');
  }
  return {
    sdcId: data.sdcId.trim(),
    qrPayload: data.qrPayload.trim(),
    signedAt: typeof data.signedAt === 'string' && data.signedAt ? data.signedAt : new Date().toISOString(),
  };
}

/**
 * HTTP client for GRA E-VAT VSDC/VCIS API (configured once staging credentials arrive).
 */
export class HttpGraEvatClient implements GraEvatClient {
  constructor(
    private readonly baseUrl: string,
    private readonly securityKey: string,
    private readonly timeoutMs = 4000,
  ) {}

  async submitInvoice(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    buyerName?: string,
    buyerTin?: string,
    submissionRef = `GRA-INV-${sale.id}`,
  ): Promise<GraFiscalResponse> {
    return this.post(
      '/invoices',
      {
        submissionRef,
        invoiceNumber: sale.receiptNumber,
        currency: sale.currency,
        netMinor: sale.netMinor,
        nhilMinor: sale.nhilMinor,
        getfundMinor: sale.getfundMinor,
        vatMinor: sale.vatMinor,
        totalMinor: sale.totalMinor,
        buyerName,
        buyerTin,
        items,
      },
      submissionRef,
    );
  }

  async submitCreditNote(
    refund: RefundChangeDto,
    submissionRef = `GRA-CN-${refund.wcRefundId}-${refund.saleId}`,
  ): Promise<GraFiscalResponse> {
    return this.post('/credit-notes', { ...refund, submissionRef }, submissionRef);
  }

  async reconcileInvoice(submissionRef: string): Promise<GraFiscalResponse | null> {
    return this.getByRef(`/invoices/by-ref/${encodeURIComponent(submissionRef)}`);
  }

  async reconcileCreditNote(submissionRef: string): Promise<GraFiscalResponse | null> {
    return this.getByRef(`/credit-notes/by-ref/${encodeURIComponent(submissionRef)}`);
  }

  private async getByRef(path: string): Promise<GraFiscalResponse | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        method: 'GET',
        headers: {
          'X-GRA-Security-Key': this.securityKey,
        },
        signal: controller.signal,
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        throw new Error(`GRA E-VAT reconcile HTTP ${res.status}`);
      }
      return validateGraResponse(await res.json());
    } finally {
      clearTimeout(timer);
    }
  }

  private async post(path: string, body: unknown, idempotencyKey: string): Promise<GraFiscalResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GRA-Security-Key': this.securityKey,
          'X-Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`GRA E-VAT HTTP ${res.status}: ${await res.text()}`);
      }
      return validateGraResponse(await res.json());
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Deterministic stub GRA client for offline/staging simulation until GRA credentials are issued.
 * Guarded against construction in production mode.
 */
export class StubGraEvatClient implements GraEvatClient {
  constructor(private readonly simulateOffline = false) {
    if (process.env.WOOPOS_ENV === 'production') {
      throw new Error('StubGraEvatClient cannot be constructed in production mode');
    }
  }

  async submitInvoice(sale: LocalSaleRecord): Promise<GraFiscalResponse> {
    if (this.simulateOffline) {
      throw new Error('GRA E-VAT unreachable (simulated offline)');
    }
    const digest = crypto.createHash('sha256').update(sale.receiptNumber).digest('hex').slice(0, 12).toUpperCase();
    return {
      sdcId: `SDC-${digest}`,
      qrPayload: `https://evat.gra.gov.gh/verify?sdc=SDC-${digest}&rcpt=${encodeURIComponent(sale.receiptNumber)}&tot=${sale.totalMinor}&mode=SIMULATION`,
      signedAt: new Date().toISOString(),
      isSimulation: true,
    };
  }

  async submitCreditNote(refund: RefundChangeDto): Promise<GraFiscalResponse> {
    if (this.simulateOffline) {
      throw new Error('GRA E-VAT unreachable (simulated offline)');
    }
    return {
      sdcId: `SDC-CN-${refund.wcRefundId}`,
      qrPayload: `https://evat.gra.gov.gh/verify?cn=${refund.wcRefundId}&amt=${refund.amountMinor}&mode=SIMULATION`,
      signedAt: new Date().toISOString(),
      isSimulation: true,
    };
  }
}

export type FiscalSubmissionStatus =
  | 'PENDING'
  | 'SUBMITTING'
  | 'UNKNOWN'
  | 'SIGNED'
  | 'FAILED'
  | 'REQUIRES_RECONCILIATION';

/**
 * Manages online GRA E-VAT signing, idempotent submission tracking, timeout reconciliation,
 * and durable offline queue fallback in SQLite, recording an immutable fiscal_audit_logs trail.
 */
export class GraFiscalService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly client: GraEvatClient,
  ) {}

  private recordFiscalAudit(
    saleId: string,
    eventType:
      | 'ATTEMPT'
      | 'SIGNED'
      | 'OFFLINE_QUEUED'
      | 'ORPHAN_QUARANTINED'
      | 'CREDIT_NOTE'
      | 'RECONCILED'
      | 'REQUIRES_RECONCILIATION',
    details: { sdcId?: string; qrPayload?: string; errorMessage?: string } = {},
  ): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_audit_logs (id, sale_id, event_type, sdc_id, qr_payload, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        saleId,
        eventType,
        details.sdcId ?? null,
        details.qrPayload ?? null,
        details.errorMessage ?? null,
        new Date().toISOString(),
      );
  }

  private getOrCreateSubmission(
    submissionRef: string,
    documentType: 'INVOICE' | 'CREDIT_NOTE',
    aggregateId: string,
  ): { status: FiscalSubmissionStatus; sdcId: string | null; qrPayload: string | null } {
    const existing = this.db
      .prepare('SELECT status, sdc_id, qr_payload FROM fiscal_submissions WHERE submission_ref = ?')
      .get(submissionRef) as
      | { status: FiscalSubmissionStatus; sdc_id: string | null; qr_payload: string | null }
      | undefined;
    if (existing) {
      return { status: existing.status, sdcId: existing.sdc_id, qrPayload: existing.qr_payload };
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO fiscal_submissions (id, submission_ref, document_type, aggregate_id, status, updated_at, created_at)
         VALUES (?, ?, ?, ?, 'PENDING', ?, ?)`,
      )
      .run(crypto.randomUUID(), submissionRef, documentType, aggregateId, now, now);
    return { status: 'PENDING', sdcId: null, qrPayload: null };
  }

  private setSubmissionStatus(
    submissionRef: string,
    status: FiscalSubmissionStatus,
    details: { sdcId?: string; qrPayload?: string; errorMessage?: string } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE fiscal_submissions
         SET status = ?, sdc_id = COALESCE(?, sdc_id), qr_payload = COALESCE(?, qr_payload), error_message = ?, updated_at = ?
         WHERE submission_ref = ?`,
      )
      .run(
        status,
        details.sdcId ?? null,
        details.qrPayload ?? null,
        details.errorMessage ?? null,
        new Date().toISOString(),
        submissionRef,
      );
  }

  async submitInvoiceIdempotent(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    buyerName?: string,
    buyerTin?: string,
  ): Promise<GraFiscalResponse> {
    const submissionRef = `GRA-INV-${sale.id}`;
    const existing = this.getOrCreateSubmission(submissionRef, 'INVOICE', sale.id);

    if (existing.status === 'SIGNED' && existing.sdcId && existing.qrPayload) {
      this.db
        .prepare("UPDATE local_sales SET fiscal_status = 'SIGNED', fiscal_sdc_id = ?, fiscal_qr = ? WHERE id = ?")
        .run(existing.sdcId, existing.qrPayload, sale.id);
      return { sdcId: existing.sdcId, qrPayload: existing.qrPayload, signedAt: new Date().toISOString() };
    }

    if (
      existing.status === 'SUBMITTING' ||
      existing.status === 'UNKNOWN' ||
      existing.status === 'REQUIRES_RECONCILIATION'
    ) {
      if (this.client.reconcileInvoice) {
        try {
          const reconciled = await this.client.reconcileInvoice(submissionRef);
          if (reconciled) {
            this.persistSignedInvoice(sale.id, submissionRef, reconciled, 'RECONCILED');
            return reconciled;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Reconciliation failed';
          this.setSubmissionStatus(submissionRef, 'REQUIRES_RECONCILIATION', { errorMessage: msg });
          this.recordFiscalAudit(sale.id, 'REQUIRES_RECONCILIATION', { errorMessage: msg });
          throw err;
        }
      }
    }

    this.setSubmissionStatus(submissionRef, 'SUBMITTING');
    this.recordFiscalAudit(sale.id, 'ATTEMPT');
    try {
      const res = await this.client.submitInvoice(sale, items, buyerName, buyerTin, submissionRef);
      this.persistSignedInvoice(sale.id, submissionRef, res, 'SIGNED');
      return res;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown GRA E-VAT error';
      const isExplicitClientReject = /HTTP 4\d\d/.test(errorMessage);
      this.setSubmissionStatus(submissionRef, isExplicitClientReject ? 'FAILED' : 'UNKNOWN', {
        errorMessage,
      });
      throw err;
    }
  }

  private persistSignedInvoice(
    saleId: string,
    submissionRef: string,
    res: GraFiscalResponse,
    auditType: 'SIGNED' | 'RECONCILED',
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.setSubmissionStatus(submissionRef, 'SIGNED', { sdcId: res.sdcId, qrPayload: res.qrPayload });
      this.db
        .prepare("UPDATE local_sales SET fiscal_status = 'SIGNED', fiscal_sdc_id = ?, fiscal_qr = ? WHERE id = ?")
        .run(res.sdcId, res.qrPayload, saleId);
      this.recordFiscalAudit(saleId, auditType, { sdcId: res.sdcId, qrPayload: res.qrPayload });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async submitCreditNoteIdempotent(refund: RefundChangeDto): Promise<GraFiscalResponse> {
    const submissionRef = `GRA-CN-${refund.wcRefundId}-${refund.saleId}`;
    const existing = this.getOrCreateSubmission(submissionRef, 'CREDIT_NOTE', String(refund.wcRefundId));

    if (existing.status === 'SIGNED' && existing.sdcId && existing.qrPayload) {
      this.persistSignedCreditNote(refund, submissionRef, {
        sdcId: existing.sdcId,
        qrPayload: existing.qrPayload,
        signedAt: new Date().toISOString(),
      });
      return { sdcId: existing.sdcId, qrPayload: existing.qrPayload, signedAt: new Date().toISOString() };
    }

    if (
      existing.status === 'SUBMITTING' ||
      existing.status === 'UNKNOWN' ||
      existing.status === 'REQUIRES_RECONCILIATION'
    ) {
      if (this.client.reconcileCreditNote) {
        try {
          const reconciled = await this.client.reconcileCreditNote(submissionRef);
          if (reconciled) {
            this.persistSignedCreditNote(refund, submissionRef, reconciled);
            return reconciled;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Credit note reconciliation failed';
          this.setSubmissionStatus(submissionRef, 'REQUIRES_RECONCILIATION', { errorMessage: msg });
          this.recordFiscalAudit(refund.saleId, 'REQUIRES_RECONCILIATION', { errorMessage: msg });
          throw err;
        }
      }
    }

    this.setSubmissionStatus(submissionRef, 'SUBMITTING');
    try {
      const res = await this.client.submitCreditNote(refund, submissionRef);
      this.persistSignedCreditNote(refund, submissionRef, res);
      return res;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown GRA E-VAT error';
      const isExplicitClientReject = /HTTP 4\d\d/.test(errorMessage);
      this.setSubmissionStatus(submissionRef, isExplicitClientReject ? 'FAILED' : 'UNKNOWN', {
        errorMessage,
      });
      throw err;
    }
  }

  private persistSignedCreditNote(
    refund: RefundChangeDto,
    submissionRef: string,
    res: GraFiscalResponse,
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.setSubmissionStatus(submissionRef, 'SIGNED', { sdcId: res.sdcId, qrPayload: res.qrPayload });
      this.db
        .prepare(
          `INSERT OR IGNORE INTO processed_refunds (wc_refund_id, sale_id, sdc_id, processed_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(refund.wcRefundId, refund.saleId, res.sdcId, new Date().toISOString());
      this.recordFiscalAudit(refund.saleId, 'CREDIT_NOTE', { sdcId: res.sdcId, qrPayload: res.qrPayload });
      this.db
        .prepare(
          `INSERT INTO local_audit_logs (id, actor_id, action, payload, created_at)
           VALUES (?, 'system', 'GRA_CREDIT_NOTE', ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          JSON.stringify({
            wcRefundId: refund.wcRefundId,
            saleId: refund.saleId,
            amountMinor: refund.amountMinor,
            sdcId: res.sdcId,
          }),
          new Date().toISOString(),
        );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async fiscalizeSale(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    buyerName?: string,
    buyerTin?: string,
  ): Promise<LocalSaleRecord> {
    try {
      const res = await this.submitInvoiceIdempotent(sale, items, buyerName, buyerTin);
      return {
        ...sale,
        fiscalStatus: 'SIGNED',
        fiscalSdcId: res.sdcId,
        fiscalQr: res.qrPayload,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown GRA E-VAT error';
      // Queue for offline retry within GRA allowance without blocking the cash sale.
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at)
           VALUES (?, 'GRA_INVOICE', ?, ?, 'PENDING', 0, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          sale.id,
          JSON.stringify({ saleId: sale.id, buyerName, buyerTin, items }),
          now,
          now,
        );
      this.recordFiscalAudit(sale.id, 'OFFLINE_QUEUED', { errorMessage });
      return sale;
    }
  }
}

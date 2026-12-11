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
    isSimulation: Boolean(data.isSimulation),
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
 * Fail-closed GRA client used in production when GRA E-VAT credentials have not
 * yet been configured in Settings (or `.env`). Keeps sales queued offline without
 * issuing simulated fiscal codes.
 */
export class UnconfiguredGraEvatClient implements GraEvatClient {
  async submitInvoice(): Promise<GraFiscalResponse> {
    throw new Error('GRA E-VAT is not configured. Enter GRA E-VAT Endpoint URL and API Key in Settings.');
  }

  async submitCreditNote(): Promise<GraFiscalResponse> {
    throw new Error('GRA E-VAT is not configured. Enter GRA E-VAT Endpoint URL and API Key in Settings.');
  }
}

/**
 * Mutable wrapper allowing Settings updates to swap the active GRA E-VAT client at runtime.
 */
export class ConfigurableGraEvatClient implements GraEvatClient {
  constructor(private current: GraEvatClient) {}

  setClient(next: GraEvatClient): void {
    this.current = next;
  }

  submitInvoice(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    buyerName?: string,
    buyerTin?: string,
    submissionRef?: string,
  ): Promise<GraFiscalResponse> {
    return this.current.submitInvoice(sale, items, buyerName, buyerTin, submissionRef);
  }

  submitCreditNote(refund: RefundChangeDto, submissionRef?: string): Promise<GraFiscalResponse> {
    return this.current.submitCreditNote(refund, submissionRef);
  }

  reconcileInvoice(submissionRef: string): Promise<GraFiscalResponse | null> {
    return this.current.reconcileInvoice ? this.current.reconcileInvoice(submissionRef) : Promise.resolve(null);
  }

  reconcileCreditNote(submissionRef: string): Promise<GraFiscalResponse | null> {
    return this.current.reconcileCreditNote ? this.current.reconcileCreditNote(submissionRef) : Promise.resolve(null);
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

export type MockGraScenario =
  | 'accepted'
  | 'rejected'
  | 'timeout'
  | 'unavailable'
  | 'uncertain'
  | 'duplicate';

/**
 * Deterministic Track 1 mock GRA provider for testing all fiscal scenarios
 * (accepted, rejected, timeout, unavailable, uncertain-outcome, duplicate) without live GRA access.
 * Guarded against construction in production mode.
 */
export class MockGraEvatClient implements GraEvatClient {
  private readonly acceptedInvoices = new Map<string, GraFiscalResponse>();
  private readonly acceptedCreditNotes = new Map<string, GraFiscalResponse>();
  public scenario: MockGraScenario;

  constructor(scenario: MockGraScenario = 'accepted') {
    if (process.env.WOOPOS_ENV === 'production') {
      throw new Error('MockGraEvatClient cannot be constructed in production mode');
    }
    this.scenario = scenario;
  }

  async submitInvoice(
    sale: LocalSaleRecord,
    _items: OrderLineItemPayload[],
    _buyerName?: string,
    _buyerTin?: string,
    submissionRef = `GRA-INV-${sale.id}`,
  ): Promise<GraFiscalResponse> {
    if (this.scenario === 'rejected') {
      throw new Error('GRA E-VAT HTTP 400: Invalid invoice payload (mock)');
    }
    if (this.scenario === 'unavailable') {
      throw new Error('GRA E-VAT HTTP 503: Service unavailable (mock)');
    }
    if (this.scenario === 'timeout') {
      throw new Error('GRA E-VAT request timed out (mock)');
    }
    const existing = this.acceptedInvoices.get(submissionRef);
    if (existing && this.scenario === 'duplicate') {
      throw new Error(`GRA E-VAT HTTP 409: Duplicate submissionRef ${submissionRef} (mock)`);
    }
    const digest = crypto.createHash('sha256').update(submissionRef).digest('hex').slice(0, 10).toUpperCase();
    const res: GraFiscalResponse = {
      sdcId: `SDC-SIM-${digest}`,
      qrPayload: `https://evat.gra.gov.gh/verify?sdc=SDC-SIM-${digest}&rcpt=${encodeURIComponent(sale.receiptNumber)}&mode=SIMULATION`,
      signedAt: new Date().toISOString(),
      isSimulation: true,
    };
    this.acceptedInvoices.set(submissionRef, res);
    if (this.scenario === 'uncertain') {
      throw new Error('GRA E-VAT connection reset after remote accept (mock)');
    }
    return res;
  }

  async reconcileInvoice(submissionRef: string): Promise<GraFiscalResponse | null> {
    return this.acceptedInvoices.get(submissionRef) ?? null;
  }

  async submitCreditNote(
    refund: RefundChangeDto,
    submissionRef = `GRA-CN-${refund.wcRefundId}-${refund.saleId}`,
  ): Promise<GraFiscalResponse> {
    if (this.scenario === 'rejected') {
      throw new Error('GRA E-VAT HTTP 400: Invalid credit note (mock)');
    }
    if (this.scenario === 'unavailable' || this.scenario === 'timeout') {
      throw new Error(`GRA E-VAT ${this.scenario} (mock)`);
    }
    const res: GraFiscalResponse = {
      sdcId: `SDC-SIM-CN-${refund.wcRefundId}`,
      qrPayload: `https://evat.gra.gov.gh/verify?cn=${refund.wcRefundId}&amt=${refund.amountMinor}&mode=SIMULATION`,
      signedAt: new Date().toISOString(),
      isSimulation: true,
    };
    this.acceptedCreditNotes.set(submissionRef, res);
    if (this.scenario === 'uncertain') {
      throw new Error('GRA E-VAT connection reset after credit note accept (mock)');
    }
    return res;
  }

  async reconcileCreditNote(submissionRef: string): Promise<GraFiscalResponse | null> {
    return this.acceptedCreditNotes.get(submissionRef) ?? null;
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
    details: { sdcId?: string; qrPayload?: string; isSimulation?: boolean; errorMessage?: string } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE fiscal_submissions
         SET status = ?,
             sdc_id = COALESCE(?, sdc_id),
             qr_payload = COALESCE(?, qr_payload),
             is_simulation = MAX(is_simulation, ?),
             error_message = ?,
             updated_at = ?
         WHERE submission_ref = ?`,
      )
      .run(
        status,
        details.sdcId ?? null,
        details.qrPayload ?? null,
        details.isSimulation ? 1 : 0,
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
    const isSim = res.isSimulation ? 1 : 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.setSubmissionStatus(submissionRef, 'SIGNED', {
        sdcId: res.sdcId,
        qrPayload: res.qrPayload,
        isSimulation: Boolean(res.isSimulation),
      });
      this.db
        .prepare(
          "UPDATE local_sales SET fiscal_status = 'SIGNED', fiscal_sdc_id = ?, fiscal_qr = ?, is_simulation = ? WHERE id = ?",
        )
        .run(res.sdcId, res.qrPayload, isSim, saleId);

      // P1-02: Propagate signed fiscal metadata to any pending ORDER_CREATE outbox payload.
      const pendingOrder = this.db
        .prepare(
          "SELECT id, payload FROM outbox_events WHERE aggregate_id = ? AND event_type = 'ORDER_CREATE' AND status = 'PENDING' LIMIT 1",
        )
        .get(saleId) as { id: string; payload: string } | undefined;
      if (pendingOrder) {
        try {
          const parsed = JSON.parse(pendingOrder.payload) as Record<string, unknown>;
          parsed.fiscalStatus = 'SIGNED';
          parsed.fiscalSdcId = res.sdcId;
          parsed.fiscalQr = res.qrPayload;
          this.db.prepare('UPDATE outbox_events SET payload = ? WHERE id = ?').run(
            JSON.stringify(parsed),
            pendingOrder.id,
          );
        } catch {
          // Leave payload intact if non-JSON
        }
      }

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
        isSimulation: Boolean(res.isSimulation),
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

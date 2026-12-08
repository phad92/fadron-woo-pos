import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LocalSaleRecord, OrderLineItemPayload, RefundChangeDto } from '@woopos/contracts';

export interface GraFiscalResponse {
  sdcId: string;
  qrPayload: string;
  signedAt: string;
}

export interface GraEvatClient {
  submitInvoice(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    buyerName?: string,
    buyerTin?: string,
  ): Promise<GraFiscalResponse>;
  submitCreditNote(refund: RefundChangeDto): Promise<GraFiscalResponse>;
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
  ): Promise<GraFiscalResponse> {
    return this.post('/invoices', {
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
    });
  }

  async submitCreditNote(refund: RefundChangeDto): Promise<GraFiscalResponse> {
    return this.post('/credit-notes', refund);
  }

  private async post(path: string, body: unknown): Promise<GraFiscalResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GRA-Security-Key': this.securityKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`GRA E-VAT HTTP ${res.status}: ${await res.text()}`);
      }
      return (await res.json()) as GraFiscalResponse;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Deterministic stub GRA client for offline/staging simulation until GRA credentials are issued.
 */
export class StubGraEvatClient implements GraEvatClient {
  constructor(private readonly simulateOffline = false) {}

  async submitInvoice(sale: LocalSaleRecord): Promise<GraFiscalResponse> {
    if (this.simulateOffline) {
      throw new Error('GRA E-VAT unreachable (simulated offline)');
    }
    const digest = crypto.createHash('sha256').update(sale.receiptNumber).digest('hex').slice(0, 12).toUpperCase();
    return {
      sdcId: `SDC-${digest}`,
      qrPayload: `https://evat.gra.gov.gh/verify?sdc=SDC-${digest}&rcpt=${encodeURIComponent(sale.receiptNumber)}&tot=${sale.totalMinor}`,
      signedAt: new Date().toISOString(),
    };
  }

  async submitCreditNote(refund: RefundChangeDto): Promise<GraFiscalResponse> {
    if (this.simulateOffline) {
      throw new Error('GRA E-VAT unreachable (simulated offline)');
    }
    return {
      sdcId: `SDC-CN-${refund.wcRefundId}`,
      qrPayload: `https://evat.gra.gov.gh/verify?cn=${refund.wcRefundId}&amt=${refund.amountMinor}`,
      signedAt: new Date().toISOString(),
    };
  }
}

/**
 * Manages online GRA E-VAT signing and durable offline queue fallback in SQLite,
 * recording an immutable fiscal_audit_logs trail for every transition.
 */
export class GraFiscalService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly client: GraEvatClient,
  ) {}

  private recordFiscalAudit(
    saleId: string,
    eventType: 'ATTEMPT' | 'SIGNED' | 'OFFLINE_QUEUED' | 'ORPHAN_QUARANTINED' | 'CREDIT_NOTE',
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

  async fiscalizeSale(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    buyerName?: string,
    buyerTin?: string,
  ): Promise<LocalSaleRecord> {
    this.recordFiscalAudit(sale.id, 'ATTEMPT');
    try {
      const res = await this.client.submitInvoice(sale, items, buyerName, buyerTin);
      this.db
        .prepare(
          `UPDATE local_sales
           SET fiscal_status = 'SIGNED', fiscal_sdc_id = ?, fiscal_qr = ?
           WHERE id = ?`,
        )
        .run(res.sdcId, res.qrPayload, sale.id);

      this.recordFiscalAudit(sale.id, 'SIGNED', {
        sdcId: res.sdcId,
        qrPayload: res.qrPayload,
      });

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

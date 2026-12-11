import crypto from 'node:crypto';
import type {
  BootstrapResponse,
  CashierDto,
  CreatePosOrderRequest,
  CreatePosOrderResponse,
  ProductChangeDto,
  RefundChangeDto,
} from '@woopos/contracts';

export interface ConnectorClientConfig {
  baseUrl: string;
  terminalId: string;
  hmacSecret: string;
  timeoutMs?: number;
}

export interface SyncedOrderHistoryLineDto {
  wcProductId: number;
  variationId: number;
  sku: string;
  name: string;
  quantity: number;
  unitPriceMinor: number;
  subtotalMinor: number;
  discountMinor: number;
  netMinor: number;
  nhilMinor: number;
  getfundMinor: number;
  vatMinor: number;
  lineTotalMinor: number;
}

export interface SyncedOrderHistoryItemDto {
  saleId: string;
  wcOrderId: number;
  receiptNumber: string;
  receiptSeq: number;
  terminalId: string;
  cashierId: string;
  paymentMethod: 'CASH' | 'MOMO';
  paymentProvider?: string;
  paymentReference?: string;
  fiscalSdcId: string | null;
  fiscalStatus: 'SIGNED' | 'PENDING';
  buyerName?: string;
  buyerTin?: string;
  subtotalMinor: number;
  discountMinor: number;
  netMinor: number;
  nhilMinor: number;
  getfundMinor: number;
  vatMinor: number;
  totalMinor: number;
  createdAt: string;
  items: SyncedOrderHistoryLineDto[];
}

export interface OrderHistoryResponseDto {
  orders: SyncedOrderHistoryItemDto[];
  page: number;
  hasMore: boolean;
}

export class ConnectorHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly route: string,
    public readonly bodyText: string,
  ) {
    super(`Connector HTTP ${status} on ${route}: ${bodyText.slice(0, 200)}`);
    this.name = 'ConnectorHttpError';
  }
}

/**
 * Signed HMAC-SHA256 client for the WooPOS Connector WordPress REST API (/wp-json/woopos/v1/*).
 */
export class ConnectorClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly config: ConnectorClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? 10_000;
  }

  async bootstrap(page = 1): Promise<BootstrapResponse> {
    const qs = page > 1 ? new URLSearchParams({ page: String(page) }).toString() : undefined;
    return this.request<BootstrapResponse>('GET', '/woopos/v1/bootstrap', undefined, qs);
  }

  async getCashiers(): Promise<{ cashiers: CashierDto[]; serverTime: string }> {
    return this.request<{ cashiers: CashierDto[]; serverTime: string }>('GET', '/woopos/v1/cashiers');
  }

  async getProductChanges(
    cursor: string,
    page = 1,
  ): Promise<{ products: ProductChangeDto[]; nextCursor: string; hasMore?: boolean; nextPage?: number }> {
    const qs = new URLSearchParams({ cursor, page: String(page) }).toString();
    return this.request<{ products: ProductChangeDto[]; nextCursor: string; hasMore?: boolean; nextPage?: number }>(
      'GET',
      '/woopos/v1/products/changes',
      undefined,
      qs,
    );
  }

  async createOrder(payload: CreatePosOrderRequest): Promise<CreatePosOrderResponse> {
    return this.request<CreatePosOrderResponse>('POST', '/woopos/v1/orders', payload);
  }

  async getOrderBySaleId(saleId: string): Promise<{ saleId: string; wcOrderId: number; wcTotalMinor: number }> {
    return this.request('GET', `/woopos/v1/orders/by-sale/${encodeURIComponent(saleId)}`);
  }

  async getOrderHistory(terminalId: string, page = 1): Promise<OrderHistoryResponseDto> {
    const qs = new URLSearchParams({ terminal_id: terminalId, page: String(page) }).toString();
    return this.request<OrderHistoryResponseDto>('GET', '/woopos/v1/orders/history', undefined, qs);
  }

  async getRefundChanges(cursor: string): Promise<{ refunds: RefundChangeDto[]; nextCursor: string }> {
    const qs = new URLSearchParams({ cursor }).toString();
    return this.request('GET', '/woopos/v1/refunds/changes', undefined, qs);
  }

  async syncShift(payload: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.request('POST', '/woopos/v1/shifts', payload);
  }

  async syncAudit(payload: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.request('POST', '/woopos/v1/audit', payload);
  }

  async syncCashier(payload: Record<string, unknown>): Promise<{ ok: boolean; wpUserId?: string; id?: string }> {
    return this.request('POST', '/woopos/v1/cashiers', payload);
  }

  async syncStockMovement(payload: Record<string, unknown>): Promise<{ ok: boolean; alreadyApplied?: boolean }> {
    return this.request('POST', '/woopos/v1/stock-adjust', payload);
  }

  private async request<T>(method: 'GET' | 'POST', route: string, payload?: unknown, query?: string): Promise<T> {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomUUID();
    const canonicalQuery = query
      ? (() => {
          const p = new URLSearchParams(query);
          p.sort();
          return p.toString().replace(/\+/g, '%20');
        })()
      : '';
    const canonical = [timestamp, nonce, this.config.terminalId, method, route, canonicalQuery, body].join('.');
    const signature = crypto
      .createHmac('sha256', this.config.hmacSecret)
      .update(canonical)
      .digest('hex');

    const url = `${this.baseUrl}/wp-json${route}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-WooPOS-Terminal': this.config.terminalId,
          'X-WooPOS-Timestamp': timestamp,
          'X-WooPOS-Nonce': nonce,
          'X-WooPOS-Signature': signature,
        },
        body: payload === undefined ? undefined : body,
        signal: controller.signal,
      });

      const text = await res.text();
      if (!res.ok) {
        throw new ConnectorHttpError(res.status, route, text);
      }

      return JSON.parse(text) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

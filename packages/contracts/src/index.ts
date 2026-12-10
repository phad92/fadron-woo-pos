import type {
  CashierRole,
  ConflictType,
  FiscalStatus,
  SyncStatus,
} from '@woopos/shared-types';

export interface CashierDto {
  id: string;
  name: string;
  surname: string;
  othernames: string;
  phone: string;
  role: CashierRole;
  status: 'active' | 'revoked';
  offlineVerifier: string;
  salt: string;
  expiresAt: string;
}

export interface ProductChangeDto {
  wcProductId: number;
  variationId: number;
  sku: string;
  barcode: string;
  name: string;
  category?: string;
  imageUrl?: string | null;
  priceMinor: number;
  taxClass: string;
  manageStock: boolean;
  stockQuantity: number | null;
  status: 'publish' | 'draft' | 'trash';
  updatedAt: string;
}

export interface BootstrapResponse {
  currency: string;
  pricesIncludeTax: boolean;
  serverTime: string;
  cashiers: CashierDto[];
  products: ProductChangeDto[];
  nextCursor: string;
  hasMore?: boolean;
  nextPage?: number;
}

export interface OrderLineItemPayload {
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

export interface CreatePosOrderRequest {
  saleId: string;
  terminalId: string;
  cashierId: string;
  cashierName?: string;
  shiftId: string;
  receiptSeq: number;
  receiptNumber: string;
  prevHash: string;
  rowHash: string;
  currency: string;
  netMinor: number;
  nhilMinor: number;
  getfundMinor: number;
  vatMinor: number;
  discountMinor: number;
  totalMinor: number;
  buyerName?: string;
  buyerTin?: string;
  paymentMethod?: 'CASH' | 'MOMO';
  paymentProvider?: string;
  paymentReference?: string;
  fiscalStatus: FiscalStatus;
  fiscalSdcId?: string;
  fiscalQr?: string;
  completedAt: string;
  items: OrderLineItemPayload[];
}

export interface CreatePosOrderResponse {
  saleId: string;
  wcOrderId: number;
  alreadyExisted: boolean;
  wcTotalMinor: number;
  conflicts: Array<{
    type: ConflictType;
    detail: string;
  }>;
}

export interface RefundChangeDto {
  wcRefundId: number;
  wcOrderId: number;
  saleId: string;
  receiptNumber: string;
  amountMinor: number;
  reason: string;
  createdAt: string;
}

export interface LocalSaleRecord {
  id: string;
  shiftId: string;
  cashierId: string;
  receiptSeq: number;
  receiptNumber: string;
  prevHash: string;
  rowHash: string;
  currency: string;
  netMinor: number;
  nhilMinor: number;
  getfundMinor: number;
  vatMinor: number;
  discountMinor: number;
  totalMinor: number;
  fiscalStatus: FiscalStatus;
  fiscalSdcId: string | null;
  fiscalQr: string | null;
  isSimulation?: boolean;
  syncStatus: SyncStatus;
  wcOrderId: number | null;
  createdAt: string;
}

/**
 * Abstracted local persistence interface.
 * Backed by SQLite in the single-till MVP; swappable to MariaDB/PostgreSQL
 * if a multi-till LAN or cloud deployment is needed later.
 */
export interface PosRepository {
  getLastSaleHash(): Promise<{ receiptSeq: number; rowHash: string } | null>;
  saveSaleAtomically(
    sale: LocalSaleRecord,
    items: OrderLineItemPayload[],
    outboxPayload: CreatePosOrderRequest,
  ): Promise<void>;
  markSaleSynced(saleId: string, wcOrderId: number): Promise<void>;
  getPendingOutboxCount(): Promise<number>;
}

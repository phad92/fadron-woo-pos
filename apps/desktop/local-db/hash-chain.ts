import crypto from 'node:crypto';
import type { LocalSaleRecord } from '@woopos/contracts';

export const GENESIS_HASH = '0'.repeat(64);

/**
 * Computes the deterministic SHA-256 hash for a local_sales row,
 * chaining prevHash -> rowHash to detect deletion or tampering.
 */
export function computeSaleRowHash(
  sale: Pick<
    LocalSaleRecord,
    | 'id'
    | 'shiftId'
    | 'cashierId'
    | 'receiptSeq'
    | 'receiptNumber'
    | 'prevHash'
    | 'currency'
    | 'netMinor'
    | 'nhilMinor'
    | 'getfundMinor'
    | 'vatMinor'
    | 'discountMinor'
    | 'totalMinor'
    | 'createdAt'
  >,
): string {
  const canonical = [
    sale.id,
    sale.shiftId,
    sale.cashierId,
    String(sale.receiptSeq),
    sale.receiptNumber,
    sale.prevHash,
    sale.currency,
    String(sale.netMinor),
    String(sale.nhilMinor),
    String(sale.getfundMinor),
    String(sale.vatMinor),
    String(sale.discountMinor),
    String(sale.totalMinor),
    sale.createdAt,
  ].join('|');

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export interface HashChainCheckResult {
  valid: boolean;
  checkedCount: number;
  brokenAtSeq?: number;
  reason?: string;
}

/**
 * Verifies that sales form a gap-free receiptSeq sequence (1, 2, 3...)
 * and that every row's prevHash and rowHash match.
 */
export function verifySaleHashChain(sales: LocalSaleRecord[]): HashChainCheckResult {
  const sorted = [...sales].sort((a, b) => a.receiptSeq - b.receiptSeq);
  let expectedPrevHash = GENESIS_HASH;
  let expectedSeq = 1;

  for (const sale of sorted) {
    if (sale.receiptSeq !== expectedSeq) {
      return {
        valid: false,
        checkedCount: sorted.length,
        brokenAtSeq: expectedSeq,
        reason: `Expected receiptSeq ${expectedSeq}, found ${sale.receiptSeq}`,
      };
    }
    if (sale.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount: sorted.length,
        brokenAtSeq: sale.receiptSeq,
        reason: `prevHash mismatch at receiptSeq ${sale.receiptSeq}`,
      };
    }
    const recomputed = computeSaleRowHash(sale);
    if (sale.rowHash !== recomputed) {
      return {
        valid: false,
        checkedCount: sorted.length,
        brokenAtSeq: sale.receiptSeq,
        reason: `rowHash tamper detected at receiptSeq ${sale.receiptSeq}`,
      };
    }
    expectedPrevHash = sale.rowHash;
    expectedSeq++;
  }

  return { valid: true, checkedCount: sorted.length };
}

import type { SqlitePosRepository } from '../../local-db/sqlite-repository.js';
import type { MonotonicClockGuard } from '../security/monotonic-clock.js';
import type { ConnectorClient } from './connector-client.js';

const PRODUCTS_CURSOR_STREAM = 'products';

export interface CatalogueSyncResult {
  mode: 'bootstrap' | 'incremental';
  productsUpserted: number;
  cashiersSynced: number;
  nextCursor: string;
}

/**
 * Synchronizes the local SQLite product catalogue, cached cashiers,
 * and server-verified monotonic clock state from WooPOS Connector.
 */
export class CatalogueSyncService {
  constructor(
    private readonly client: ConnectorClient,
    private readonly repo: SqlitePosRepository,
    private readonly clockGuard: MonotonicClockGuard,
  ) {}

  async syncOnce(): Promise<CatalogueSyncResult> {
    const existingCursor = this.repo.getSyncCursor(PRODUCTS_CURSOR_STREAM);

    if (!existingCursor) {
      const boot = await this.client.bootstrap();
      this.clockGuard.syncFromServerTime(boot.serverTime);
      this.repo.upsertProducts(boot.products, boot.nextCursor);
      if (boot.cashiers.length > 0) {
        this.repo.upsertCashiers(boot.cashiers, boot.serverTime);
      }
      this.repo.setSyncCursor(PRODUCTS_CURSOR_STREAM, boot.nextCursor, boot.serverTime);
      this.repo.setSetting('store_currency', boot.currency);
      this.repo.setSetting('prices_include_tax', String(boot.pricesIncludeTax));

      return {
        mode: 'bootstrap',
        productsUpserted: boot.products.length,
        cashiersSynced: boot.cashiers.length,
        nextCursor: boot.nextCursor,
      };
    }

    const changes = await this.client.getProductChanges(existingCursor);
    const nowIso = new Date().toISOString();
    this.repo.upsertProducts(changes.products, changes.nextCursor);
    this.repo.setSyncCursor(PRODUCTS_CURSOR_STREAM, changes.nextCursor, nowIso);

    const cashierRes = await this.client.getCashiers();
    this.clockGuard.syncFromServerTime(cashierRes.serverTime);
    if (cashierRes.cashiers.length > 0) {
      this.repo.upsertCashiers(cashierRes.cashiers, cashierRes.serverTime);
    }

    return {
      mode: 'incremental',
      productsUpserted: changes.products.length,
      cashiersSynced: cashierRes.cashiers.length,
      nextCursor: changes.nextCursor,
    };
  }
}

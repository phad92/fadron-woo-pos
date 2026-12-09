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
      let page = 1;
      let totalProducts = 0;
      let totalCashiers = 0;
      let serverTime = new Date().toISOString();
      let nextCursor = serverTime;

      while (true) {
        const boot = await this.client.bootstrap(page);
        serverTime = boot.serverTime;
        nextCursor = boot.nextCursor;
        if (page === 1) {
          this.clockGuard.syncFromServerTime(boot.serverTime);
          this.repo.setSetting('store_currency', boot.currency);
          this.repo.setSetting('prices_include_tax', String(boot.pricesIncludeTax));
        }
        if (boot.products.length > 0) {
          this.repo.upsertProducts(boot.products, boot.nextCursor);
          totalProducts += boot.products.length;
        }
        if (boot.cashiers.length > 0) {
          this.repo.upsertCashiers(boot.cashiers, boot.serverTime);
          totalCashiers += boot.cashiers.length;
        }
        if (!boot.hasMore) {
          break;
        }
        const nextPage = boot.nextPage ?? page + 1;
        if (nextPage <= page) {
          throw new Error(`Invalid bootstrap pagination cursor: nextPage (${nextPage}) <= current page (${page})`);
        }
        page = nextPage;
      }

      this.repo.setSyncCursor(PRODUCTS_CURSOR_STREAM, nextCursor, serverTime);

      return {
        mode: 'bootstrap',
        productsUpserted: totalProducts,
        cashiersSynced: totalCashiers,
        nextCursor,
      };
    }

    let page = 1;
    let totalProducts = 0;
    let nextCursor = existingCursor;
    const nowIso = new Date().toISOString();

    while (true) {
      const changes = await this.client.getProductChanges(existingCursor, page);
      nextCursor = changes.nextCursor;
      if (changes.products.length > 0) {
        this.repo.upsertProducts(changes.products, changes.nextCursor);
        totalProducts += changes.products.length;
      }
      if (!changes.hasMore) {
        break;
      }
      const nextPage = changes.nextPage ?? page + 1;
      if (nextPage <= page) {
        throw new Error(`Invalid incremental pagination cursor: nextPage (${nextPage}) <= current page (${page})`);
      }
      page = nextPage;
    }

    this.repo.setSyncCursor(PRODUCTS_CURSOR_STREAM, nextCursor, nowIso);

    const cashierRes = await this.client.getCashiers();
    this.clockGuard.syncFromServerTime(cashierRes.serverTime);
    if (cashierRes.cashiers.length > 0) {
      this.repo.upsertCashiers(cashierRes.cashiers, cashierRes.serverTime);
    }

    return {
      mode: 'incremental',
      productsUpserted: totalProducts,
      cashiersSynced: cashierRes.cashiers.length,
      nextCursor,
    };
  }
}

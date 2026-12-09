import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import { ConnectorClient } from '../electron/sync/connector-client.js';
import { CatalogueSyncService } from '../electron/sync/catalogue-sync.js';

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-sync-'));
  return path.join(dir, 'pos.sqlite');
}

describe('ConnectorClient & CatalogueSyncService', () => {
  it('signs requests with HMAC-SHA256 and runs bootstrap then incremental sync', async () => {
    const secret = 'test-hmac-secret';
    let seenRequests: string[] = [];

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = url.pathname.replace(/^\/wp-json/, '');
      const timestamp = String(req.headers['x-woopos-timestamp'] ?? '');
      const nonce = String(req.headers['x-woopos-nonce'] ?? '');
      const terminal = String(req.headers['x-woopos-terminal'] ?? '');
      const signature = String(req.headers['x-woopos-signature'] ?? '');
      const params = new URLSearchParams(url.searchParams);
      params.sort();
      const canonical = `${timestamp}.${nonce}.${terminal}.${req.method}.${route}.${params.toString()}.`;
      const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

      if (signature !== expected) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'woopos_invalid_signature' }));
        return;
      }

      seenRequests.push(`${req.method} ${route}`);

      if (route === '/woopos/v1/bootstrap') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            currency: 'GHS',
            pricesIncludeTax: false,
            serverTime: '2026-12-08T17:00:00Z',
            cashiers: [
              {
                id: '1',
                name: 'Kofi Mensah',
                surname: 'Mensah',
                othernames: 'Kofi',
                phone: '0240000003',
                role: 'cashier',
                status: 'active',
                offlineVerifier: 'abcd',
                salt: 's1',
                expiresAt: '2026-12-10T17:00:00Z',
              },
            ],
            products: [
              {
                wcProductId: 97,
                variationId: 0,
                sku: 'PIG-01',
                barcode: '111222333',
                name: 'Wood piggy bank',
                priceMinor: 11000,
                taxClass: 'standard',
                manageStock: true,
                stockQuantity: 10,
                status: 'publish',
                updatedAt: '2026-12-08T17:00:00Z',
              },
            ],
            nextCursor: '2026-12-08T17:00:00Z',
          }),
        );
        return;
      }

      if (route === '/woopos/v1/products/changes') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            products: [
              {
                wcProductId: 97,
                variationId: 0,
                sku: 'PIG-01',
                barcode: '111222333',
                name: 'Wood piggy bank (Updated)',
                priceMinor: 12000,
                taxClass: 'standard',
                manageStock: true,
                stockQuantity: 9,
                status: 'publish',
                updatedAt: '2026-12-08T17:05:00Z',
              },
            ],
            nextCursor: '2026-12-08T17:05:00Z',
          }),
        );
        return;
      }

      if (route === '/woopos/v1/cashiers') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ cashiers: [], serverTime: '2026-12-08T17:05:00Z' }));
        return;
      }

      res.writeHead(404);
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const db = openPosDatabase(makeTempDbPath());
      const repo = new SqlitePosRepository(db);
      const clock = new MonotonicClockGuard(repo, new InMemoryTestProtector());
      const client = new ConnectorClient({ baseUrl, terminalId: 'till-1', hmacSecret: secret });
      const sync = new CatalogueSyncService(client, repo, clock);

      const first = await sync.syncOnce();
      assert.equal(first.mode, 'bootstrap');
      assert.equal(first.productsUpserted, 1);
      assert.equal(repo.findProductByBarcode('111222333')?.priceMinor, 11000);

      const second = await sync.syncOnce();
      assert.equal(second.mode, 'incremental');
      assert.equal(second.productsUpserted, 1);
      assert.equal(repo.findProductByBarcode('111222333')?.priceMinor, 12000);
      assert.deepEqual(seenRequests, [
        'GET /woopos/v1/bootstrap',
        'GET /woopos/v1/products/changes',
        'GET /woopos/v1/cashiers',
      ]);

      db.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

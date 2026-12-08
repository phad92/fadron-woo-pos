#!/usr/bin/env node
/**
 * Phase 1 PoC Verification Script for WooPOS Connector
 *
 * Usage:
 *   node scripts/phase1-poc-verify.mjs --url https://staging.example.com --secret <HMAC_SECRET> [--product-id 123] [--terminal till-1]
 *
 * Verifies:
 *   1. HMAC-SHA256 authentication against GET /wp-json/woopos/v1/bootstrap
 *   2. Idempotent POST /wp-json/woopos/v1/orders (creates order on 1st call, returns alreadyExisted=true on 2nd call)
 *   3. Act 1151 tax/total parity (wcTotalMinor === totalMinor, zero TOTAL_MISMATCH)
 *   4. GET /wp-json/woopos/v1/orders/by-sale/{saleId} reconciliation lookup
 */

import crypto from 'node:crypto';
import assert from 'node:assert/strict';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (key.startsWith('--') && i + 1 < argv.length) {
      args[key.slice(2)] = argv[++i];
    }
  }
  return args;
}

function signRequest(secret, method, route, body = '') {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const canonical = [timestamp, method.toUpperCase(), route, body].join('.');
  const signature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  return { timestamp, signature };
}

async function callConnector(baseUrl, secret, terminalId, method, route, payload) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const { timestamp, signature } = signRequest(secret, method, route, body);
  const url = `${baseUrl.replace(/\/+$/, '')}/wp-json${route}`;

  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-WooPOS-Terminal': terminalId,
      'X-WooPOS-Timestamp': timestamp,
      'X-WooPOS-Signature': signature,
    },
    body: payload === undefined ? undefined : body,
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response (${res.status}) from ${route}: ${text.slice(0, 300)}`);
  }

  return { status: res.status, json };
}

async function main() {
  const args = parseArgs(process.argv);
  const baseUrl = args.url || process.env.WOOPOS_WP_URL;
  const secret = args.secret || process.env.WOOPOS_HMAC_SECRET;
  const terminalId = args.terminal || 'till-poc-1';
  let productId = args['product-id'] ? Number(args['product-id']) : undefined;

  if (!baseUrl || !secret) {
    console.error('Missing --url or --secret (or WOOPOS_WP_URL / WOOPOS_HMAC_SECRET env vars).');
    process.exit(1);
  }

  console.log(`1. Testing GET /woopos/v1/bootstrap on ${baseUrl}...`);
  const boot = await callConnector(baseUrl, secret, terminalId, 'GET', '/woopos/v1/bootstrap');
  assert.equal(boot.status, 200, `Bootstrap failed (${boot.status}): ${JSON.stringify(boot.json)}`);
  console.log(`   OK: currency=${boot.json.currency}, pricesIncludeTax=${boot.json.pricesIncludeTax}, products=${boot.json.products?.length ?? 0}`);

  if (!productId) {
    const first = boot.json.products?.find((p) => p.status === 'publish' && p.priceMinor > 0);
    assert.ok(first, 'No published priced product found in bootstrap. Pass --product-id <id>.');
    productId = first.wcProductId;
    console.log(`   Selected product #${productId} (${first.name}, priceMinor=${first.priceMinor})`);
  }

  // Compute Act 1151 breakdown on 1 unit at 120.00 GHS (12000 minor) tax-inclusive:
  // net = 10000, nhil = 250, getfund = 250, vat = 1500, total = 12000
  const saleId = crypto.randomUUID();
  const receiptNumber = `POS-POC-${Date.now()}`;
  const orderPayload = {
    saleId,
    terminalId,
    cashierId: 'poc-cashier',
    shiftId: `shift-poc-${Date.now()}`,
    receiptSeq: 1,
    receiptNumber,
    prevHash: '0'.repeat(64),
    rowHash: crypto.createHash('sha256').update(saleId).digest('hex'),
    currency: boot.json.currency || 'GHS',
    netMinor: 10000,
    nhilMinor: 250,
    getfundMinor: 250,
    vatMinor: 1500,
    discountMinor: 0,
    totalMinor: 12000,
    fiscalStatus: 'PENDING',
    completedAt: new Date().toISOString(),
    items: [
      {
        wcProductId: productId,
        variationId: 0,
        sku: 'POC-SKU',
        name: 'Phase 1 PoC Item',
        quantity: 1,
        unitPriceMinor: 12000,
        subtotalMinor: 10000,
        discountMinor: 0,
        netMinor: 10000,
        nhilMinor: 250,
        getfundMinor: 250,
        vatMinor: 1500,
        lineTotalMinor: 12000,
      },
    ],
  };

  console.log(`2. Testing POST /woopos/v1/orders (saleId=${saleId})...`);
  const firstOrder = await callConnector(baseUrl, secret, terminalId, 'POST', '/woopos/v1/orders', orderPayload);
  assert.equal(firstOrder.status, 201, `Create order failed (${firstOrder.status}): ${JSON.stringify(firstOrder.json)}`);
  assert.equal(firstOrder.json.alreadyExisted, false);
  assert.equal(firstOrder.json.wcTotalMinor, 12000, `Expected wcTotalMinor=12000, got ${firstOrder.json.wcTotalMinor}`);
  console.log(`   OK: wcOrderId=${firstOrder.json.wcOrderId}, conflicts=${JSON.stringify(firstOrder.json.conflicts)}`);

  console.log('3. Testing idempotent retry (same saleId)...');
  const retryOrder = await callConnector(baseUrl, secret, terminalId, 'POST', '/woopos/v1/orders', orderPayload);
  assert.equal(retryOrder.status, 200, `Retry failed (${retryOrder.status}): ${JSON.stringify(retryOrder.json)}`);
  assert.equal(retryOrder.json.alreadyExisted, true);
  assert.equal(retryOrder.json.wcOrderId, firstOrder.json.wcOrderId);
  console.log(`   OK: returned same wcOrderId=${retryOrder.json.wcOrderId} with alreadyExisted=true`);

  console.log(`4. Testing GET /woopos/v1/orders/by-sale/${saleId}...`);
  const lookup = await callConnector(baseUrl, secret, terminalId, 'GET', `/woopos/v1/orders/by-sale/${saleId}`);
  assert.equal(lookup.status, 200, `Lookup failed (${lookup.status}): ${JSON.stringify(lookup.json)}`);
  assert.equal(lookup.json.wcOrderId, firstOrder.json.wcOrderId);
  console.log(`   OK: reconciliation lookup matched wcOrderId=${lookup.json.wcOrderId}`);

  console.log('\nPhase 1 Connector PoC checks PASSED.');
  console.log(`Next manual checks in WC Admin: verify order #${firstOrder.json.wcOrderId} has POS badge, searchable by "${receiptNumber}", zero customer emails sent, and excluded from Mailchimp/HubSpot.`);
}

main().catch((err) => {
  console.error('\nPhase 1 PoC FAILED:', err);
  process.exit(1);
});

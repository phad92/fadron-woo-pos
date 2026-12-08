import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateBasketTax, calculateLineTax } from './index.js';

describe('Ghana Act 1151 Tax Engine', () => {
  it('calculates exact 15% VAT + 2.5% NHIL + 2.5% GETFund on exclusive net price', () => {
    const result = calculateLineTax(
      { unitPriceMinor: 100_000, quantity: 1, taxClass: 'standard' },
      false,
    );

    assert.equal(result.netMinor, 100_000);
    assert.equal(result.nhilMinor, 2_500);
    assert.equal(result.getfundMinor, 2_500);
    assert.equal(result.vatMinor, 15_000);
    assert.equal(result.lineTotalMinor, 120_000);
  });

  it('extracts net, NHIL, GETFund and VAT from tax-inclusive shelf price', () => {
    const result = calculateLineTax(
      { unitPriceMinor: 120_000, quantity: 1, taxClass: 'standard' },
      true,
    );

    assert.equal(result.netMinor, 100_000);
    assert.equal(result.nhilMinor, 2_500);
    assert.equal(result.getfundMinor, 2_500);
    assert.equal(result.vatMinor, 15_000);
    assert.equal(result.lineTotalMinor, 120_000);
  });

  it('preserves exact sum invariant on odd pesewa inclusive amounts', () => {
    for (const gross of [99, 100, 101, 333, 1_999, 4_567]) {
      const result = calculateLineTax(
        { unitPriceMinor: gross, quantity: 1, taxClass: 'standard' },
        true,
      );
      assert.equal(
        result.netMinor + result.nhilMinor + result.getfundMinor + result.vatMinor,
        result.lineTotalMinor,
      );
    }
  });

  it('aggregates discounted, multi-quantity, and exempt items in a basket', () => {
    const basket = calculateBasketTax(
      [
        { unitPriceMinor: 6_000, quantity: 2, discountMinor: 2_000, taxClass: 'standard' },
        { unitPriceMinor: 5_000, quantity: 1, taxClass: 'exempt' },
      ],
      true,
    );

    assert.equal(basket.subtotalMinor, 17_000);
    assert.equal(basket.discountMinor, 2_000);
    assert.equal(basket.totalMinor, 15_000);
    assert.equal(
      basket.netMinor + basket.nhilMinor + basket.getfundMinor + basket.vatMinor,
      basket.totalMinor,
    );
  });
});

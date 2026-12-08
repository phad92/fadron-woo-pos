export const ACT_1151_RATES = {
  NHIL: 0.025,
  GETFUND: 0.025,
  VAT: 0.15,
  TOTAL_EFFECTIVE: 0.2,
} as const;

export type TaxClass = 'standard' | 'zero-rate' | 'exempt';

export interface TaxLineInput {
  unitPriceMinor: number;
  quantity: number;
  discountMinor?: number;
  taxClass?: TaxClass;
}

export interface TaxLineResult {
  subtotalMinor: number;
  discountMinor: number;
  netMinor: number;
  nhilMinor: number;
  getfundMinor: number;
  vatMinor: number;
  lineTotalMinor: number;
}

export interface BasketTaxResult {
  lines: TaxLineResult[];
  subtotalMinor: number;
  discountMinor: number;
  netMinor: number;
  nhilMinor: number;
  getfundMinor: number;
  vatMinor: number;
  totalMinor: number;
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer in minor units, got ${value}`);
  }
}

export function calculateLineTax(
  input: TaxLineInput,
  pricesIncludeTax: boolean,
): TaxLineResult {
  assertNonNegativeInt(input.unitPriceMinor, 'unitPriceMinor');
  assertNonNegativeInt(input.quantity, 'quantity');
  const discountMinor = input.discountMinor ?? 0;
  assertNonNegativeInt(discountMinor, 'discountMinor');

  const subtotalMinor = input.unitPriceMinor * input.quantity;
  if (discountMinor > subtotalMinor) {
    throw new RangeError(
      `discountMinor (${discountMinor}) cannot exceed subtotalMinor (${subtotalMinor})`,
    );
  }

  const taxableBaseInput = subtotalMinor - discountMinor;
  const taxClass: TaxClass = input.taxClass ?? 'standard';

  if (taxClass !== 'standard' || taxableBaseInput === 0) {
    return {
      subtotalMinor,
      discountMinor,
      netMinor: taxableBaseInput,
      nhilMinor: 0,
      getfundMinor: 0,
      vatMinor: 0,
      lineTotalMinor: taxableBaseInput,
    };
  }

  if (pricesIncludeTax) {
    const approxNet = Math.round(taxableBaseInput / (1 + ACT_1151_RATES.TOTAL_EFFECTIVE));
    const nhilMinor = Math.round(approxNet * ACT_1151_RATES.NHIL);
    const getfundMinor = Math.round(approxNet * ACT_1151_RATES.GETFUND);
    const vatMinor = Math.round(approxNet * ACT_1151_RATES.VAT);
    // Keep exact sum invariant: net + nhil + getfund + vat === lineTotalMinor
    const netMinor = taxableBaseInput - nhilMinor - getfundMinor - vatMinor;

    return {
      subtotalMinor,
      discountMinor,
      netMinor,
      nhilMinor,
      getfundMinor,
      vatMinor,
      lineTotalMinor: taxableBaseInput,
    };
  }

  const netMinor = taxableBaseInput;
  const nhilMinor = Math.round(netMinor * ACT_1151_RATES.NHIL);
  const getfundMinor = Math.round(netMinor * ACT_1151_RATES.GETFUND);
  const vatMinor = Math.round(netMinor * ACT_1151_RATES.VAT);
  const lineTotalMinor = netMinor + nhilMinor + getfundMinor + vatMinor;

  return {
    subtotalMinor,
    discountMinor,
    netMinor,
    nhilMinor,
    getfundMinor,
    vatMinor,
    lineTotalMinor,
  };
}

export function calculateBasketTax(
  inputs: TaxLineInput[],
  pricesIncludeTax: boolean,
): BasketTaxResult {
  const lines = inputs.map((item) => calculateLineTax(item, pricesIncludeTax));

  return lines.reduce<BasketTaxResult>(
    (acc, line) => ({
      lines: [...acc.lines, line],
      subtotalMinor: acc.subtotalMinor + line.subtotalMinor,
      discountMinor: acc.discountMinor + line.discountMinor,
      netMinor: acc.netMinor + line.netMinor,
      nhilMinor: acc.nhilMinor + line.nhilMinor,
      getfundMinor: acc.getfundMinor + line.getfundMinor,
      vatMinor: acc.vatMinor + line.vatMinor,
      totalMinor: acc.totalMinor + line.lineTotalMinor,
    }),
    {
      lines: [],
      subtotalMinor: 0,
      discountMinor: 0,
      netMinor: 0,
      nhilMinor: 0,
      getfundMinor: 0,
      vatMinor: 0,
      totalMinor: 0,
    },
  );
}

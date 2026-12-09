import { ESCPOS_COMMANDS, RECEIPT_CURRENCY_LABEL, type DrawerPin } from '@woopos/shared-types';
import type { LocalSaleRecord, OrderLineItemPayload } from '@woopos/contracts';

export type PaperWidth = '80mm' | '58mm';
export type QrMode = 'native' | 'raster';

export interface PrinterSettings {
  printerName: string;
  paperWidth: PaperWidth;
  drawerPin: DrawerPin;
  qrMode: QrMode;
  autoCut: boolean;
  shopName: string;
  shopTin?: string;
}

export interface ReceiptPrintOptions {
  sale: LocalSaleRecord;
  items: OrderLineItemPayload[];
  receivedMinor: number;
  changeMinor: number;
  buyerName?: string;
  buyerTin?: string;
  paymentMethod?: 'CASH' | 'MOMO';
  paymentProvider?: string;
  paymentReference?: string;
  isReprint?: boolean;
  kickDrawer?: boolean;
}

function formatMinor(minor: number): string {
  return `${RECEIPT_CURRENCY_LABEL} ${(minor / 100).toFixed(2)}`;
}

function padLine(left: string, right: string, width: number): string {
  const maxLeft = Math.max(1, width - right.length - 1);
  const clippedLeft = left.length > maxLeft ? left.slice(0, maxLeft) : left;
  const spaces = Math.max(1, width - clippedLeft.length - right.length);
  return `${clippedLeft}${' '.repeat(spaces)}${right}`;
}

function centerLine(text: string, width: number): string {
  if (text.length >= width) {
    return text.slice(0, width);
  }
  const leftPad = Math.floor((width - text.length) / 2);
  return `${' '.repeat(leftPad)}${text}`;
}

/**
 * Encodes a native ESC/POS GS ( k QR code command sequence.
 */
export function buildNativeQrEscPos(payload: string): Buffer {
  const data = Buffer.from(payload, 'utf8');
  const len = data.length + 3;
  const pL = len & 0xff;
  const pH = (len >> 8) & 0xff;

  return Buffer.concat([
    // Select QR model 2
    Buffer.from([0x1d, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]),
    // Set module size (5)
    Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x05]),
    // Set error correction level M (49)
    Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]),
    // Store QR data
    Buffer.from([0x1d, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30]),
    data,
    // Print QR symbol
    Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30]),
  ]);
}

/**
 * Raster/bitmap fallback is disabled until a real 1-bit QR rasterizer is configured.
 * Prevents printing an unscannable placeholder on GRA E-VAT fiscal receipts.
 */
export function buildRasterQrFallback(_payload: string, _width: number): Buffer {
  throw new Error(
    "Raster QR mode is not yet implemented for scannable GRA E-VAT bitmaps; configure qrMode='native' (GS ( k).",
  );
}

export function buildDrawerKickBuffer(pin: DrawerPin): Buffer {
  const cmd = pin === 'pin2' ? ESCPOS_COMMANDS.DRAWER_PIN_2 : ESCPOS_COMMANDS.DRAWER_PIN_5;
  return Buffer.from(cmd, 'binary');
}

/**
 * Builds a complete raw ESC/POS byte buffer for a receipt or reprint.
 * Enforces ASCII `GHS` currency label, Act 1151 tax breakdown, and zero drawer kick on reprints.
 */
export function buildEscPosReceipt(settings: PrinterSettings, opts: ReceiptPrintOptions): Buffer {
  const width = settings.paperWidth === '58mm' ? 32 : 48;
  const divider = '-'.repeat(width);
  const lines: string[] = [];

  if (opts.isReprint) {
    lines.push(centerLine('*** REPRINT ***', width));
  }

  lines.push(centerLine(settings.shopName, width));
  if (settings.shopTin) {
    lines.push(centerLine(`TIN: ${settings.shopTin}`, width));
  }
  lines.push(divider);
  lines.push(`Receipt: ${opts.sale.receiptNumber}`);
  lines.push(`Date:    ${opts.sale.createdAt}`);
  lines.push(`Cashier: ${opts.sale.cashierId}`);
  if (opts.buyerName || opts.buyerTin) {
    lines.push(`Buyer:   ${opts.buyerName ?? ''} ${opts.buyerTin ? `(${opts.buyerTin})` : ''}`.trim());
  }
  lines.push(divider);

  for (const item of opts.items) {
    lines.push(item.name.slice(0, width));
    lines.push(
      padLine(
        `  ${item.quantity} x ${formatMinor(item.unitPriceMinor)}`,
        formatMinor(item.lineTotalMinor),
        width,
      ),
    );
  }

  lines.push(divider);
  lines.push(padLine('Net Subtotal', formatMinor(opts.sale.netMinor), width));
  if (opts.sale.discountMinor > 0) {
    lines.push(padLine('Discount', `-${formatMinor(opts.sale.discountMinor)}`, width));
  }
  lines.push(padLine('NHIL (2.5%)', formatMinor(opts.sale.nhilMinor), width));
  lines.push(padLine('GETFund (2.5%)', formatMinor(opts.sale.getfundMinor), width));
  lines.push(padLine('VAT (15%)', formatMinor(opts.sale.vatMinor), width));
  lines.push(divider);
  lines.push(padLine('TOTAL', formatMinor(opts.sale.totalMinor), width));
  if (opts.paymentMethod === 'MOMO') {
    lines.push(
      padLine(
        opts.paymentProvider ? `MoMo (${opts.paymentProvider})` : 'Mobile Money',
        formatMinor(opts.sale.totalMinor),
        width,
      ),
    );
    if (opts.paymentReference) {
      lines.push(padLine('MoMo Ref', opts.paymentReference, width));
    }
  } else {
    lines.push(padLine('Cash Received', formatMinor(opts.receivedMinor), width));
    lines.push(padLine('Change', formatMinor(opts.changeMinor), width));
  }
  lines.push(divider);

  if (opts.sale.fiscalStatus === 'SIGNED' && opts.sale.fiscalSdcId) {
    lines.push(`GRA SDC ID: ${opts.sale.fiscalSdcId}`);
    if (opts.sale.isSimulation || opts.sale.fiscalQr?.includes('mode=SIMULATION')) {
      lines.push('*** SIMULATION / TEST RECEIPT ***');
    }
  } else {
    lines.push('NON-FISCAL RECEIPT (GRA E-VAT PENDING)');
  }

  const chunks: Buffer[] = [
    Buffer.from(ESCPOS_COMMANDS.INIT, 'binary'),
    Buffer.from(`${lines.join('\n')}\n`, 'ascii'),
  ];

  if (opts.sale.fiscalStatus === 'SIGNED' && opts.sale.fiscalQr) {
    chunks.push(
      settings.qrMode === 'native'
        ? buildNativeQrEscPos(opts.sale.fiscalQr)
        : buildRasterQrFallback(opts.sale.fiscalQr, width),
    );
  }

  chunks.push(Buffer.from(`\n${centerLine('Thank you for shopping with us!', width)}\n\n\n`, 'ascii'));

  if (settings.autoCut) {
    chunks.push(Buffer.from(ESCPOS_COMMANDS.FEED_AND_CUT, 'binary'));
  }

  // Reprints MUST NEVER kick the cash drawer.
  if (opts.kickDrawer && !opts.isReprint) {
    chunks.push(buildDrawerKickBuffer(settings.drawerPin));
  }

  return Buffer.concat(chunks);
}

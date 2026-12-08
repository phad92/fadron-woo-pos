#!/usr/bin/env node
/**
 * Stage 3 Physical Windows Hardware Probe (T15)
 *
 * Usage:
 *   node scripts/stage3-hardware-probe.mjs --list
 *   node scripts/stage3-hardware-probe.mjs --printer "Generic / Text Only" --width 80mm --pin pin2 --cut
 */

import { execFileSync } from 'node:child_process';
import { WindowsSpoolerTransport } from '../apps/desktop/dist/electron/printing/windows-spooler.js';
import { buildEscPosReceipt } from '../apps/desktop/dist/electron/printing/escpos-receipt.js';

function parseArgs(argv) {
  const args = { list: false, width: '80mm', pin: 'pin2', cut: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--list') args.list = true;
    else if (k === '--cut') args.cut = true;
    else if (k.startsWith('--') && i + 1 < argv.length) args[k.slice(2)] = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);

  if (args.list) {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Printer | Select-Object -ExpandProperty Name'],
      { encoding: 'utf8' },
    );
    console.log('Installed Windows Printers:\n' + out.trim());
    return;
  }

  if (!args.printer) {
    console.error('Pass --list or --printer "<Windows Printer Name>"');
    process.exit(1);
  }

  const transport = new WindowsSpoolerTransport();
  const payload = buildEscPosReceipt(
    {
      printerName: args.printer,
      paperWidth: args.width === '58mm' ? '58mm' : '80mm',
      drawerPin: args.pin === 'pin5' ? 'pin5' : 'pin2',
      qrMode: 'native',
      autoCut: args.cut,
      shopName: 'WooPOS Stage 3 Hardware Test',
      shopTin: 'C0001234567',
    },
    {
      sale: {
        id: 'hw-probe-1',
        shiftId: 'hw-shift',
        cashierId: 'probe',
        receiptSeq: 1,
        receiptNumber: 'POS-HW-0001',
        prevHash: '0'.repeat(64),
        rowHash: '0'.repeat(64),
        currency: 'GHS',
        netMinor: 10000,
        nhilMinor: 250,
        getfundMinor: 250,
        vatMinor: 1500,
        discountMinor: 0,
        totalMinor: 12000,
        fiscalStatus: 'SIGNED',
        fiscalSdcId: 'SDC-HW-PROBE',
        fiscalQr: 'https://evat.gra.gov.gh/verify?sdc=SDC-HW-PROBE&rcpt=POS-HW-0001&tot=12000',
        syncStatus: 'SYNCED',
        wcOrderId: null,
        createdAt: new Date().toISOString(),
      },
      items: [
        {
          wcProductId: 97,
          variationId: 0,
          sku: 'HW-01',
          name: 'Stage 3 Test Item',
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
      receivedMinor: 15000,
      changeMinor: 3000,
      isReprint: false,
      kickDrawer: true,
    },
  );

  console.log(`Sending ${payload.length} ESC/POS bytes to "${args.printer}" (${args.width}, ${args.pin}, cut=${args.cut})...`);
  await transport.sendRaw(args.printer, payload);
  console.log('Done. Verify receipt layout, GHS label, QR scan, cut, and cash drawer kick.');
}

main().catch((err) => {
  console.error('Hardware probe failed:', err);
  process.exit(1);
});

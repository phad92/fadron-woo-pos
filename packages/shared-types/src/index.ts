export const RECEIPT_CURRENCY_LABEL = 'GHS' as const;

export type DrawerPin = 'pin2' | 'pin5';

export type ScannerMode = 'keyboard-wedge' | 'usb-com' | 'hid-pos';

export type CashierRole = 'cashier' | 'supervisor' | 'admin';

export type FiscalStatus = 'PENDING' | 'SIGNED' | 'FAILED';

export type SyncStatus = 'PENDING' | 'SYNCED' | 'FAILED';

export type ConflictType = 'OVERSELL' | 'TOTAL_MISMATCH';

export type ConflictStatus = 'NEEDS_PHYSICAL_AUDIT' | 'RESOLVED';

export const ESCPOS_COMMANDS = {
  INIT: '\x1b\x40',
  DRAWER_PIN_2: '\x1b\x70\x00\x19\xfa',
  DRAWER_PIN_5: '\x1b\x70\x01\x19\xfa',
  FEED_AND_CUT: '\x1d\x56\x42\x00',
} as const;

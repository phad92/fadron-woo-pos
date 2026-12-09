import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cached_cashiers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  surname TEXT NOT NULL DEFAULT '',
  othernames TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  offline_verifier TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('cashier', 'supervisor', 'admin')),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT DEFAULT NULL,
  cached_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_products (
  wc_product_id INTEGER NOT NULL,
  variation_id INTEGER NOT NULL DEFAULT 0,
  sku TEXT NOT NULL DEFAULT '',
  barcode TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  image_url TEXT DEFAULT NULL,
  price_minor INTEGER NOT NULL,
  tax_class TEXT NOT NULL DEFAULT 'standard',
  manage_stock INTEGER NOT NULL DEFAULT 0,
  cached_stock INTEGER DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'publish',
  catalogue_version TEXT NOT NULL,
  PRIMARY KEY (wc_product_id, variation_id)
);

CREATE INDEX IF NOT EXISTS idx_local_products_barcode ON local_products (barcode);
CREATE INDEX IF NOT EXISTS idx_local_products_sku ON local_products (sku);

CREATE TABLE IF NOT EXISTS local_shifts (
  id TEXT PRIMARY KEY,
  terminal_id TEXT NOT NULL,
  cashier_id TEXT NOT NULL,
  opening_float_minor INTEGER NOT NULL DEFAULT 0,
  cash_paid_out_minor INTEGER NOT NULL DEFAULT 0,
  closing_cash_minor INTEGER DEFAULT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT DEFAULT NULL,
  sync_status TEXT NOT NULL DEFAULT 'PENDING'
);

CREATE TABLE IF NOT EXISTS local_sales (
  id TEXT PRIMARY KEY,
  shift_id TEXT NOT NULL,
  cashier_id TEXT NOT NULL,
  receipt_seq INTEGER NOT NULL UNIQUE,
  receipt_number TEXT NOT NULL UNIQUE,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'COMPLETED',
  currency TEXT NOT NULL DEFAULT 'GHS',
  net_minor INTEGER NOT NULL,
  nhil_minor INTEGER NOT NULL,
  getfund_minor INTEGER NOT NULL,
  vat_minor INTEGER NOT NULL,
  discount_minor INTEGER NOT NULL DEFAULT 0,
  total_minor INTEGER NOT NULL,
  buyer_name TEXT DEFAULT NULL,
  buyer_tin TEXT DEFAULT NULL,
  fiscal_status TEXT NOT NULL DEFAULT 'PENDING',
  fiscal_sdc_id TEXT DEFAULT NULL,
  fiscal_qr TEXT DEFAULT NULL,
  is_simulation INTEGER NOT NULL DEFAULT 0,
  sync_status TEXT NOT NULL DEFAULT 'PENDING',
  wc_order_id INTEGER DEFAULT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_sale_items (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL REFERENCES local_sales(id) ON DELETE CASCADE,
  wc_product_id INTEGER NOT NULL,
  variation_id INTEGER NOT NULL DEFAULT 0,
  sku_snapshot TEXT NOT NULL,
  name_snapshot TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price_minor INTEGER NOT NULL,
  subtotal_minor INTEGER NOT NULL DEFAULT 0,
  discount_minor INTEGER NOT NULL DEFAULT 0,
  net_minor INTEGER NOT NULL,
  nhil_minor INTEGER NOT NULL,
  getfund_minor INTEGER NOT NULL,
  vat_minor INTEGER NOT NULL,
  line_total_minor INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_payments (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL REFERENCES local_sales(id) ON DELETE CASCADE,
  method TEXT NOT NULL DEFAULT 'CASH',
  amount_minor INTEGER NOT NULL,
  received_minor INTEGER NOT NULL,
  change_minor INTEGER NOT NULL,
  provider TEXT DEFAULT NULL,
  reference TEXT DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS local_stock_movements (
  id TEXT PRIMARY KEY,
  wc_product_id INTEGER NOT NULL,
  variation_id INTEGER NOT NULL DEFAULT 0,
  movement_type TEXT NOT NULL,
  delta_qty INTEGER NOT NULL,
  previous_qty INTEGER NOT NULL,
  new_qty INTEGER NOT NULL,
  reason TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  sync_status TEXT NOT NULL DEFAULT 'PENDING',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS sync_cursors (
  stream_name TEXT PRIMARY KEY,
  last_cursor TEXT NOT NULL,
  last_success_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  sync_status TEXT NOT NULL DEFAULT 'PENDING'
);

CREATE TABLE IF NOT EXISTS fiscal_audit_logs (
  id TEXT PRIMARY KEY,
  sale_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  sdc_id TEXT DEFAULT NULL,
  qr_payload TEXT DEFAULT NULL,
  is_simulation INTEGER NOT NULL DEFAULT 0,
  error_message TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fiscal_submissions (
  id TEXT PRIMARY KEY,
  submission_ref TEXT NOT NULL UNIQUE,
  document_type TEXT NOT NULL CHECK (document_type IN ('INVOICE', 'CREDIT_NOTE')),
  aggregate_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SUBMITTING', 'UNKNOWN', 'SIGNED', 'FAILED', 'REQUIRES_RECONCILIATION')),
  sdc_id TEXT DEFAULT NULL,
  qr_payload TEXT DEFAULT NULL,
  is_simulation INTEGER NOT NULL DEFAULT 0,
  error_message TEXT DEFAULT NULL,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fiscal_audit_sale ON fiscal_audit_logs (sale_id);

CREATE TABLE IF NOT EXISTS processed_refunds (
  wc_refund_id INTEGER PRIMARY KEY,
  sale_id TEXT NOT NULL,
  sdc_id TEXT NOT NULL,
  processed_at TEXT NOT NULL
);
`;

/**
 * Opens a SQLite database with WAL mode, synchronous=FULL, and foreign keys enabled,
 * and ensures all Phase 2 tables and indexes exist.
 */
export function openPosDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);

  // Additive column migration for existing local databases.
  const cols = db.prepare('PRAGMA table_info(local_products)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'image_url')) {
    db.exec('ALTER TABLE local_products ADD COLUMN image_url TEXT DEFAULT NULL;');
  }
  if (!cols.some((c) => c.name === 'category')) {
    db.exec("ALTER TABLE local_products ADD COLUMN category TEXT NOT NULL DEFAULT '';");
  }

  const outboxCols = db.prepare('PRAGMA table_info(outbox_events)').all() as Array<{ name: string }>;
  if (!outboxCols.some((c) => c.name === 'locked_until')) {
    db.exec('ALTER TABLE outbox_events ADD COLUMN locked_until TEXT DEFAULT NULL;');
  }

  const saleCols = db.prepare('PRAGMA table_info(local_sales)').all() as Array<{ name: string }>;
  if (!saleCols.some((c) => c.name === 'is_simulation')) {
    db.exec('ALTER TABLE local_sales ADD COLUMN is_simulation INTEGER NOT NULL DEFAULT 0;');
  }

  const fiscalSubCols = db.prepare('PRAGMA table_info(fiscal_submissions)').all() as Array<{ name: string }>;
  if (!fiscalSubCols.some((c) => c.name === 'is_simulation')) {
    db.exec('ALTER TABLE fiscal_submissions ADD COLUMN is_simulation INTEGER NOT NULL DEFAULT 0;');
  }

  const saleItemCols = db.prepare('PRAGMA table_info(local_sale_items)').all() as Array<{ name: string }>;
  if (!saleItemCols.some((c) => c.name === 'subtotal_minor')) {
    db.exec('ALTER TABLE local_sale_items ADD COLUMN subtotal_minor INTEGER NOT NULL DEFAULT 0;');
  }
  if (!saleItemCols.some((c) => c.name === 'discount_minor')) {
    db.exec('ALTER TABLE local_sale_items ADD COLUMN discount_minor INTEGER NOT NULL DEFAULT 0;');
  }

  const cashierCols = db.prepare('PRAGMA table_info(cached_cashiers)').all() as Array<{ name: string }>;
  if (!cashierCols.some((c) => c.name === 'surname')) {
    db.exec("ALTER TABLE cached_cashiers ADD COLUMN surname TEXT NOT NULL DEFAULT '';");
  }
  if (!cashierCols.some((c) => c.name === 'othernames')) {
    db.exec("ALTER TABLE cached_cashiers ADD COLUMN othernames TEXT NOT NULL DEFAULT '';");
  }
  if (!cashierCols.some((c) => c.name === 'phone')) {
    db.exec("ALTER TABLE cached_cashiers ADD COLUMN phone TEXT NOT NULL DEFAULT '';");
  }

  const paymentCols = db.prepare('PRAGMA table_info(local_payments)').all() as Array<{ name: string }>;
  if (!paymentCols.some((c) => c.name === 'provider')) {
    db.exec('ALTER TABLE local_payments ADD COLUMN provider TEXT DEFAULT NULL;');
  }
  if (!paymentCols.some((c) => c.name === 'reference')) {
    db.exec('ALTER TABLE local_payments ADD COLUMN reference TEXT DEFAULT NULL;');
  }

  // Detect duplicate open shifts without silently closing them; preserve originals and audit.
  const duplicateTerminals = db
    .prepare(
      `SELECT terminal_id
       FROM local_shifts
       WHERE closed_at IS NULL
       GROUP BY terminal_id
       HAVING COUNT(*) > 1`,
    )
    .all() as Array<{ terminal_id: string }>;

  if (duplicateTerminals.length === 0) {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_shift_per_terminal
        ON local_shifts (terminal_id)
        WHERE closed_at IS NULL;
    `);
  } else {
    for (const row of duplicateTerminals) {
      const shiftRows = db
        .prepare('SELECT id FROM local_shifts WHERE terminal_id = ? AND closed_at IS NULL ORDER BY opened_at ASC')
        .all(row.terminal_id) as Array<{ id: string }>;
      db.prepare(
        `INSERT INTO local_audit_logs (id, actor_id, action, payload, created_at)
         VALUES (?, 'system', 'MIGRATION_DUPLICATE_OPEN_SHIFTS', ?, ?)`,
      ).run(
        crypto.randomUUID(),
        JSON.stringify({ terminalId: row.terminal_id, shiftIds: shiftRows.map((s) => s.id) }),
        new Date().toISOString(),
      );
    }
  }

  return db;
}

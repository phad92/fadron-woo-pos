# WooPOS — Stage 3 Validation & Stage 4 Pilot Operator Runbook

## 1. Production Startup Requirements (`WOOPOS_ENV=production`)
Production startup fails closed unless all required environment variables are configured:
- `WOOPOS_ENV=production`
- `WOOPOS_TERMINAL_ID` — Unique terminal identifier (2–32 alphanumeric/dash/underscore characters, e.g. `accra-till-01`; must be unique per register)
- `WOOPOS_WP_URL` — HTTPS URL of the live/staging WordPress store
- `WOOPOS_HMAC_SECRET` — Terminal HMAC secret from **WP Admin → WooCommerce → WooPOS**
- `WOOPOS_GRA_URL` — GRA E-VAT VSDC/VCIS API base URL
- `WOOPOS_GRA_KEY` — GRA E-VAT security key
- `WOOPOS_PRINTER_NAME` — Exact Windows printer queue name (e.g. `EPSON TM-T20III` or `Generic / Text Only`)
- Optional: `WOOPOS_SHOP_NAME`, `WOOPOS_SHOP_TIN`, `WOOPOS_DB_PATH`

> Production mode automatically enables **Windows DPAPI** secret protection, **Windows Spooler** raw ESC/POS printing, and **HttpGraEvatClient**, and disables demo seeding.

## 2. SiteGround WordPress & WooCommerce Setup
1. Upload `dist/woopos-connector.zip` in **WP Admin → Plugins → Add New → Upload Plugin** and activate.
2. In **SiteGround Site Tools → Speed → Caching (SG Optimizer)** and **Security**, exclude `/wp-json/woopos/*` from caching, rate limiting, and bot protection.
3. Configure a **real SiteGround cron job** for `wp-cron.php`.
4. Verify Act 1151 tax rates (**NHIL 2.5%**, **GETFund 2.5%**, **VAT 15%**) and currency **GHS**.
5. Run the PoC verification script against staging:
   ```powershell
   node scripts/phase1-poc-verify.mjs --url https://YOUR-STAGING-SITE.com --secret "YOUR_HMAC_SECRET"
   ```

## 3. Physical Hardware Verification (`T15`)
1. List installed Windows printers:
   ```powershell
   node scripts/stage3-hardware-probe.mjs --list
   ```
2. Send a live test receipt (`GHS`, Act 1151 lines, `GS ( k` QR, `GS V 66 0` auto-cut, and cash drawer kick):
   ```powershell
   node scripts/stage3-hardware-probe.mjs --printer "YOUR_PRINTER_NAME" --width 80mm --pin pin2 --cut
   ```
3. Confirm the GRA QR code scans cleanly with a mobile QR scanner and the cash drawer opens.

## 4. Daily Cashier, Shift & Restart Recovery SOP
1. **Sign In:** Cashier signs in with their personal 4–6 digit PIN on the dedicated login screen.
2. **Open Shift:** Go to **Shift & Drawer → Open Shift**, count the starting cash float, and enter the exact amount.
3. **Restart / Crash Recovery (`P0-02`):** If the terminal restarts while a shift is open, sign in and click **Shift & Drawer → Resume Shift**:
   - The original shift owner can resume directly (`SHIFT_RESUMED` audited).
   - A different cashier requires a **Supervisor/Admin override** (`SHIFT_RECOVERY_OVERRIDE` audited).
   - If the terminal reports a **Shift Integrity Error** (`Multiple open shifts detected`), stop selling and escalate to a Supervisor to reconcile `local_shifts` before resuming.
4. **Selling:** Scan barcodes (keyboard-wedge USB scanner) or tap products. If a printer disconnects mid-sale, the sale is **already saved** in SQLite — fix the printer paper/cable and use **Sales & Reprints → Reprint** (never ring up the sale twice; reprints never open the cash drawer).
5. **Idle Lock:** After 5 minutes of inactivity (or clicking **Lock**), the terminal locks with a PIN popup while preserving the active cart.
6. **Cash Paid Out:** Any cash removed from the drawer for an admin-processed refund must be recorded via **Cash Paid Out** with the WooCommerce order/refund reference.
7. **Close Shift (Z-Report):** Count physical cash in the drawer and close the shift to record expected vs. counted cash and variance.

## 5. Backup, Restore Drill & Outbox / Fiscal Recovery
- **Schedule & Retention (`P1-06`):** Run an automated online WAL backup at least **once per shift close** and **daily at end-of-day**. Retain 30 days of encrypted/access-controlled backups off-device (RPO: 1 shift / max 4 hours; RTO: 30 minutes on replacement hardware).
- **Create online WAL backup:**
  ```powershell
  node scripts/backup-restore.mjs backup --db path/to/woopos-local.sqlite --dir D:\WooPOS-Backups
  ```
- **Verify backup integrity:**
  ```powershell
  node scripts/backup-restore.mjs verify --file D:\WooPOS-Backups\woopos-backup-YYYY-MM-DD.sqlite
  ```
- **Clean-Machine Restore Drill:**
  1. Restore the verified `.sqlite` file to `WOOPOS_DB_PATH` on a clean test machine.
  2. Run `PRAGMA integrity_check;` and verify sale counts, `receipt_seq` continuity, `verifySaleHashChain`, `local_payments`, `outbox_events`, and `fiscal_audit_logs`.
- **Quarantined Outbox & Unresolved Fiscal Submissions (`P0-04`):**
  - Inspect `outbox_events WHERE status = 'QUARANTINED'` and `fiscal_submissions WHERE status IN ('UNKNOWN', 'REQUIRES_RECONCILIATION', 'FAILED')`.
  - Use **Sales & Reprints → Sync & Retry Pending** to trigger idempotent reconciliation (`reconcileInvoice` / `reconcileCreditNote`) before escalating.
  - Receipts printed while GRA E-VAT is offline are marked `NON-FISCAL RECEIPT (GRA E-VAT PENDING)` and do not include a fiscal QR/SDC ID until signed.
- **Physical Hardware Acceptance (`P1-07`):**
  - Before pilot sign-off, test each supported printer/drawer model under paper-out, cover-open, offline, and USB/network disconnect conditions; confirm cash drawer pulses only on committed cash sales and never on reprints.

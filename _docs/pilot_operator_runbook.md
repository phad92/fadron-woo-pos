# WooPOS — Stage 3 Validation & Stage 4 Pilot Operator Runbook

## 1. Production Startup Requirements (`WOOPOS_ENV=production`)
Production startup fails closed unless all required environment variables are configured:
- `WOOPOS_ENV=production`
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

## 4. Daily Cashier & Shift SOP
1. **Sign In:** Cashier signs in with their personal 4–6 digit PIN on the dedicated login screen.
2. **Open Shift:** Go to **Shift & Drawer → Open Shift**, count the starting cash float, and enter the exact amount.
3. **Selling:** Scan barcodes (keyboard-wedge USB scanner) or tap products. If a printer disconnects mid-sale, the sale is **already saved** in SQLite — fix the printer paper/cable and use **Sales & Reprints → Reprint** (never ring up the sale twice).
4. **Idle Lock:** After 5 minutes of inactivity (or clicking **Lock**), the terminal locks with a PIN popup while preserving the active cart.
5. **Cash Paid Out:** Any cash removed from the drawer for an admin-processed refund must be recorded via **Cash Paid Out** with the WooCommerce order/refund reference.
6. **Close Shift (Z-Report):** Count physical cash in the drawer and close the shift to record expected vs. counted cash and variance.

## 5. Backup, Restore & Outbox Recovery
- **Create online WAL backup:**
  ```powershell
  node scripts/backup-restore.mjs backup --db path/to/woopos-local.sqlite --dir D:\WooPOS-Backups
  ```
- **Verify backup integrity:**
  ```powershell
  node scripts/backup-restore.mjs verify --file D:\WooPOS-Backups\woopos-backup-YYYY-MM-DD.sqlite
  ```
- **Quarantined outbox / fiscal exceptions:** Inspect `outbox_events WHERE status = 'QUARANTINED'` and `fiscal_audit_logs` before re-queuing or escalating to support.
- **Rollback:** Stop the POS service, restore the verified `.sqlite` backup to `WOOPOS_DB_PATH`, and restart.

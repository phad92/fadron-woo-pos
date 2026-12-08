# Custom WooCommerce POS --- Technical Architecture & MVP Implementation Plan

**Version:** 1.3\
**Date:** 8 December 2026\
**Status:** Updated Architecture Baseline (Client-PC Backend + WooPOS Connector Plugin + GRA E-VAT)

## 1. Executive Summary

Build a Windows desktop point-of-sale (POS) application for one shop and one till, integrated with an existing WooCommerce store hosted on SiteGround. The MVP supports product lookup, barcode scanning, cash checkout, GRA E-VAT fiscalization (QR code & fiscal ID), thermal receipt printing with electronic cash drawer trigger, offline cash sales, secure offline cashier authentication, and reliable reconciliation after internet connectivity returns.

WooCommerce remains the master product catalogue and back office. Because the WooPOS runtime is hosted on the client PC (with a cloud-hosted option only if explicitly requested by the client), there is no separate cloud NestJS/PostgreSQL tier in the default MVP. Instead, the Electron desktop application embeds the local sync engine, tax/E-VAT client, and SQLite outbox, communicating directly with a dedicated **WooPOS Connector** WordPress plugin over HTTPS.

**Core technology stack**

-   **Desktop & Local Backend:** Electron + Angular + Tailwind CSS (configured in Retail Kiosk mode) with an embedded Node.js sync & fiscalization worker
-   **Local database:** SQLite (WAL mode, `synchronous=FULL`, stored in Windows `%APPDATA%` with strict user ACLs and DPAPI-protected secrets)
-   **WordPress / WooCommerce Connector:** Custom **WooPOS Connector** WordPress plugin (`woopos-connector`) providing idempotent order endpoints, catalogue change-feed polling, cashier sync, shift/audit upload, broad-spectrum email & marketing plugin suppression (Mailchimp, HubSpot), and WC admin search/badges
-   **Hardware integration:** Brand-agnostic raw ESC/POS printing via Windows spooler, configurable cash drawer kick pinouts (Pin 2 vs. Pin 5), QR printing (`GS ( k` or raster fallback), and dual-mode barcode capture (keyboard-wedge default + optional USB-COM / HID-POS)
-   **Tax & Fiscal Compliance:** Ghana VAT Act 2025 (Act 1151) tax engine (15% VAT + 2.5% NHIL + 2.5% GETFund = 20% effective on net base) and GRA E-VAT (VSDC/VCIS) integration
-   **Packaging:** Signed Windows installer (EV/OV code-signing certificate)

## 2. Scope

### 2.1 In scope

-   One Windows cashier terminal and one shop running in kiosk/retail focus mode (with supervisor-protected exit/admin path).
-   WooCommerce product and variation sync via Connector change-feed polling (HPOS compatible).
-   Product search, line void / cart clear before tender, and brand-agnostic barcode scanning (keyboard-wedge default; optional USB-COM / HID-POS).
-   Cart, quantities, discounts, optional B2B buyer name/TIN, and Ghana Act 1151 tax breakdown (15% VAT, 2.5% NHIL, 2.5% GETFund).
-   GRA E-VAT submission, fiscal ID & QR code receipt printing, and queued offline fiscalization within the GRA-permitted window.
-   Cash tender, change calculation, sale completion, gap-free hash-chained receipt numbering, and thermal receipt printing (`GHS` currency label).
-   ESC/POS thermal receipt printing (80mm/58mm), feed-and-cut (`GS V 66 0`), and electronic cash drawer kick with configurable pinouts.
-   Offline cashier authentication via DPAPI-keyed offline verifier with 5-attempt brute-force lockout, monotonic clock guard, and 48-hour TTL (capped by GRA offline allowance).
-   Offline cash transactions and shifts stored durably in SQLite with automatic local backup.
-   Idempotent WooCommerce order creation via `POST /wp-json/woopos/v1/orders` keyed on `_woopos_sale_id`.
-   Concrete stock conflict policy: in-store cash sales have financial precedence; oversold items complete with negative stock and raise `NEEDS_PHYSICAL_AUDIT` alerts (no silent overwrites).
-   Broad-spectrum WooCommerce customer email suppression and Mailchimp/HubSpot sync exclusion for in-store orders.
-   Refunds handled in WooCommerce Admin (with `_woopos_receipt_no` searchable in admin, optional supervisor-PIN "Cash paid out" drawer action, and backend detection of POS order refunds for GRA credit note submission).
-   Cashier accounts, roles, shifts (opening/closing cash float), and administrative audit trail.

### 2.2 Out of scope for the MVP

-   Multiple shops or tills.
-   Till-initiated refunds/returns (handled in WooCommerce Admin).
-   Offline card or Mobile Money payment processing.
-   Accounting, payroll, purchasing, and supplier management.
-   Loyalty points and complex promotions.
-   Separate cloud NestJS/PostgreSQL deployment (optional future tier if client requests cloud hosting).

## 3. Architecture and Design Principles

### 3.1 Logical architecture (Client-PC Deployment)

``` text
+-----------------------------------------------------------------------+
| Client Windows PC: Electron + Angular + Tailwind [Kiosk Mode]         |
|                                                                       |
| [ Barcode: Wedge Default / USB-COM ] -> [ Checkout, Discounts, Tax ]  |
| [ ESC/POS Spooler, QR & Pin Config ] -> [ Thermal Printer / Drawer ]  |
| [ Embedded Sync & GRA E-VAT Worker ] -> [ DPAPI Secret Store ]        |
+-----------------------------------+-----------------------------------+
                                    |
+-----------------------------------v-----------------------------------+
| Local Data Layer (SQLite - WAL, synchronous=FULL)                     |
| - Cached catalogue & stock snapshot                                   |
| - Offline cashier verifiers (DPAPI-keyed + monotonic clock + TTL)     |
| - Local sales (gap-free receipt seq + hash chain), shifts, payouts    |
| - Durable outbox (orders, GRA fiscal queue, shifts, audit logs)       |
+-------------------+-----------------------------------+---------------+
                    |                                   |
          HTTPS (Polling & Push)                  HTTPS (REST/JSON)
                    |                                   |
+-------------------v-------------------+ +-------------v---------------+
| SiteGround WordPress + WooCommerce    | | GRA E-VAT API (VSDC / VCIS) |
| [ WooPOS Connector Plugin ]           | | - Fiscal signing & SDC ID   |
| - POST /woopos/v1/orders (idempotent) | | - QR payload & timestamp    |
| - GET  /woopos/v1/products/changes    | | - Credit notes for refunds  |
| - GET  /woopos/v1/refunds/changes     | +-----------------------------+
| - Email, Mailchimp & HubSpot filters  |
| - Admin search (_woopos_receipt_no)   |
+---------------------------------------+
```

Because the till runs on the client PC behind a shop router, WooCommerce cannot push inbound webhooks to it. All catalogue updates, cashier updates, and admin-processed refunds are retrieved by periodic HTTPS polling against the WooPOS Connector plugin.

> **Optional Cloud Deployment:** If the client later requests cloud hosting, the embedded sync/GRA worker and SQLite outbox can be extracted to a managed cloud NestJS + PostgreSQL service (using `INSERT ... ON CONFLICT DO NOTHING` and `SELECT ... FOR UPDATE SKIP LOCKED` rather than in-transaction HTTP calls) without changing the Angular UI or the WooPOS Connector plugin.

### 3.2 Responsibilities

| Component | Responsibility |
| :--- | :--- |
| **Angular renderer** | Cashier UI, product search, cart, line void, discounts, Act 1151 tax breakdown, cash tender, change calculation, sales history, shift views, and hardware test panel. |
| **Electron main process** | Application lifecycle (Kiosk mode with supervisor exit), raw ESC/POS formatting & QR rendering, configurable cash drawer kick pulses, barcode capture (keyboard-wedge default + optional USB-COM/HID-POS), DPAPI secret storage, and SQLite backup. |
| **Preload bridge** | Narrow, typed, validated IPC interface exposed to Angular via `contextBridge`. |
| **Repository layer (SQLite) & local worker** | Abstracted repository interface backed by SQLite (WAL, `synchronous=FULL`) for the single-till MVP—allowing a future swap to MariaDB/PostgreSQL for multi-till LAN or cloud setups—plus outbound sync and GRA queues. |
| **WooPOS Connector plugin** | WordPress plugin on SiteGround: HMAC-authenticated `/woopos/v1/*` endpoints, idempotent order creation (`_woopos_sale_id`), HPOS-compatible change feeds, email/Mailchimp/HubSpot suppression, stock oversell handling, and WC Admin receipt search/badges. |
| **GRA E-VAT client** | Submits invoices & refund credit notes to GRA VSDC/VCIS, stores SDC ID & QR payload on the sale, and enforces the offline submission window. |

### 3.3 Non-negotiable principles

1.  **WooCommerce owns the product catalogue.** Product edits originate in WooCommerce, not the POS.
2.  **Local durability first.** A cash sale is committed to local SQLite (WAL + `synchronous=FULL`) with a gap-free receipt number and hash chain before the receipt is printed or the UI reports success.
3.  **Physical sale precedence.** In-store cash transactions represent real-world physical asset exchanges. If an item was oversold while offline, WooCommerce records the completed sale (reducing stock into negative) and flags `NEEDS_PHYSICAL_AUDIT` rather than rejecting the order.
4.  **Idempotent order creation on WordPress.** Duplicate-order prevention is enforced server-side in `POST /wp-json/woopos/v1/orders` by checking `_woopos_sale_id` under a database lock before creating an order.
5.  **Bounded offline operation.** Offline login enforces a 5-attempt PIN lockout, monotonic clock check, and a configurable TTL defaulting to 48 hours (capped by the GRA E-VAT offline allowance).
6.  **Total customer privacy & clean marketing data.** In-store walk-in sales have blank billing email, trigger zero WooCommerce customer emails, and are excluded from Mailchimp and HubSpot order syncs.
7.  **Direct hardware control.** Thermal receipts and drawer kicks use raw ESC/POS commands with configurable pinouts, `GHS` currency label, and `GS V 66 0` feed-and-cut.
8.  **Scoped credentials on the PC.** The till authenticates with a plugin-scoped HMAC key stored via Windows DPAPI, rather than raw WooCommerce admin keys. The GRA security key is also DPAPI-protected.

## 4. Hardware and Peripheral Integration

### 4.1 ESC/POS Thermal Receipt Printing & Cash Drawer Kick

1.  **Direct Spooling & Communication:**
    -   Electron main process sends raw ESC/POS byte buffers directly to the Windows print spooler (vendor driver or Generic / Text Only), bypassing Chromium `window.print()`.
    -   Supports 80mm (48 chars/line) and 58mm (32 chars/line) fixed-width templates.
    -   **Currency label:** Receipts print **`GHS`** (ASCII) instead of `GH₵` (U+20B5), because `₵` is absent from standard ESC/POS codepages (PC437/PC858).
2.  **GRA E-VAT QR Code & Tax Lines:**
    -   Receipts itemize Net, NHIL (2.5%), GETFund (2.5%), and VAT (15%) as separate lines, plus GRA SDC ID, timestamp, and scannable QR code.
    -   QR printing supports native ESC/POS `GS ( k` commands with a raster/bitmap fallback for printers lacking native QR support.
3.  **Configurable Cash Drawer Trigger:**
    -   **Pin 2 Pulse:** `\x1b\x70\x00\x19\xfa` (Epson, Star)
    -   **Pin 5 Pulse:** `\x1b\x70\x01\x19\xfa` (Xprinter, Munbyn, clones)
    -   Cash drawer automatically kicks upon cash sale completion.
    -   Dedicated "Open Drawer" and supervisor-PIN "Cash Paid Out" actions log to `local_audit_logs`.
4.  **Auto-Cut & Reprints:**
    -   Feed-and-cut command (`GS V 66 0` -> `\x1d\x56\x42\x00`) executed after printing so trailing lines are not clipped.
    -   Reprints print with a prominent `*** REPRINT ***` header **without** triggering the cash drawer kick.
5.  **Hardware Test Panel:**
    -   Settings screen includes Test Print (with `GHS` and Act 1151 lines), Test QR, Test Cut, and Test Drawer Kick.

### 4.2 Barcode Scanner Integration (Brand-Agnostic)

1.  **Retail Kiosk Mode:**
    -   Electron runs in Kiosk mode (`kiosk: true`, `alwaysOnTop: true`) with a supervisor-PIN "Exit Kiosk / Admin" action for Windows maintenance and driver setup.
2.  **Barcode Capture Modes:**
    -   **Default Mode (Keyboard-Wedge Interceptor):** Works with any off-the-shelf USB scanner. Electron captures `before-input-event` / keydown bursts with a configurable inter-key threshold (default < 25ms) and configurable prefix/suffix (`Enter`), suppressing stray text entry and emitting `BarcodeScannedEvent`.
    -   **Optional Upgrade (USB-COM Virtual Serial / HID-POS):** Supported via `serialport` or `node-hid` (usage page `0x8C`) when a scanner is configured in COM or HID-POS mode. (Windows exclusively locks standard keyboard-class HID devices, so `node-hid` is never used for keyboard-mode scanners.)

## 5. Repository Structure

``` text
woopos/
├── apps/
│   ├── desktop/
│   │   ├── electron/
│   │   │   ├── main.ts
│   │   │   ├── preload.ts
│   │   │   ├── ipc/
│   │   │   ├── printing/          # Windows spooler, ESC/POS, QR (GS ( k / raster), pinouts
│   │   │   ├── scanner/           # Keyboard-wedge default + optional USB-COM / HID-POS
│   │   │   ├── sync/              # Outbox worker, WC polling, GRA E-VAT queue
│   │   │   └── security/          # DPAPI secrets, monotonic clock, SQLite backup
│   │   ├── src/app/
│   │   │   ├── auth/              # Online login & offline PIN unlock with lockout
│   │   │   ├── checkout/          # Cart, line void, discounts, Act 1151 tax, B2B TIN, tender
│   │   │   ├── products/          # Search, grid, barcode handlers
│   │   │   ├── sales/             # Local history & reprints
│   │   │   ├── shifts/            # Float opening/closing, cash paid out, Z-report
│   │   │   ├── sync/              # Outbox, GRA status, conflict alerts
│   │   │   └── settings/          # Hardware test panel (printer, QR, drawer, scanner)
│   │   └── local-db/              # SQLite WAL schema, migrations & repository
│   └── wp-plugin/
│       └── woopos-connector/
│           ├── woopos-connector.php
│           ├── includes/
│           │   ├── class-auth.php             # Scoped HMAC verification
│           │   ├── class-orders-endpoint.php  # Idempotent POST /woopos/v1/orders
│           │   ├── class-sync-endpoints.php   # Products, cashiers, shifts, refunds, audits
│           │   ├── class-email-marketing.php  # Email, Mailchimp & HubSpot suppression
│           │   └── class-admin-ui.php         # Receipt search, POS badge, conflict list
│           └── composer.json
├── packages/
│   ├── tax-engine/                # Shared Ghana Act 1151 (VAT/NHIL/GETFund) & rounding rules
│   ├── contracts/                 # Shared DTOs and WooPOS Connector API contracts
│   └── shared-types/              # Common enums, ESC/POS templates
├── tests/
│   ├── integration/
│   ├── e2e/
│   └── fixtures/
└── docs/
    ├── architecture.md
    ├── api.md
    └── operations.md
```

## 6. Data Model

### 6.1 Local SQLite tables (Client PC)

| Table | Important fields | Purpose |
| :--- | :--- | :--- |
| `cached_cashiers` | `id`, `name`, `offline_verifier`, `salt`, `role`, `status`, `failed_attempts`, `locked_until`, `cached_at`, `expires_at` | Offline till login with DPAPI-keyed verifier & lockout |
| `local_products` | `wc_product_id`, `variation_id`, `sku`, `barcode`, `name`, `price_minor`, `tax_class`, `manage_stock`, `cached_stock`, `catalogue_version` | Offline sellable product catalogue |
| `local_shifts` | `id`, `terminal_id`, `cashier_id`, `opening_float_minor`, `cash_paid_out_minor`, `closing_cash_minor`, `opened_at`, `closed_at`, `sync_status` | Local cash drawer tracking |
| `local_sales` | `id`, `shift_id`, `cashier_id`, `receipt_seq`, `receipt_number`, `prev_hash`, `row_hash`, `status`, `currency`, `net_minor`, `nhil_minor`, `getfund_minor`, `vat_minor`, `discount_minor`, `total_minor`, `buyer_name`, `buyer_tin`, `fiscal_status`, `fiscal_sdc_id`, `fiscal_qr`, `sync_status`, `wc_order_id`, `created_at` | Hash-chained locally committed sales with GRA fiscal fields |
| `local_sale_items` | `id`, `sale_id`, `wc_product_id`, `variation_id`, `sku_snapshot`, `name_snapshot`, `quantity`, `unit_price_minor`, `net_minor`, `nhil_minor`, `getfund_minor`, `vat_minor`, `line_total_minor` | Immutable line items for receipts & sync |
| `local_payments` | `id`, `sale_id`, `method`, `amount_minor`, `received_minor`, `change_minor` | Cash tender & change record |
| `outbox_events` | `id`, `event_type`, `aggregate_id`, `payload`, `status`, `attempts`, `next_attempt_at` | Durable queue for WooCommerce & GRA uploads |
| `sync_cursors` | `stream_name`, `last_cursor`, `last_success_at` | Incremental polling checkpoints (products, refunds) |
| `local_settings` | `key`, `value` | Hardware settings (printer, QR mode, drawer pin), monotonic `last_seen_time` |
| `local_audit_logs` | `id`, `actor_id`, `action`, `payload`, `created_at`, `sync_status` | Manual drawer opens, cash paid out, reprints, kiosk exits |

### 6.2 WordPress / WooPOS Connector Storage

-   **WooCommerce HPOS Order Meta:**
    -   `created_via` = `'woopos'` (set server-side by the Connector plugin)
    -   `_woopos_sale_id` (UUID, indexed/unique check)
    -   `_woopos_receipt_no` (searchable in WC Admin)
    -   `_woopos_terminal_id`, `_woopos_cashier_id`, `_woopos_fiscal_sdc_id`
-   **Plugin Tables (`wp_woopos_*`):**
    -   `wp_woopos_sale_locks` / unique `_woopos_sale_id` index for idempotent order creation
    -   `wp_woopos_shifts` (synced shift Z-reports and cash-paid-out records)
    -   `wp_woopos_conflicts` (`sale_id`, `wc_order_id`, `type` [`OVERSELL` | `TOTAL_MISMATCH`], `expected_value`, `observed_value`, `status` [`NEEDS_PHYSICAL_AUDIT` | `RESOLVED`])
    -   `wp_woopos_audit_logs` (synced terminal audit events)

## 7. WooPOS Connector API & Synchronization Protocol

### 7.1 Connector Endpoints (`/wp-json/woopos/v1/...`)

All endpoints authenticate via HMAC-SHA256 request signing using a plugin-scoped terminal key and timestamp/nonce check. SiteGround SG Optimizer caching and SG Security rate-limiting/bot-protection rules must exclude `/wp-json/woopos/*`.

| Method | Endpoint | Purpose |
| :--- | :--- | :--- |
| `GET` | `/woopos/v1/bootstrap` | Fetch store tax settings, authorized cashiers (offline verifiers), and initial catalogue |
| `GET` | `/woopos/v1/cashiers` | Sync updated cashier accounts and revocation status |
| `GET` | `/woopos/v1/products/changes?cursor=...` | Incremental HPOS-compatible product, variation, price, and barcode feed |
| `POST` | `/woopos/v1/orders` | **Idempotent** order creation keyed on `_woopos_sale_id`; returns existing `wc_order_id` if already created |
| `GET` | `/woopos/v1/orders/by-sale/{uuid}` | Reconciliation lookup using `wc_get_orders` on `_woopos_sale_id` |
| `GET` | `/woopos/v1/refunds/changes?cursor=...` | Poll WooCommerce Admin refunds on POS orders for GRA credit-note submission & shift reporting |
| `POST` | `/woopos/v1/shifts` | Upload opened/closed shift summaries and cash-paid-out events |
| `POST` | `/woopos/v1/audit` | Upload local audit logs and receipt-sequence/hash-chain verification |

### 7.2 Idempotent Order Creation & Timeout Recovery

1.  **Local Commit First:** `local_sales` and `outbox_events` commit in SQLite before printing.
2.  **Idempotent Connector Endpoint:** `POST /wp-json/woopos/v1/orders` acquires a WordPress DB lock (`GET_LOCK('woopos_sale_' . $sale_id, 5)` or unique key insert in `wp_woopos_sale_locks`), checks `wc_get_orders(['meta_key' => '_woopos_sale_id', 'meta_value' => $sale_id])`, and returns the existing `wc_order_id` if found.
3.  **Timeout Recovery:** If the HTTP response drops mid-flight, the local outbox worker safely retries `POST /wp-json/woopos/v1/orders` (or queries `GET /woopos/v1/orders/by-sale/{uuid}`) and receives the already-created `wc_order_id` without creating a duplicate.
4.  **Revoked Cashier Handling:** If a cashier is revoked while offline, sales committed prior to revocation still sync and are flagged for review rather than rejected.

### 7.3 Tax Calculation & Total Verification (Act 1151)

1.  **Shared Tax Engine:** Both POS and WooCommerce use the Act 1151 breakdown: 15% VAT + 2.5% NHIL + 2.5% GETFund on the same net base (20% effective; for tax-inclusive shelf prices, `net = gross / 1.20`).
2.  **Explicit Line Totals:** `POST /woopos/v1/orders` sends explicit `subtotal`, `total`, and tax lines per item.
3.  **Mismatch Check:** After order creation, the Connector compares WooCommerce's stored `total` against the POS `total_minor` and records a `TOTAL_MISMATCH` conflict in `wp_woopos_conflicts` if they differ.

### 7.4 Stock Conflict Workflow & In-Store Sale Precedence

1.  **Physical Precedence:** Completed in-store cash sales are always recorded in WooCommerce with `status: completed` and `created_via = 'woopos'`.
2.  **Oversell Detection:** After reducing stock, for any item with `manage_stock = true` whose resulting stock is `< 0`, the Connector inserts a row into `wp_woopos_conflicts` (`type: OVERSELL`, `status: NEEDS_PHYSICAL_AUDIT`).
3.  **Zero Silent Overwrites:** The POS never overwrites WooCommerce stock with its cached quantity.

### 7.5 Email, Mailchimp & HubSpot Suppression

1.  **Blank Walk-In Email:** POS orders leave `billing_email` blank (and `customer_id = 0`).
2.  **WooCommerce Email Hooks:** The Connector disables `customer_completed_order`, `customer_processing_order`, `customer_on_hold_order`, `customer_invoice`, `customer_note`, and `customer_refunded_order` emails when `$order->get_meta('_woopos_sale_id')` is present, and clears recipient addresses as a fallback.
3.  **Mailchimp & HubSpot Exclusion:** The Connector hooks into Mailchimp for WooCommerce (e.g., `mailchimp_should_push_order`) and HubSpot for WooCommerce order-sync filters to exclude orders carrying `_woopos_sale_id`.

## 8. Security, Offline Auth & Data Durability

1.  **Offline Cashier Auth:** The server never ships raw `pin_hash`. The Connector provides a derived offline verifier keyed with a terminal secret stored in Windows DPAPI.
2.  **Brute-Force Lockout & Monotonic Clock:** 5 consecutive failed PINs lock the cashier for 15 minutes (unlockable by supervisor PIN). `local_settings.last_seen_time` (protected via DPAPI) prevents extending the offline TTL by setting the Windows clock backwards.
3.  **Offline TTL:** Configurable (default **48 hours**), automatically capped at `min(48h, GRA_OFFLINE_ALLOWANCE)` when GRA E-VAT offline limits apply. An open shift is allowed to complete if the TTL expires mid-shift.
4.  **Tamper & Crash Durability:** SQLite runs in WAL mode with `synchronous=FULL` and periodic automated backups (e.g., to a secondary drive/folder). Each sale carries a gap-free `receipt_seq` and `row_hash` chaining `prev_hash`; the Connector flags any gap or broken chain.

## 9. Phased Implementation Plan

-   **Phase 1 --- Discovery & Connector PoC (1 week):**
    -   Confirm GRA E-VAT onboarding status, obtain staging credentials/API spec, and verify offline window rules.
    -   Configure Act 1151 tax rates (15% VAT, 2.5% NHIL, 2.5% GETFund) on WooCommerce staging.
    -   Identify client's printer and scanner models; test `GHS` receipt template + QR (`GS ( k` / raster) on real hardware.
    -   Build minimal `woopos-connector` plugin on SiteGround staging (configure real cron + SG Optimizer/Security exclusions).
    -   Verify idempotent `POST /woopos/v1/orders`, zero customer emails, Mailchimp/HubSpot exclusion, and oversell behaviour.
-   **Phase 2 --- Data Model, Tax Engine & Catalogue Sync (1--1.5 weeks):**
    -   Implement SQLite WAL schema, hash-chained `local_sales`, DPAPI secret storage, and monotonic clock guard.
    -   Implement shared Act 1151 tax engine and incremental `/woopos/v1/products/changes` polling.
-   **Phase 3 --- Cashier UI, Hardware & GRA E-VAT (2--3 weeks):**
    -   Implement Electron Kiosk mode (with supervisor exit), keyboard-wedge barcode capture (+ optional USB-COM/HID-POS), and Windows spooler ESC/POS + QR printing.
    -   Implement cart, line void, discounts, optional B2B TIN, cash tender, and shift open/close/cash-paid-out.
    -   Implement GRA E-VAT client (online fiscalization + offline queue + credit notes on admin refunds).
-   **Phase 4 --- Outbox Sync, Admin UI & Hardening (1.5--2 weeks):**
    -   Implement durable outbox worker, timeout reconciliation, and `/woopos/v1/refunds/changes` polling.
    -   Build WC Admin receipt-number search, POS badge, and `wp_woopos_conflicts` dashboard.
    -   Package signed Windows installer and automated SQLite backup.
-   **Phase 5 --- Pilot & Production Release (1 week):**
    -   On-site installation on client Windows PC, hardware verification, full shift & E-VAT reconciliation test.

*(Estimated total: ~7–9 weeks for one developer, including hardware/GRA buffer.)*

## 10. Acceptance Tests

| Test Scenario | Step / Action | Expected Result |
| :--- | :--- | :--- |
| **Normal Cash Sale + E-VAT** | Scan barcode, tender cash, click Complete (online). | Local sale commits with hash chain; GRA returns SDC ID & QR; drawer kicks; receipt prints `GHS`, separate VAT/NHIL/GETFund lines, and QR; WC order created (`created_via: woopos`). |
| **Idempotent Retry / Timeout** | Drop connection mid-`POST /woopos/v1/orders` and retry 3 times. | Exactly 1 WooCommerce order created; all retries return the same `wc_order_id`. |
| **Tax & Discount Parity** | Sell discounted, multi-qty, taxed basket. | POS receipt total equals WooCommerce order total; no `TOTAL_MISMATCH` conflict. |
| **Offline Cashier & Clock Guard** | Disconnect network; log in; set Windows clock back 24h. | Offline login works within TTL; setting clock back triggers monotonic clock block. |
| **Offline Sale & Sync** | Complete 3 cash sales offline; reconnect. | Gap-free receipt numbers & hash chain intact; outbox submits to GRA within allowed window and syncs to WooCommerce. |
| **Oversell Precedence** | Sell last unit online; sell same item offline; reconnect. | POS order completes in WC with negative stock; `wp_woopos_conflicts` logs `NEEDS_PHYSICAL_AUDIT`. |
| **Email, Mailchimp & HubSpot** | Complete POS sale on staging with Mailchimp & HubSpot active. | Zero customer emails sent; order excluded from Mailchimp and HubSpot sync. |
| **Admin Refund & Credit Note** | Refund POS order in WC Admin using receipt number search. | Order found by `_woopos_receipt_no`; POS polls refund and submits GRA credit note. |
| **Reprint & Drawer Pinout** | Reprint last receipt; test Pin 2 vs Pin 5 in Settings. | Reprint has `*** REPRINT ***` and does **not** kick drawer; Test Drawer opens with configured pin. |

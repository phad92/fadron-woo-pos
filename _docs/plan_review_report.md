# Review of the Custom WooCommerce POS Architecture & MVP Plan (v1.2)

**Reviewed document:** `custom_woocommerce_pos_architecture_mvp_plan.md` (v1.2, 26 Oct 2026)
**Review date:** 8 December 2026
**Updated:** 8 December 2026, owner answers recorded in §9

---

## 1. Overall verdict

The plan is well organised and covers the right problems for an offline-first single-till POS: saving each sale locally before anything else, an outbox, idempotent ingestion, letting the in-store sale win a stock conflict, ESC/POS control and offline cashier login. The scope is sensible for an MVP.

However, the status line *"Hardened … Edge Cases Resolved"* is **not yet true**. Several mechanisms the plan relies on **will not work as written** with WooCommerce, PostgreSQL/Prisma, or Windows HID. Because they fail silently, emails could go to customers, duplicate orders could appear, and the oversell logic might never run. These issues need fixing before Phase 1. Section 5 lists a few business features an MVP cannot ship without.

| Severity | Count | Theme |
| :--- | :---: | :--- |
| 🔴 Critical | 5 | Order-creation concurrency, WooCommerce origin tagging, reconciliation query, tax/total mismatch, refunds/voids missing |
| 🟠 High | 7 | HID scanning on Windows, offline PIN security, clock tampering, local sale tampering, `GH₵` printing, revoked-cashier sales, job-queue inconsistency |
| 🟡 Medium | 9 | Email suppression gaps, oversell detection, webhooks, price staleness, durability/backup, etc. |
| ⚪ Minor | 6 | Wording, tests, small technical details |

---

## 2. 🔴 Critical issues

### C1. Advisory lock + external HTTP call in the same transaction breaks the duplicate-protection design
§7.2 holds `pg_advisory_xact_lock` inside a transaction that **also calls WooCommerce** and then "releases on commit".

- **Rollback erases the evidence:** if the process crashes or the transaction times out *after* WooCommerce created the order, the transaction rolls back. That includes the `CREATING_IN_WOO` / `UNCERTAIN_TIMEOUT` state. The job returns to `PENDING` and gets created again, which is **exactly the duplicate the design is meant to prevent**.
- **Prisma interactive transactions time out after 5 s by default.** A slow WooCommerce host will regularly exceed that.
- A transaction left open during a network call holds a pool connection and DB locks for seconds.
- Contradiction: the diagram creates the Woo order inside `POST /sales`, but §3.2 and Phase 4 say a background worker does it.

**Fix:**
1. `POST /sales` only **inserts** the sale and the `sync_job` in one short transaction. Use a **unique constraint on `sale_id`** (`INSERT … ON CONFLICT DO NOTHING`); that is your idempotency guarantee, not the advisory lock.
2. The worker claims jobs with `SELECT … FOR UPDATE SKIP LOCKED` (or a lease column), sets `CREATING_IN_WOO` and **commits before** calling WooCommerce.
3. It calls WooCommerce outside any transaction, then commits `SYNCED` in a new transaction.
4. If a job is found in `CREATING_IN_WOO` with an expired lease, always run the reconciliation lookup first and never retry blindly.

Advisory locks become optional. If you keep them, use the session/`bigint` form (`hashtextextended(sale_id::text, 0)`) instead of the 32-bit `hashtext`.

### C2. `_created_via = 'woopos'` cannot be set through the REST API, so all PHP snippets silently do nothing
- `created_via` is a core order **property** (`$order->get_created_via()`), not ordinary meta. The REST API schema marks it **read-only**, and WooCommerce sets it to `rest-api` for REST-created orders. (Verify on your WC version in Phase 1.)
- So the email-suppression filters (§7.4) and the stock filter (§7.3) **never match**. Customer emails would go out and the oversell path would be untested.

**Fix:** tag orders with your own meta in `meta_data`, e.g. `_woopos_sale_id` and `_woopos_terminal_id`, and check `$order->get_meta('_woopos_sale_id')` in PHP. Alternatively, set `created_via` server-side in a `woocommerce_rest_pre_insert_shop_order_object` filter when that meta is present.

### C3. The reconciliation query (`GET /orders?meta_key=_pos_sale_id=<id>`) does not exist
- WC REST v3 `/orders` has no `meta_key` / `meta_value` filter, and the query string as written is also malformed. The lookup would return an unfiltered order list, which risks **linking the wrong order** or always "not found", leading to duplicates.

**Fix (recommended):** you already require an mu-plugin, so add a small custom REST route:
- `GET /wp-json/woopos/v1/orders/by-sale/{uuid}` → uses `wc_get_orders(['meta_key' => '_woopos_sale_id', 'meta_value' => $uuid])`, which works with HPOS.
- Better still, **`POST /wp-json/woopos/v1/orders`** that creates the order *idempotently on the WordPress side*: look up by `_woopos_sale_id` under a lock and return the existing order if found. This removes most of the `UNCERTAIN_TIMEOUT` complexity, because retries become naturally safe.

### C4. Tax, discount and rounding: the POS receipt and the WooCommerce order can disagree
- When an order is created via REST with `line_items`, WooCommerce **recalculates** prices and taxes from the store's tax settings and address. The POS computes tax locally. Rounding mode (per line vs. per order), inclusive vs. exclusive pricing, and discount allocation will produce small differences. The customer's receipt then won't match the books.
- §2.1 lists "discounts" but the plan never says how they map to WooCommerce (line `subtotal` vs. `total`, coupons, or a negative fee line).

**Fix:** define one written pricing/tax algorithm shared by POS and backend (`packages/`). Send explicit `subtotal`, `total` and taxes per line. After creation, **compare Woo `total` with POS `total_minor`** and raise a `sync_conflict` of type `TOTAL_MISMATCH` if they differ. Add an acceptance test with a discounted, multi-quantity, taxed basket.

### C5. Refunds, returns and voids are completely missing
A cash POS cannot go live without: voiding a line or cart before tender, refunding or returning a completed sale (online and **offline**), and taking cash out of the drawer for it. This affects the data model (`local_refunds`, refund outbox events), the WooCommerce sync (`POST /orders/{id}/refunds`), shift cash totals and receipts. Also consider: price override / manual discount with supervisor approval, and "no sale" drawer opens (partly covered).

**Fix:** add a Refunds/Voids section and put it in scope, or explicitly decide that refunds are done in WooCommerce admin and drawer cash is adjusted manually. Either way it must be a documented decision.

---

## 3. 🟠 High-severity issues

### H1. Reading a "USB HID" scanner directly does not work on Windows in keyboard mode
- Windows opens keyboard-class HID devices exclusively, so `node-hid` **cannot read a scanner that presents as a keyboard**. The "Unfocused Barcode Scan" acceptance test only passes if the scanner is switched to **HID-POS** (usage page 0x8C) or **USB-COM (virtual serial)** mode.
- `before-input-event` (the wedge fallback) only fires when the window is focused.
- **Fix:** in §11 Decisions, require a scanner that supports HID-POS or USB-COM mode. Prefer `serialport` + USB-COM, which is simpler. Make the wedge inter-key threshold (25 ms) and prefix/suffix configurable. With kiosk mode, the unfocused case is rare anyway.

### H2. The offline PIN hash is effectively crackable, and lockout counters can be bypassed
- Short PINs (4–6 digits = 10⁴–10⁶ options) can be brute-forced offline from a copied SQLite file, even with Argon2id.
- `failed_attempts` / `locked_until` sit in a file the Windows user can edit. The cashier **is** that Windows user, so the `%APPDATA%` ACLs (§8.2) don't protect against them.
- "Unique per-terminal salt" is wrong terminology: salts must be per hash, per user.
- **Fix:** don't ship the server's `pin_hash`. Derive a separate offline verifier keyed with a terminal secret held in DPAPI/Credential Manager, or encrypt the DB with SQLCipher using a DPAPI-wrapped key. Record the remaining risk explicitly: offline PIN is a convenience control, not strong authentication.

### H3. The 48-hour TTL can be extended by changing the system clock
- The acceptance test checks moving the clock forward. The real attack is setting it **backwards**.
- **Fix:** keep a monotonic `last_seen_time` (and DPAPI-protected server time from the last sync). Block login if the clock is earlier than that. Also make the TTL configurable: a 2-day outage over a weekend would stop trading. Define what happens to a shift that is open when the TTL expires; recommendation: allow it to finish.

### H4. Local sales can be deleted before they sync (cash-theft risk)
- Offline sales sit in an editable SQLite file. A dishonest operator could delete a cash sale before sync.
- **Fix:** per-terminal **gap-free receipt sequence** plus a hash chain (each sale stores the hash of the previous one). The server detects gaps or broken chains and raises an alert. Shift close compares expected cash with counted cash, which the plan already partly does.

### H5. `GH₵` (U+20B5) is not in standard ESC/POS codepages
- PC437, PC858 and similar include `€`/`£` but **not `₵`**. Printing `GH₵` needs a raster/bitmap glyph, or the receipt should use `GHS` / `GHC`.
- **Fix:** decide on the receipt currency label. Add a codepage test print of the exact receipt template on the real printer in Phase 1, not Phase 6.

### H6. Sales from revoked cashiers must still sync
- §8.1 revokes sessions on reconnect, but `POST /sales` must still **accept** sales made before revocation. Otherwise real cash sales are rejected. Validate cashier status *as of the sale timestamp* and flag the sale instead of rejecting it.

### H7. Background processing stack is inconsistent
- §1 says "durable database-backed jobs", the repo tree says "BullMQ workers" (which needs Redis), and §6.1 defines its own `sync_jobs` table. Choose **one**. Recommendation: keep `sync_jobs` in PostgreSQL with `SKIP LOCKED`, or use `pg-boss`, and drop BullMQ/Redis for a single-till MVP.

---

## 4. 🟡 Medium issues

| # | Issue | Recommendation |
| :--- | :--- | :--- |
| M1 | **Email suppression is not "broad-spectrum".** It misses `customer_on_hold_order` and plugin emails that don't use WC email classes (AutomateWoo, Klaviyo, Mailchimp sync). A fake address `walkin-pos@pos.local` can be synced into marketing lists. | Leave billing email **blank** for walk-in orders. Add `customer_on_hold_order`. Check installed marketing plugins and exclude orders tagged `_woopos_sale_id`. Verify with an SMTP log / mail catcher in Phase 1. |
| M2 | **The stock filter targets the wrong hook.** `woocommerce_can_reduce_order_stock` controls *whether stock is reduced*, not whether order creation is blocked. REST order creation generally doesn't block on stock. §2.1 says "generate backorder orders" while §7.3 says "completed order with negative stock", which contradict each other. | Confirm the real behaviour in Phase 1, possibly with no filter at all. Choose one policy (recommended: completed order, negative stock, conflict row) and remove the "backorder orders" wording. |
| M3 | **Oversell detection is undefined.** "NestJS identifies the negative balance" doesn't say how. | After `SYNCED`, read back stock for the sold items (or use the `product.updated` webhook) and create a `sync_conflict` when stock < 0. Skip products with `manage_stock = false`. |
| M4 | **Webhooks are unreliable and unsecured in the plan.** | Verify `X-WC-Webhook-Signature` (HMAC). Add a periodic `modified_after` polling job as fallback. Specify where NestJS is hosted: it needs a public HTTPS endpoint, not the till PC. |
| M5 | **Price and catalogue staleness offline.** | The sale uses the cached POS price. Send explicit line totals to Woo and record `catalogue_version` on each sale. Show the cache age in the status bar. |
| M6 | **Local durability and backup.** | SQLite in WAL mode with `synchronous=FULL`. Do periodic local backups of unsynced data (e.g. to a USB drive or second disk). Alert when the outbox is older than N hours. A failed till disk currently loses unsynced cash sales. |
| M7 | **Sync ordering and FKs.** | Define the order: shift open → sales → refunds → shift close. Make `POST /sync/batch` idempotent per item with per-item results. Pick one of single `POST /sales` or batch for the till (both currently exist). |
| M8 | **Central `stock_balances` / `inventory_movements` duplicate WooCommerce stock.** Two sources of truth for stock. | For the MVP, keep WooCommerce as the only stock owner and keep only a movement log for audit. Defer the balance table. |
| M9 | **Kiosk mode operations.** `kiosk + alwaysOnTop` makes support, Windows updates and printer drivers hard to manage. | Add a supervisor-protected "exit kiosk / admin" path. Plan auto-update behaviour (only between shifts, never during a sale). Budget for an EV/OV code-signing certificate (SmartScreen). |

---

## 5. Gaps / missing decisions

1. **Fiscal / tax-invoice compliance.** If the business is VAT-registered in Ghana, check the GRA E-VAT invoicing requirements: receipt content, numbering, and possibly real-time reporting. This could change receipt numbering and the offline design.
2. **Hosting & operations for NestJS + PostgreSQL:** where it runs, backups, monitoring, TLS, and who gets alerts.
3. **Terminal provisioning flow:** how `device_id` is generated and bound, and how a replacement till is enrolled.
4. **Shift reports / Z-report contents**, and what happens when the till is closed with sales still unsynced.
5. **Who uses the "management dashboard"?** No admin UI is listed in the repo structure or the phases.
6. **Raw printing implementation:** Windows spooler `WritePrinter` needs a native module or helper process. Choose the library early (native module rebuilds for Electron are a common time sink). `better-sqlite3` and `node-hid`/`serialport` have the same issue.
7. **Team size / estimate:** the phases add up to about **5.5–9 weeks**. That is aggressive for this scope plus refunds, hardware and an admin UI, especially for one developer. Add a buffer of about 30%, mainly for hardware and WooCommerce surprises.

---

## 6. ⚪ Minor issues

- The "Concurrent Duplicate Uploads" test should assert the **same `wc_order_id`** and exactly one Woo order, not just "the same `saleId`".
- Use `GS V 66 0` (feed then cut) rather than `GS V 0`, so the last lines aren't cut off.
- Drawer pulse bytes and pin mapping (`m=0` → pin 2, `m=1` → pin 5) are correct. 👍
- `users` has both `pin_hash` and `password_hash`. Fine, but document which one is used where (see H2).
- The "Cache-Control: no-cache" note is harmless but doesn't replace C3. Page caches usually skip authenticated REST calls anyway.
- Change the status line to *"Draft — under review"* until the critical items are resolved.

---

## 7. Recommended changes to Phase 1 / the PoC (§12)

Extend the proof of concept so it **disproves the risky assumptions first**:

1. Create an order via REST with `_woopos_sale_id` meta. Confirm what `created_via` becomes and that the mu-plugin filters match (C2).
2. Implement and test the custom `woopos/v1` idempotent create/lookup endpoint (C3).
3. Create a discounted, taxed, multi-quantity order and compare Woo totals with the POS calculation (C4).
4. Sell an out-of-stock item via REST and observe the actual stock and order behaviour (M2).
5. Run the worker crash-test: kill the worker after the Woo call and before commit, then confirm there is no duplicate (C1).
6. Check the scanner in HID-POS / USB-COM mode (H1), and print a test of the real receipt template including the currency symbol (H5).
7. Capture all outgoing mail with an SMTP logger and confirm no email reaches the customer (M1).

---

## 8. Questions for the owner (answered 8 Dec 2026)

| # | Question | Answer |
| :--- | :--- | :--- |
| 1 | Refunds/returns at the till? | **Handled in WooCommerce admin** |
| 2 | VAT-registered / GRA E-VAT? | **Yes** |
| 3 | Hosting? | ~~Cloud~~ **WordPress on SiteGround; the WooPOS backend runs on the client's PC** (cloud only if the client asks) |
| 4 | Marketing/email plugins? | **Mailchimp, HubSpot** |
| 5 | Scanner/printer models? | **Unknown brand** |
| 6 | 48 h offline limit OK? | **Yes** |

---

## 9. Impact of the owner decisions

### 9.1 Refunds handled in WooCommerce admin → C5 resolved by decision, with follow-ups
- The POS still needs **line void / clear cart before payment**. That's trivial and stays in scope.
- **Shift cash gap:** if cash is handed back at the counter for a refund, the drawer will be short against the POS's expected cash. Add one of:
  - a supervisor-PIN **"Cash paid out"** drawer action (amount + WC order/refund reference) recorded in the shift, **or**
  - the backend pulls WooCommerce refunds on POS orders (refund webhook / polling) and the shift/daily report shows them.
- **Finding the order in admin:** store the POS receipt number in order meta (`_woopos_receipt_no`) and make it searchable in the WC admin order list, so staff can find the order from a paper receipt.
- Staff must tick **"Restock refunded items"** correctly. Put this in the training notes.
- **E-VAT:** a refund needs a **credit note** reported to GRA (see 9.2). WooCommerce admin won't do that, so the backend must detect refunds on POS orders and submit the credit note.

### 9.2 VAT-registered → new workstream: GRA E-VAT compliance (largest change)
> [!IMPORTANT]
> Compliance is now a core requirement, not an add-on. Confirm the details below with your accountant / GRA onboarding before coding. The points come from public sources and need verifying.

**Tax rates (VAT Act 2025, Act 1151, effective 1 Jan 2026):** 15 % VAT + 2.5 % NHIL + 2.5 % GETFund, all calculated **on the same net base** (20 % effective). The COVID-19 levy is abolished. For VAT-inclusive shelf prices: net = gross ÷ 1.20.
- Receipts must show NHIL, GETFund and VAT **as separate lines**.
- This settles C4: the **shared POS/backend tax engine is the source of truth**. WooCommerce receives explicit line totals and taxes, and its tax settings must be configured to match (verify in Phase 1).

**E-VAT invoicing (if your business is onboarded / required to integrate):**
- Each sale is submitted to GRA's E-VAT API (VSDC). The response contains elements that **must be printed on the receipt**: a QR code, SDC/fiscal ID, signature/timestamp.
- This **changes the checkout flow**:
  - *Online:* till → backend → GRA → receipt printed with QR (adds latency, typically 1–3 s; needs a timeout and fallback).
  - *Offline:* sources suggest offline invoicing is allowed only for a **limited window (reported as ~24 h)**, with automatic later submission. That **conflicts with the 48 h credential TTL** (answer 6). The offline limit should be **min(48 h, GRA offline allowance)**.
- The GRA security key lives **only in the cloud backend**, like the WooCommerce secret.
- **Gap-free receipt numbering** (H4) becomes a compliance requirement, not just theft protection.
- **Credit notes** for refunds (9.1).
- **B2B sales:** optional buyer name + TIN fields at checkout.
- **QR printing:** ESC/POS `GS ( k` QR commands if the printer supports them, otherwise print a raster image.

**Plan changes:**
- Add an E-VAT module in the backend: `gra-evat/` with submission queue, retries, credit notes and an audit trail.
- Add `fiscal_*` fields to `sales` / `local_sales`: SDC ID, QR payload, fiscal status (`PENDING` / `SIGNED` / `FAILED`).
- Add an acceptance test: "receipt carries a valid GRA QR" and "offline sale submitted within the allowed window".
- **Timeline: +1.5–2.5 weeks.**
- **Phase 1 action:** confirm the onboarding status, get the GRA staging credentials and API spec, and confirm the offline rules.

### 9.3 Hosting: backend on the client PC, WordPress on SiteGround (revised)
> [!IMPORTANT]
> This replaces the cloud assumption. Proposed architecture: **local-first till + WooPOS Connector plugin**. NestJS and PostgreSQL are dropped for the MVP. The sync engine runs inside the desktop app with SQLite, and WordPress (through the plugin) becomes the back office. The cloud notes below apply only if the client later chooses cloud.

- WooCommerce webhooks **cannot reach a PC behind a home/shop router**. Use polling of a plugin change-feed instead.
- The WooCommerce and GRA credentials will sit on the PC. Store them with DPAPI encryption. Give the till a **plugin-scoped HMAC key** rather than a full WooCommerce admin key, to limit the damage if it leaks.
- The PC holds the only copy of unsynced sales, shifts and audit data. Upload shifts and audit logs to the plugin, and back up SQLite automatically.
- **SiteGround:** use a real cron job (Site Tools) instead of WP-Cron. Exclude `/wp-json/woopos/*` from SG Optimizer caching and SG Security rate limits / bot protection. Allow for PHP execution-time limits.

**Cloud option (only if the client asks):**
- Specify the provider and region. Choose one with good latency from Ghana (e.g. EU-West or Africa/Cape Town).
- Use **managed PostgreSQL** with automated backups and point-in-time recovery.
- NestJS needs a **public HTTPS endpoint** for WooCommerce webhooks, plus outbound access to the WooCommerce and GRA APIs.
- Keep secrets in the provider's secret manager.
- Add uptime monitoring and alerts on outbox age, failed sync jobs and failed GRA submissions.

### 9.4 Mailchimp + HubSpot installed → M1 becomes concrete
- Both plugins hook into WooCommerce order events, so they will most likely **see REST-created POS orders** too.
  - **Mailchimp for WooCommerce** syncs orders/customers to the store's e-commerce data. Walk-in orders would affect revenue stats and post-purchase automations.
  - **HubSpot for WooCommerce** syncs orders as deals/contacts and can inflate pipeline data or create junk contacts.
- **Default recommendation:** exclude POS orders from both.
  - Leave billing email **blank**.
  - Use each plugin's exclusion filter/setting if one exists. Check the installed plugin versions' source for an order-sync filter; Mailchimp's plugin has historically offered hooks such as `mailchimp_should_push_order`.
  - Otherwise, block the sync in the mu-plugin for orders carrying `_woopos_sale_id`.
- **Alternative:** you *want* in-store revenue in HubSpot. Then sync POS orders as one "In-store walk-in" contact with source = POS.
- **Phase 1 test:** create a POS order on staging with both plugins connected to test audiences/portals, and confirm nothing is emailed or synced against your decision.

### 9.5 Hardware brand unknown → design must be brand-agnostic
- **Scanner:** make **keyboard-wedge mode the default**, since it works with every scanner. Direct HID-POS/USB-COM becomes an optional upgrade.
  - Kiosk mode keeps the window focused.
  - Make the "Unfocused Barcode Scan" acceptance test **conditional** on a scanner that supports HID-POS/USB-COM.
- **Printer:** raw printing through the Windows spooler (vendor driver or "Generic / Text Only"). Configurable width, drawer pin, codepage and QR mode (native `GS ( k` vs. raster). The existing hardware test panel covers this. Add a **"Test QR"** button.
- **Currency on receipts:** print **`GHS`**, not `GH₵` (H5).
- **How to identify the devices:**
  - Check the model label underneath the printer (e.g. "XP-80C", "TM-T20III") and the scanner (e.g. "Honeywell 1250g", "Zebra DS2208").
  - Look in Windows *Settings → Printers & scanners* for the printer name.
  - Look in *Device Manager → device → Properties → Details → Hardware IDs* for the VID/PID.
  - Photos of the labels are enough for me to confirm compatibility.
- If buying new: choose an 80 mm printer with native QR and auto-cut, and a scanner with USB-COM/HID-POS mode.

### 9.6 48 h offline limit accepted
- Keep it as a **configurable** setting (default 48 h), with the monotonic-clock guard (H3).
- The effective limit may have to be **lowered to the GRA offline allowance** (see 9.2). Show an on-screen countdown when nearing it.

### 9.7 Revised critical path
1. Fix C1–C4 in the plan, which becomes v1.3.
2. Phase 1 discovery adds: GRA E-VAT onboarding/spec, Mailchimp/HubSpot behaviour, hardware identification, Act 1151 tax configuration in WooCommerce.
3. The PoC (§7) adds: one sale submitted to GRA staging with the QR printed on the real printer.
4. Revised estimate: **about 8–12 weeks** for one developer, including buffer.

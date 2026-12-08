# Phase 1 — Discovery & Connector PoC Checklist

Use this checklist to complete the live/staging verification items for Phase 1.

## 1. SiteGround Staging & Plugin Deployment
1. In **SiteGround Site Tools → Speed → Caching** (SG Optimizer) and **Security**, exclude `/wp-json/woopos/*` from page/dynamic caching, rate limiting, and bot protection.
2. Ensure WordPress uses a **real SiteGround cron job** (disable `WP_CRON` or trigger `wp-cron.php` via Site Tools Cron Jobs).
3. Upload `dist/woopos-connector.zip` in **WP Admin → Plugins → Add New → Upload Plugin** and activate **WooPOS Connector**.
4. Open **WooCommerce → WooPOS** in WP Admin and copy the **Terminal HMAC Secret**.

## 2. WooCommerce Act 1151 Tax Setup (Staging)
Configure WooCommerce **Standard** tax rates (Ghana Act 1151, effective 1 Jan 2026) so WooCommerce and the POS share the same breakdown:
- **NHIL:** `2.5000%` (Priority `1`, Compound `No`)
- **GETFund:** `2.5000%` (Priority `2`, Compound `No`)
- **VAT:** `15.0000%` (Priority `3`, Compound `No`)
- Currency: `GHS`

## 3. Run the Connector PoC Verification Script
From the repository root:

```powershell
node scripts/phase1-poc-verify.mjs --url https://YOUR-STAGING-SITE.com --secret "YOUR_HMAC_SECRET"
```

Expected results:
- `GET /woopos/v1/bootstrap` returns `200 OK` with store currency and products.
- `POST /woopos/v1/orders` returns `201` on first call (`alreadyExisted: false`) and `wcTotalMinor === 12000`.
- Second `POST /woopos/v1/orders` with the same `saleId` returns `200` (`alreadyExisted: true`) with the **same** `wcOrderId`.
- `GET /woopos/v1/orders/by-sale/{saleId}` returns `200` with the matching `wcOrderId`.

## 4. Manual Staging Checks
1. **WC Admin UI:** Search for the PoC `receiptNumber` in **WooCommerce → Orders**; confirm the order appears with the **POS** channel badge.
2. **Email Suppression:** Check your WordPress SMTP/mail log and confirm **zero** customer emails were sent for the PoC order.
3. **Mailchimp & HubSpot:** Confirm the PoC order was **not** pushed to Mailchimp or HubSpot.
4. **Oversell Behaviour:** Run a PoC order for a `manage_stock = true` product with `0` stock; confirm the order completes with negative stock and an `OVERSELL` row appears under **WooCommerce → WooPOS → Recent Sync Conflicts**.

## 5. GRA E-VAT Discovery
- [ ] Confirm business GRA E-VAT onboarding status.
- [ ] Obtain GRA VSDC/VCIS staging credentials, endpoint URLs, and API specification.
- [ ] Confirm maximum allowed offline submission window (e.g. 24h) for `min(48h, GRA_OFFLINE_ALLOWANCE)`.

# Fadron WooCommerce POS — QA Reassessment

**Date:** 9 December 2026  
**Repository:** https://github.com/phad92/fadron-woo-pos  
**Branch:** `main`  
**Reviewed commit:** `4aec7d716027e6d0493e66c3d4efef21e7213a8c`  
**Previous baseline:** `65ffa76d13e10af3c7c47107ec45208de374ba2e`

## Executive verdict

**NOT READY for a customer pilot or live financial transactions.** The absence of GRA API access is now treated as an external integration dependency, not as a reason to halt development of the rest of the POS.

The latest work is a substantial improvement: local cashier sessions, CSRF protection, shift recovery, transactional receipt numbering, GRA submission reconciliation, durable outbox retries, catalogue pagination, and additional tests have been added.

However, the current commit fails CI typechecking. Build and tests are skipped. Several critical financial and operational issues remain, including unsafe development defaults, untrusted monetary values at the WooCommerce endpoint, incomplete fiscal-state propagation, missing offline stock enforcement, and the absence of a packaged Electron shell.

**Engineering foundation:** 6.5/10.  
**Release readiness:** 3.5/10.  
These are review judgements, not measured test scores.

## 1. CI result — release blocker

GitHub Actions run: https://github.com/phad92/fadron-woo-pos/actions/runs/48351734431

- Dependency installation: passed.
- Typecheck: failed.
- Build: skipped.
- Unit/integration tests: skipped.

Error:

```text
packages/contracts/src/index.ts(6,8):
error TS2307: Cannot find module
'@woopos/shared-types' or its corresponding
type declarations.
```

`@woopos/contracts` resolves the dependency through `dist/index.d.ts`, but the `--noEmit` typecheck does not create that output first. Fix workspace-aware TypeScript resolution with project references/build mode or path mappings, then rerun the entire pipeline on a clean Windows runner.

## 2. P0 — release-blocking findings

### P0-01: Runtime silently defaults to development

**File:** `apps/desktop/electron/runtime-config.ts`

Only the exact value `WOOPOS_ENV=production` selects production. Missing or misspelled values silently select development. Development mode permits demo seeding and the stub GRA client. `start-ui.ts` seeds known cashier PINs `1234` and `9999` when the local cashier table is empty.

**Risk:** A misconfigured packaged terminal can start with demo credentials and simulated fiscalization.

**Fix:** Make release builds fail closed. Require explicit development opt-in for demo seeding/stub fiscalization. Reject unknown environment names. Add tests for missing and misspelled environment values.

### P0-02: WooCommerce trusts client-supplied monetary values

**File:** `apps/wp-plugin/woopos-connector/includes/class-orders-endpoint.php`

The endpoint resolves products, but accepts submitted quantity, subtotal, net, tax components and total rather than fully recomputing/validating the transaction against trusted WooCommerce data and an approved discount policy. It also uses `max(1, quantity)`, silently converting zero/negative quantities to one.

**Risk:** A compromised terminal or malformed signed client can create orders with incorrect financial values. HMAC proves possession of the terminal secret; it does not make client-calculated amounts trustworthy.

**Fix:** Validate all fields and recalculate server-side. Define a controlled price-override policy for offline price snapshots, with supervisor authorization and audit. Reject inconsistent totals and invalid quantities.

### P0-03: Placeholder shop TIN can appear on receipts

**Files:** `apps/desktop/electron/start-ui.ts`, `apps/desktop/electron/printing/escpos-receipt.ts`

The default TIN is `C0001234567` if `WOOPOS_SHOP_TIN` is absent. Production configuration does not require a real shop TIN, while the receipt builder prints the configured value.

**Fix:** Remove the fake fallback. Require and validate the merchant TIN for production receipts, or omit it only where the approved receipt format allows that.

### P0-04: Simulated fiscal identifiers need stronger isolation

**Files:** `apps/desktop/electron/sync/gra-evat.ts`, `apps/desktop/electron/runtime-config.ts`

The stub client generates simulated SDC IDs and QR payloads. Although its constructor blocks when `WOOPOS_ENV` is explicitly production, the development-default issue makes that guard insufficient. The `isSimulation` field is also dropped during response validation and is not preserved in receipt rendering.

**Fix:** Carry a simulation/test flag through persistence and rendering. Make it impossible for a release build to instantiate the stub or print simulated identifiers as production fiscal output.

### P0-05: GRA E-VAT conformance remains unverified — external dependency

**File:** `apps/desktop/electron/sync/gra-evat.ts`

The implementation has deterministic submission references, idempotency headers and reconciliation methods. However, the current team does not have access to the GRA API or a GRA test environment. The generic `/invoices`, `/credit-notes`, and `/by-ref/...` endpoints and custom headers therefore cannot currently be verified against the approved GRA API, payload, authentication, signature, response-verification or offline-allowance requirements.

**Assessment distinction:** This is not evidence that the current adapter is wrong; it is an unverified integration boundary. It should not prevent development and automated testing of the rest of the POS. It does prevent us from claiming actual GRA integration, validating genuine SDC/QR output, or approving live fiscal transactions.

**Interim fix:** Introduce a clearly isolated mock GRA adapter behind the same fiscal-adapter contract. It should simulate accepted, rejected, timeout, duplicate, unavailable and uncertain-outcome responses; exercise retry and reconciliation; and mark every generated response and identifier as simulated. Tests must prove that simulation markers survive validation, persistence, API responses, reports and receipt rendering. Production/release configuration must reject the mock adapter.

**Later release gate:** Once GRA API documentation and credentials/test access become available, implement or adapt the real provider against the official specification and complete staging/UAT for authentication, payloads, signatures, SDC IDs, QR payloads, timestamps, credit notes, error handling and timeout-after-acceptance recovery. Do not claim GRA compliance before that verification.

### P0-06: No packaged Electron shell is present

**Evidence:** `apps/desktop/package.json`, `apps/desktop/electron/start-ui.ts`

The start script runs `node dist/electron/start-ui.js`. That starts an HTTP server bound to `127.0.0.1`. The reviewed tree has no Electron main process, `BrowserWindow`, preload bridge, Electron dependency or Windows installer pipeline.

**Risk:** The current implementation is a locally hosted browser UI with Node/Windows printer access, not yet a packaged Windows Electron application.

**Fix:** If Electron is the intended product, add the main process, secure window configuration, lifecycle management, installer/build pipeline and release packaging. Verify clean-machine installation and launch.

## 3. P1 — high-priority functional and financial findings

### P1-01: Shift recovery and offline-auth TTL are inconsistent

**File:** `apps/desktop/electron/ui-server.ts`

Login passes `Boolean(activeShiftId)` to `authenticateOffline`. The shift is persisted in SQLite, but `activeShiftId` is an in-memory variable and starts as `null` after restart. Therefore a persisted open shift is not considered when an expired cashier tries to recover it. Conversely, while any in-memory shift is active, the TTL exception is passed as true for every cashier login, not just the shift owner or an authorized supervisor.

**Fix:** Inspect the persisted open shift before authentication and apply the TTL exception only to its owner or a supervisor-approved recovery path. Test restart, owner recovery, unrelated cashier login and supervisor override.

### P1-02: WooCommerce order payload is committed before fiscalization

**Files:** `apps/desktop/electron/ipc/pos-controller.ts`, `apps/desktop/local-db/sqlite-repository.ts`, `apps/desktop/electron/sync/gra-evat.ts`

The `ORDER_CREATE` outbox payload is saved with `fiscalStatus: PENDING` before GRA fiscalization runs. If the invoice is signed immediately or later during offline reconciliation, the existing WooCommerce order payload is not updated with the SDC ID/QR result.

**Fix:** Define the order/fiscal state lifecycle and update WooCommerce fiscal metadata idempotently after signing/reconciliation, or delay order creation until the required fiscal state is known.

### P1-03: Offline stock is not enforced locally

**File:** `apps/desktop/electron/ipc/pos-controller.ts`

Checkout resolves product identity, price, tax class and status, but does not read `manage_stock`/`cached_stock`, reject quantities beyond available stock, or decrement cached stock during the local sale transaction.

**Risk:** The terminal can repeatedly sell the same cached stock while offline.

**Fix:** Validate and decrement local stock atomically with sale persistence. Define backorders, untracked products and later WooCommerce conflict handling. Test selling the last unit twice while offline.

### P1-04: Discount snapshots are lost on reprint

**Files:** `apps/desktop/local-db/schema.ts`, `apps/desktop/electron/ipc/pos-controller.ts`

The local sale-item schema does not preserve dedicated subtotal and discount fields. The reprint path reconstructs `subtotalMinor` from `net_minor` and sets `discountMinor` to zero.

**Risk:** A discounted sale may not reproduce its original discount breakdown on reprint or reconstruction.

**Fix:** Persist unit price, subtotal, discount, net, each tax component and line total. Reprint from the immutable snapshot. Test that original and reprinted receipts match exactly.

### P1-05: Shift opening/closing amounts lack validation and audit atomicity

**File:** `apps/desktop/electron/ipc/pos-controller.ts`

`recordCashPaidOut` validates a positive integer and wraps its mutation/audit in a transaction. `openShift` and `closeShift` do not apply equivalent validation to opening float and closing cash. Negative or fractional minor-unit amounts can reach SQLite. `closeShift` updates the shift and appends its audit event as separate operations.

**Fix:** Require non-negative integer minor units. Wrap shift mutation and audit insertion in one transaction. Apply the same discipline to opening shifts and test concurrent operations.

### P1-06: Shift and audit synchronization is incomplete

**Files:** `apps/desktop/electron/sync/outbox-worker.ts`, `apps/desktop/electron/sync/connector-client.ts`, `apps/wp-plugin/woopos-connector/includes/class-sync-endpoints.php`

The WordPress plugin exposes shift and audit endpoints, but the desktop connector has no corresponding methods. The outbox worker's `SHIFT_SYNC` and `AUDIT_SYNC` branches mark events `SYNCED` without sending anything remotely. Local shift/audit rows also retain pending sync state.

**Fix:** Implement signed connector methods, enqueue durable events, and mark them synced only after confirmed remote persistence. Add idempotency and retry tests.

### P1-07: Remote WordPress URL permits plain HTTP

**Files:** `apps/desktop/electron/ui-server.ts`, `apps/desktop/electron/runtime-config.ts`

The connector settings route accepts both HTTP and HTTPS. HMAC-authenticated traffic sent to a remote HTTP endpoint exposes request data and permits interception.

**Fix:** Require HTTPS for remote production endpoints. Permit HTTP only for explicit local development hosts and validate this at startup.

### P1-08: HMAC is replayable within the timestamp window and does not bind terminal identity

**Files:** `apps/desktop/electron/sync/connector-client.ts`, `apps/wp-plugin/woopos-connector/includes/class-auth.php`

The signed canonical string includes timestamp, method, route and body, but not the terminal header or query parameters. The WordPress verifier has a five-minute timestamp window but no nonce/replay store.

**Fix:** Include terminal ID and canonical query parameters in the signature. Add a unique request ID/nonce with server-side replay protection and terminal authorization. Cover canonicalization with test vectors.

### P1-09: POS UI catalogue is capped at 200 products

**File:** `apps/desktop/electron/ui-server.ts`

The authenticated `/api/state` response calls `searchProducts('', 200)`. The browser UI uses this response as its product catalogue. The reviewed UI server does not expose a corresponding paginated local product-search endpoint.

**Risk:** A retailer with more than 200 products may not be able to find products beyond the loaded limit.

**Fix:** Add local pagination or server-side search. Ensure barcode lookup is independent of the first-page product list. Test with more than 200 products.

## 4. P2 — additional engineering issues

1. **Printer settings are not persisted.** `start-ui.ts` stores `printerSettings` in a process-local variable; settings updates disappear after restart. Persist them in SQLite/protected configuration.
2. **Runtime log committed to Git.** `apps/desktop/logs/woopos-2026-12-09.log` includes a developer absolute Windows path. Ignore runtime logs and remove the live log from source control.
3. **Simulation marker is dropped.** Preserve `isSimulation` through validation, storage and receipt rendering.
4. **Outbox lease needs concurrency tests.** The lease is 60 seconds. Automatic and manual sync can invoke `runOnce`; the scheduler's `isSyncRunning` flag does not cover manual requests. Add a worker-level guard or lease renewal/ownership and test work exceeding the lease duration.

## 5. Previous findings materially improved

| Previous issue | Current assessment |
|---|---|
| Local API lacked CSRF/Origin checks and shared cashier identity | Substantially improved: loopback/Host/Origin checks, CSRF token, HttpOnly session, rotation and per-session cashier |
| Active shift disappeared after restart | Persisted shift discovery and recovery added; TTL integration still defective |
| Receipt sequence/hash allocation could race | Addressed with `BEGIN IMMEDIATE` and atomic allocation |
| Ambiguous GRA submission could duplicate | Reconciliation and deterministic references added; real GRA support unverified |
| Stub GRA client available in explicit production mode | Constructor guard added; unsafe development default remains |
| Terminal ID hardcoded | Runtime terminal ID validated and propagated |
| Duplicate open-shift migration silently altered history | Migration now preserves records and audits incident |
| Catalogue pagination/variation lifecycle gaps | Improved and covered by new tests |
| Outbox retry handling limited | Lease, backoff, retry limit, quarantine and diagnostics added |

## 6. GRA testing plan while API access is unavailable

The team has confirmed that it does not currently have access to the GRA API for testing. The QA plan is therefore split into two tracks.

### Track 1 — test now with a mock provider
- Keep the fiscal adapter interface independent of the provider implementation.
- Provide deterministic mock responses for accepted, rejected, timeout, duplicate submission, service unavailable and unknown/uncertain outcome.
- Test stable submission references, idempotency, retries, reconciliation and credit-note flows.
- Test offline queuing and recovery after application restart.
- Preserve an explicit `isSimulation`/environment marker end-to-end, including database records, sync payloads, API responses, logs, reports and printed receipts.
- Use unmistakable test-only identifiers. Never present simulated SDC IDs or QR payloads as genuine GRA credentials.
- Ensure production/release configuration refuses to start with the mock provider selected.
- Keep mock fixtures deterministic so automated tests are repeatable.

### Track 2 — complete when GRA access is granted
- Confirm the official API specification, supported endpoints, authentication, signing and certificate requirements.
- Validate invoice and credit-note schemas and required merchant/tax fields.
- Verify genuine SDC identifiers, QR payloads, signatures and timestamps.
- Confirm official error semantics, rate limits, offline allowances and reconciliation rules.
- Run staging/UAT, including timeout-after-acceptance and duplicate-submission cases.
- Record evidence and approval before enabling live fiscal submission.

**Release implication:** GRA API access is not required to finish CI, WooCommerce order validation, local transaction integrity, shift management, stock handling, receipt snapshotting or most outbox tests. It remains a hard gate for claiming GRA compliance and processing live fiscal transactions.

## 7. Verification status

**Verified from repository/CI evidence**
- `main` points to `4aec7d716027e6d0493e66c3d4efef21e7213a8c`.
- Windows GitHub Actions ran for that exact commit.
- Dependency installation passed.
- Typecheck failed in `packages/contracts`.
- Build and tests were skipped.
- New stage-3 P0/P1 test files exist.

**Not verified**
- Passing automated test suite.
- Production build or Windows installer.
- Live WooCommerce staging orders, refunds, stock reduction and recovery.
- Real GRA E-VAT staging/UAT and QR verification.
- Physical printer, drawer, cutter and power-loss behaviour.
- Backup/restore on a real terminal.
- Sustained offline operation and reconciliation after restart.

A test file existing in Git is not evidence that it passed. A simulated GRA client is not evidence of GRA integration.

## 8. Recommended remediation order

### Stage A — Make the code verifiably buildable
1. Fix workspace TypeScript resolution.
2. Get typecheck, build and all tests green on Windows.
3. Preserve CI logs and test results for the release commit.

### Stage B — Close release-blocking trust boundaries
1. Make production mode fail closed.
2. Remove demo PINs and placeholder TIN from release paths.
3. Validate WooCommerce order totals server-side.
4. Require HTTPS for remote connector traffic.
5. Bind terminal ID/query parameters into HMAC and add replay protection.
6. Add a mock GRA adapter with explicit simulation markers and automated scenario coverage. Keep it unavailable in production.

**External dependency / later gate:** Obtain the official GRA API specification and test access. Only then complete real-provider implementation and GRA staging/UAT. Until that happens, label fiscal output as simulated in test environments and do not use it for live fiscal transactions.

### Stage C — Protect offline financial integrity
1. Correct persisted-shift/offline-TTL logic.
2. Enforce and decrement local stock transactionally.
3. Persist discounts and all sale-line monetary snapshots.
4. Validate shift cash amounts and make mutations/audits atomic.
5. Propagate GRA signing/reconciliation state to WooCommerce.
6. Implement real shift/audit synchronization.

### Stage D — Complete the deliverable
1. Package the Electron shell if Windows desktop is the product target.
2. Persist printer and shop settings.
3. Verify printer and drawer on target hardware.
4. Complete backup/restore and power-loss drills.
5. Run controlled internal testing before a customer pilot.

## 8. Release gate

- [ ] CI typecheck, build and tests green on the release commit.
- [ ] Production startup fails closed and cannot seed demo cashiers.
- [ ] No placeholder TIN or simulated fiscal identifier on production receipts.
- [ ] WooCommerce validates all item and monetary fields server-side.
- [ ] GRA integration validated against the actual GRA environment/specification.
- [ ] Offline stock behaviour tested and documented.
- [ ] Shift recovery, paid-outs, closing cash and audit atomicity pass.
- [ ] Fiscal state consistent between SQLite, printed receipt and WooCommerce after retries.
- [ ] Shift and audit synchronization confirmed end-to-end.
- [ ] Windows packaging, printer, drawer, backup, restore and restart recovery pass on target hardware.

## Final recommendation

Continue development. The architectural direction is promising and the latest changes address several important weaknesses. But correctness of financial data, offline stock, fiscal state and release configuration now matter more than adding screens.

**Recommendation: development and controlled internal testing only. Hold customer pilots and live transactions.**

This report is based on source review and available GitHub Actions evidence. It does not claim that tests, GRA staging, WooCommerce production or physical hardware were executed by the reviewer.

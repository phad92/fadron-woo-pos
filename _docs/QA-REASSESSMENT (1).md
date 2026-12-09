# WooPOS — QA Reassessment
**Project:** Fadron Icon Ventures WooCommerce POS  
**Repository:** https://github.com/phad92/fadron-woo-pos  
**Review reference:** Commit `65ffa76d13e10af3c7c47107ec45208de374ba2e`  
**Review date:** 9 December 2026  
**Assessment type:** Follow-up code review against the previous QA recommendations

---

## 1. Executive summary

The latest remediation work represents meaningful progress. The repository now includes improvements to production configuration, offline cashier authentication, catalogue pagination and deletion handling, outbox quarantine and diagnostics, shift constraints, refund tracking, backup verification, and operator documentation.

However, important risks remain in local API security, recovery of active shifts after restart, receipt sequence allocation, fiscal submission idempotency, and terminal configuration. The source and test definitions were inspected, but the test suite was not executed in this review and no successful CI run was independently verified.

A second, earlier implementation (`phad92/shopfloor-checkout`) was also reviewed. It contains useful cashier-workflow and WooCommerce POS patterns, but it is a single-till MVP with materially weaker local persistence and security controls. Its best contributions are UX and operational workflow ideas; its persistence, authentication, sync endpoint and printer implementation should not be transplanted wholesale. The detailed comparison and additional findings are in Section 9.

### Overall verdict

**Not ready for a customer pilot or live financial transactions.**

| Operating stage | Recommendation |
|---|---|
| Development | Proceed |
| Internal testing with test data | Proceed with safeguards |
| Customer pilot | Hold pending P0 closure |
| Live financial transactions | Hold pending P0 closure and GRA validation |

This is a source-level reassessment, not a penetration test, runtime certification, accounting audit, or GRA approval.

---

## 2. Scope and review limitations

The review examined selected implementation files and test definitions, including:

- `apps/desktop/electron/ui-server.ts`
- `apps/desktop/electron/runtime-config.ts`
- `apps/desktop/electron/sync/outbox-worker.ts`
- `apps/desktop/electron/sync/catalogue-sync.ts`
- `apps/desktop/electron/sync/gra-evat.ts`
- `apps/desktop/electron/ipc/pos-controller.ts`
- `apps/desktop/electron/security/offline-auth.ts`
- `apps/desktop/local-db/sqlite-repository.ts`
- `apps/desktop/local-db/schema.ts`
- `apps/desktop/tests/security.test.ts`
- Related remediation tests and repository documentation

**Not performed:** local installation, build, automated test execution, live WooCommerce integration, real GRA E-VAT submission, penetration testing, multi-terminal concurrency testing, physical printer testing, or restore drill on a production-like device.

A lack of independently verified CI results must not be interpreted as proof that tests fail; it means passing results were not established by this review.

---

## 3. Previous recommendations — reassessment

| Area | Reassessment | Evidence / remaining work |
|---|---|---|
| Production configuration and demo credentials | Improved | Production configuration requires configured secrets, WooCommerce URL, GRA endpoint/key and printer name; demo seeding is disabled in production. Validate startup and secret handling end-to-end. |
| Local API authentication | Partially addressed | Cashier and supervisor checks exist. Browser-origin, CSRF and session isolation controls remain insufficiently demonstrated. |
| CSRF protection | Open | Host-header checking is not a substitute for Origin validation and CSRF protection. |
| Catalogue pagination | Improved | Bootstrap and incremental sync loop through pages. Verify termination, duplicate pages, interrupted runs and cursor consistency. |
| Product deletion / trashed status | Improved | Deletion-related changes are represented in sync. Verify all product and variation lifecycle transitions. |
| Product variation synchronization | Partially addressed | Variation identifiers are used in local product lookup. Test parent deletion, variation deletion, SKU/barcode collisions and status changes. |
| GRA E-VAT HTTP adapter | Partially addressed | HTTP adapter, timeout and response mapping exist. Actual protocol, authentication, signing, retry and QR requirements remain unverified against GRA specifications and credentials. |
| Fiscal audit trail | Improved | Attempt, signed and offline-queued events are recorded. Confirm immutability, retention, and transaction boundaries. |
| Outbox error handling | Improved | Unknown events and max-retry events are quarantined; diagnostics are exposed. Verify operator visibility and safe replay/recovery. |
| Refund duplicate protection | Partially addressed | Local processed-refund tracking exists. A crash after remote acceptance but before local persistence can still lead to duplicate submission unless the remote endpoint supports idempotency/reconciliation. |
| Shift integrity | Improved | A database constraint prevents multiple open shifts per terminal. Validate migration behaviour and restart recovery. |
| Receipt numbering and hash chain | Open | Receipt coordinates are read before the sale transaction. Concurrent sales may contend for the same sequence/hash predecessor. Allocate and persist under one serialized transaction. |
| QR / fiscal receipt validity | Open for production | Stub-generated identifiers and QR URLs are test data, not GRA-issued fiscal credentials. Production receipts must only display verified GRA responses. |
| Backup and restore | Improved, not operationally certified | Backup and integrity verification code exists. A documented restore drill, encryption/key recovery and data-integrity reconciliation are still required. |
| Printer and cash drawer | Partially addressed | Hardware test scripts and transport adapters exist. Physical acceptance testing on supported Windows hardware remains outstanding. |
| CI and repeatable verification | Not verified | No successful workflow run or commit status was independently established during this review. |

---

## 4. Defects and required remediation

### P0 — Blockers before customer pilot

#### P0-01: Local API browser security and session protection

**Affected file:** `apps/desktop/electron/ui-server.ts`  
**Observed behaviour:** The server validates the Host header and checks whether a cashier is active. The active cashier is held in a process-wide variable. The reviewed routes do not demonstrate a complete Origin/CSRF/session security boundary.

**Risk:**
- A malicious website or locally reachable process may attempt to induce requests to the local POS service.
- A single global cashier identity is not a robust per-session security model.
- Host validation alone does not establish that a request originated from the trusted POS UI.

**Required changes:**
1. Bind the service only to the intended loopback interface.
2. Validate the `Origin` header against the exact trusted UI origin for state-changing browser requests; reject missing or unexpected origins where appropriate.
3. Implement a CSRF defence for state-changing requests. Use a synchronizer token or another well-reviewed pattern appropriate to the local application.
4. Use secure, unpredictable session identifiers and explicit session lifecycle handling. Do not rely solely on a process-global `activeCashier`.
5. Enforce idle timeout, logout invalidation and session rotation after authentication or privilege changes.
6. Add security headers and restrictive content security policy for the UI.
7. Avoid returning stack traces or internal exception details to the browser.

**Acceptance criteria:**
- Requests with an untrusted or missing Origin cannot perform state-changing operations.
- Requests without a valid CSRF defence are rejected.
- A session cannot be reused after logout or expiry.
- Two independent browser sessions cannot silently share cashier identity.
- Security tests cover login, logout, role escalation attempts, cross-origin requests and session expiry.

#### P0-02: Active shift recovery after application restart

**Affected files:** `apps/desktop/electron/ui-server.ts`, `apps/desktop/electron/ipc/pos-controller.ts`

**Observed behaviour:** `activeShiftId` is held in memory. The shift itself is stored in SQLite. After a process restart, the in-memory value is lost even if an open shift remains in the database.

**Risk:** A cashier may be unable to continue an existing shift, while the database prevents opening another shift for the same terminal.

**Required changes:**
1. On startup, query SQLite for the open shift associated with the configured terminal.
2. Do not automatically authenticate the previous cashier.
3. Require an authenticated cashier and verify the persisted shift owner and terminal.
4. Provide a controlled resume workflow, with supervisor override where the business rules require it.
5. Record resume, reassignment and recovery actions in the audit log.
6. Handle the case where multiple open shifts exist as a data-integrity incident rather than silently selecting one.

**Acceptance criteria:**
- Restarting the application with an open shift does not orphan the shift.
- The correct cashier can resume it after authentication and ownership validation.
- An unauthorised cashier cannot take over another cashier's shift.
- Recovery and supervisor override are audited.
- Tests cover clean restart, crash restart, revoked cashier, mismatched terminal and inconsistent database state.

#### P0-03: Atomic receipt sequence and hash-chain allocation

**Affected files:** `apps/desktop/electron/ipc/pos-controller.ts`, `apps/desktop/local-db/sqlite-repository.ts`

**Observed behaviour:** Receipt coordinates are obtained before `saveSaleAtomically` begins its transaction. The database uniqueness constraint helps reject duplicate sequence numbers but does not make sequence allocation and sale persistence one atomic operation.

**Risk:** Concurrent checkout operations may calculate the same next receipt sequence and previous hash. One operation may fail, or chain consistency may be compromised if allocation logic changes.

**Required changes:**
1. Move receipt sequence allocation and previous-hash lookup into the same serialized SQLite transaction that writes the sale.
2. Use `BEGIN IMMEDIATE` or an equivalent transaction strategy.
3. Re-read the latest committed receipt sequence and hash inside that transaction.
4. Compute the new receipt number and hash from that locked state.
5. Persist sale, sale items, payment and outbox event in the same transaction.
6. Ensure rollback leaves no sequence gaps caused by partially committed local records, unless gaps are explicitly supported and audited.

**Acceptance criteria:**
- Concurrent checkout tests cannot produce duplicate receipt sequences.
- Every sale's `prev_hash` equals the preceding committed sale's `row_hash`.
- A failed transaction leaves no partial sale, payment, item or outbox records.
- Restarting during checkout does not corrupt the chain.
- A verification utility can independently validate the complete chain.

#### P0-04: GRA invoice and credit-note idempotency/reconciliation

**Affected files:** `apps/desktop/electron/sync/gra-evat.ts`, `apps/desktop/electron/sync/outbox-worker.ts`

**Observed behaviour:** Refund processing submits a credit note remotely and then records the refund as processed locally. If the remote service accepts the request but the POS crashes before the local record is committed, a retry may submit the same credit note again. Similar ambiguity must be addressed for invoice submission.

**Risk:** Duplicate fiscal documents, inconsistent local/remote fiscal status and difficult reconciliation.

**Required changes:**
1. Confirm the official GRA-supported idempotency or document-reference mechanism before implementation.
2. Generate a stable unique fiscal submission reference from the original sale/refund and persist it before the remote request.
3. Model submission states explicitly, for example `PENDING`, `SUBMITTING`, `UNKNOWN`, `SIGNED`, `FAILED` and `REQUIRES_RECONCILIATION`, as appropriate to the verified protocol.
4. On timeout or connection loss, query/reconcile by the stable reference before resubmitting.
5. Persist the remote response and local state transition transactionally where possible.
6. Expose unresolved fiscal submissions to an authorised operator.
7. Never manufacture SDC IDs, QR payloads or signed timestamps in production mode.

**Acceptance criteria:**
- A simulated crash after remote acceptance does not create a second fiscal document on retry.
- Timeout reconciliation distinguishes accepted, rejected and unknown outcomes.
- Every fiscal state transition is auditable.
- Production mode cannot use the stub GRA client.
- Integration tests use an approved GRA test environment and documented protocol.

#### P0-05: Production fiscalisation and receipt claims

**Affected files:** `apps/desktop/electron/runtime-config.ts`, `apps/desktop/electron/sync/gra-evat.ts`, receipt rendering code

**Observed behaviour:** A deterministic stub client creates sample SDC-like identifiers and verification URLs for simulation. Production configuration selects the HTTP adapter, but configuration alone does not prove compliance with the actual GRA protocol.

**Risk:** A test identifier or placeholder QR could be mistaken for a genuine fiscal receipt.

**Required changes:**
1. Clearly label all stub output as test/simulation data.
2. Prevent stub adapter construction in production with an explicit runtime guard.
3. Render a fiscal QR/SDC field only after receiving and validating a genuine response from the approved GRA integration.
4. Confirm required invoice fields, signing rules, sequence rules, offline allowance, QR format and credit-note rules against current GRA technical documentation and the applicable approval process.
5. Keep non-fiscal POS receipts clearly distinguishable from legally fiscalised receipts where required.

**Acceptance criteria:**
- Production startup fails if a stub adapter is selected.
- Test identifiers cannot appear on a production receipt.
- A production fiscal receipt includes only validated response data.
- The integration has been tested and approved through the applicable GRA process before live deployment.

---

### P1 — Required before wider rollout

#### P1-01: Use configured terminal identity consistently

**Affected files:** `apps/desktop/electron/runtime-config.ts`, `apps/desktop/electron/ui-server.ts`

**Observed behaviour:** Runtime configuration supports `WOOPOS_TERMINAL_ID`, but the reviewed UI server declares a hardcoded `till-1` terminal identifier.

**Required changes:**
- Inject the resolved terminal ID into the UI server.
- Use it consistently for shift ownership, sales, audit events, connector requests and diagnostics.
- Validate its format and prevent accidental duplicate terminal IDs within a store.

**Acceptance criteria:** Changing the configured terminal ID changes all relevant local and remote records; no operational path silently falls back to `till-1`.

#### P1-02: Safer duplicate-shift migration

**Affected file:** `apps/desktop/local-db/schema.ts` and migration code

**Observed behaviour:** The migration approach described in the remediation work closes duplicate open shifts by setting a closing timestamp. This may convert genuine open shifts into artificial zero-duration closed shifts.

**Required changes:**
- Detect and report duplicate open shifts before applying the unique constraint.
- Preserve the original records and write an explicit migration/reconciliation audit event.
- Require a deterministic reconciliation policy; do not silently close a shift.
- Provide a backup and rollback path for the migration.

**Acceptance criteria:** Migration tests prove that no shift is silently discarded or represented as a genuine cashier close without an audit trail.

#### P1-03: Catalogue pagination and variation lifecycle

**Affected files:** `apps/desktop/electron/sync/catalogue-sync.ts`, connector PHP endpoints and product mapping

**Required test cases:**
- Empty first page with subsequent pages.
- More than one page of products and variations.
- Product moved to draft, private, trashed and restored.
- Variation removed while parent remains published.
- Parent product removed while variations exist.
- Interrupted bootstrap and retry.
- Repeated page or stale cursor response.
- Cursor is advanced only after the complete sync batch has been safely applied.

**Acceptance criteria:** Local catalogue state converges to WooCommerce state without leaving stale sellable products or losing valid variations.

#### P1-04: Refund processing transaction boundaries

**Affected file:** `apps/desktop/electron/sync/outbox-worker.ts`

**Required changes:**
- Make local refund-result persistence and audit recording atomic.
- Preserve the stable remote reference and reconciliation state.
- Ensure cursor advancement cannot skip a failed refund.
- Add recovery for a process crash between remote acceptance and local commit.

**Acceptance criteria:** Replaying the same refund feed cannot create duplicate local records or silently skip unresolved refunds.

#### P1-05: Automated CI and release verification

**Affected files:** `.github/workflows/*`, workspace package scripts

**Required pipeline:**
1. Install dependencies using the committed lockfile.
2. Run formatting/lint checks.
3. Run TypeScript type checks.
4. Run unit and integration tests.
5. Build all distributable applications and plugins.
6. Run dependency and secret scanning.
7. Publish build artifacts only from an approved branch/tag.

**Acceptance criteria:**
- A clean GitHub Actions run is linked to the release candidate commit.
- Required checks are enforced before merge/release.
- Test and build results are retained as release evidence.

#### P1-06: Backup and restore operational drill

**Required changes:**
- Document backup frequency, retention and storage location.
- Protect backups and any encryption keys.
- Define recovery-point and recovery-time objectives.
- Test restoration to a clean machine.
- Verify sale counts, receipt sequences, hash chain, payments, outbox and fiscal audit records after restore.

**Acceptance criteria:** A recorded restore drill completes successfully and reconciliation reports no unexplained missing or duplicated financial records.

#### P1-07: Physical hardware acceptance

**Required test matrix:**
- Each supported printer model and driver.
- Paper-out, cover-open, offline and USB/network disconnect conditions.
- Receipt layout, tax breakdown, QR readability and reprint labelling.
- Cash drawer pulse only after a successfully committed cash sale.
- Printer failure must not reverse or duplicate a committed sale.
- Hardware test access restricted to authorised supervisor/admin roles.

**Acceptance criteria:** Signed test evidence exists for each supported hardware combination.

---

## 5. Additional engineering observations

### Outbox processing and concurrency
The worker selects pending events and processes them, but the reviewed excerpt does not establish a durable claim/lease mechanism for concurrent worker instances. Confirm that only one worker can process an event at a time, or implement atomic claiming with a lease and recovery policy.

### Fiscal audit immutability
Audit entries are append-oriented in the reviewed code, but database-level protections, access controls, backup retention and tamper detection should be reviewed. “Immutable” should not be claimed solely because the application normally inserts new rows.

### Error handling
The UI server's catch-all response returns the exception message. Return safe user-facing errors and log diagnostic details locally with sensitive data redacted.

### Offline cashier TTL
The offline authentication code includes a TTL and lockout policy. Verify the business-approved offline allowance and ensure an open shift does not unintentionally permit an expired cashier to continue indefinitely. The current `hasOpenShift` exception deserves explicit policy review and tests.

### Input validation
Validate numeric amounts, product IDs, quantities, PINs, names, TINs, printer settings and enum values at the API boundary. Do not rely on TypeScript casts such as `body.items as never` for runtime validation.

---

## 6. Stage 3 remediation sequence

Recommended implementation order:

| Order | Work package | Exit condition |
|---|---|---|
| 1 | Local API security and session isolation | Security tests pass; no cross-origin state-changing requests |
| 2 | Active shift recovery | Restart and resume tests pass |
| 3 | Atomic receipt/hash allocation | Concurrent checkout and chain-integrity tests pass |
| 4 | GRA invoice/refund idempotency | Crash/timeout reconciliation tests pass against approved test integration |
| 5 | Terminal identity and migration safety | Multi-terminal and migration tests pass |
| 6 | Catalogue/refund edge cases | Lifecycle and replay tests pass |
| 7 | CI, backup and hardware evidence | Release pipeline and acceptance evidence complete |

Do not begin the customer pilot merely because the code changes are merged. Require evidence for each exit condition.

---

## 7. Release gate checklist

### P0 — Mandatory
- [ ] Local API bound to loopback and protected against cross-origin/CSRF requests.
- [ ] Session isolation, expiry, logout and privilege handling tested.
- [ ] Active shift recovered safely after restart.
- [ ] Receipt sequence, previous hash, sale, items, payment and outbox committed atomically.
- [ ] Concurrent checkout tests pass.
- [ ] GRA invoice and credit-note submissions have stable idempotency/reconciliation.
- [ ] Production cannot use stub fiscalisation.
- [ ] Production receipt QR/SDC values are genuine and validated.
- [ ] GRA integration has completed the applicable approval/testing process.

### P1 — Required for rollout
- [ ] Configured terminal ID used consistently.
- [ ] Duplicate-shift migration preserves auditability.
- [ ] Catalogue and variation lifecycle tests pass.
- [ ] Refund retry and cursor recovery tests pass.
- [ ] CI pipeline passes on the release candidate.
- [ ] Backup/restore drill completed.
- [ ] Supported printers and cash drawers physically tested.
- [ ] Operator runbook includes recovery, reconciliation and escalation procedures.

### Pilot readiness sign-off
- [ ] Engineering owner sign-off
- [ ] QA sign-off with test evidence
- [ ] Operations sign-off
- [ ] Fiscal integration/compliance sign-off
- [ ] Pilot store and terminal configuration verified
- [ ] Rollback and support plan approved

---

## 8. Final recommendation

The remediation work has improved the quality and operational maturity of the POS. The next cycle should concentrate on making checkout, authentication, recovery and fiscalisation safe under failure conditions.

**Recommendation: Continue development and controlled internal testing. Do not deploy to a customer pilot or process live transactions until all P0 items are implemented, independently tested and signed off.**

The most important principle for this product is that a sale must never be lost, duplicated, silently altered or represented as fiscally approved when it has not been approved.


---

## 9. Comparative review: earlier `shopfloor-checkout` implementation

**Repository:** https://github.com/phad92/shopfloor-checkout  
**Branch / reviewed head:** `main` / `67a32db602b10216de0dfd885598311441ff3a22`  
**Review date:** 9 December 2026  
**Project scope stated by its README:** one shop, one till, Windows desktop, WooCommerce product lookup and cash-order reconciliation.

### 9.1 What was inspected

The review inspected the repository tree and project documentation, plus the main implementation paths:

- `src/routes/index.tsx`
- `src/lib/pos-data.ts`, `pos-auth.ts`, `pos-sync.ts`, `pos-types.ts`, `pos-utils.ts`
- `src/routes/api/public/pos.ts`
- `src/components/pos/SellScreen.tsx`, `CashCheckout.tsx`, `PinScreen.tsx`, `ProductsScreen.tsx`, `SalesScreen.tsx`, `SettingsScreen.tsx`, `ReceiptModal.tsx`
- `electron/main.cjs`, `electron/preload.cjs`, `electron/raw-print.ps1`
- `src/test/pos-rules.test.ts`, `src/test/app-routing.test.tsx`
- `README.md`, `POS-SETUP.md`, `roadmap.md`, `AGENTS.md`, `package.json`

The latest commit on the branch only updates the README. The functional implementation is represented by earlier commits including `9689e58d1aa7083040aeebac7b94a709938df27f` (“Implemented offline POS flow”). The review is source-level: no build, test suite, Windows installation, live WooCommerce connection, or physical printer/drawer test was run.

### 9.2 Feature comparison and transfer decisions

| Capability in `shopfloor-checkout` | Value to the current WooPOS | Current-project status / recommendation |
|---|---|---|
| Touch-first product grid with search and category filters | High usability value for busy retail counters | The current app already has product tiles, search and barcode lookup. Consider adding category chips and testing the workflow with real cashiers; do not copy the React screen wholesale. |
| Product image thumbnails and stock labels | Useful for visually identifying similar products | The current UI already supports product images and stock display. Retain the idea; verify image fallback, loading and stale-stock behaviour. |
| Keyboard-wedge barcode input | Essential retail workflow | Already implemented in the current app with a dedicated scanner interceptor. Keep the current scanner abstraction; it is more deliberate than the older renderer-level global key listener. |
| Cash checkout keypad, quick tender amounts and live change calculation | High; reduces cashier keystrokes and mistakes | Review the current tender screen against this interaction. Port the preset-denomination and keypad UX only if the current checkout lacks it. All totals must still be calculated and validated in the trusted main process/database layer. |
| Sales history with pending/synced filters, search, expandable line details and reprint | High operational value | Current app already has sales/outbox diagnostics and reprint capability. Consider adopting the older screen's simpler filters and summary-card layout if the current UI makes pending reconciliation hard to see. |
| Product dashboard with low-stock count | Useful if stock is kept current | Current catalogue sync and stock data exist. A low-stock view is worth adding with configurable thresholds and a clear “last synced” timestamp. Do not reuse the older “stock value” metric: it multiplies quantity by retail price, not cost, and can mislead operators about inventory valuation. |
| First-run shop setup and administrator-created cashier accounts | Good onboarding pattern | Current app already has offline cashier authentication and roles. Preserve the newer security model and consider the older guided onboarding sequence only as a UX reference. |
| Printer selection, test drawer control and clear hardware setup guide | High for installation and support | Current app already has Windows printer integration and hardware verification scripts. Reuse the documentation structure and operator-facing test workflow, not the older raw-print implementation. |
| Per-till sync key with WooCommerce credentials held server-side | Sound security boundary in principle | Current app has a dedicated connector/plugin architecture. Retain server-side store credentials and per-terminal authorization, but do not copy the older Lovable connector route or its permissive CORS policy. |
| Stable sale UUID stored as `_pos_sale_id` in WooCommerce order metadata | Useful as a reconciliation lookup key | Current outbox already uses stable event/sale identity. Retain a remote correlation marker as a secondary reconciliation aid, but make remote create/retry idempotency atomic or explicitly reconcilable; a lookup-then-create sequence alone is not enough. |
| One shop / one till assumptions | Not suitable as a long-term product constraint | Do not transfer. The newer architecture's terminal identity, shift and multi-terminal controls are the better foundation. |
| Cash-only MVP | Useful as an initial controlled scope | Keep the initial pilot narrow if desired, but design payment-method modelling so card, mobile money and split tender can be added without corrupting sale accounting. |
| Simple products only | Too restrictive for many WooCommerce stores | Do not transfer as a permanent constraint. The current catalogue's variable-product/variation handling is more appropriate; test it thoroughly. |
| GHS cash register and Ghana-specific fiscal/tax workflow | The older code is not a suitable source | The older project defaults to USD and its `Currency` union is USD/GBP/EUR/CAD. Its setup and sync flow does not implement the current GRA E-VAT integration. Keep the newer GHS/tax/fiscal design; do not treat the older app as evidence of Ghana tax compliance. |

**Overall transfer decision:** use `shopfloor-checkout` as a reference for cashier UX, onboarding and operator documentation. Do not merge its application or persistence layer into the newer product.

### 9.3 Additional defects and risks found in `shopfloor-checkout`

These findings are relevant if any code or patterns from the older repository are considered for reuse. They are not automatically defects in the current WooPOS.

#### SC-P0-01 — Sale durability is not guaranteed before network reconciliation

**Files:** `src/lib/pos-data.ts`, `src/routes/index.tsx`  

The entire POS database is serialized into browser `localStorage` from a React `useEffect`. `completeSale()` updates React state and immediately starts `reconcileSale()` when online. The code does not await a durable local commit before attempting the network request. A crash, forced close, storage quota error or browser-profile failure in that window can leave a remote WooCommerce order without a durable local sale record. The whole-database write is also not a transactional commit.

**Required design:** commit sale, sale lines, receipt sequence, stock movement and outbox record in one durable local database transaction (SQLite in the current architecture), then start remote reconciliation only after commit success. Add crash-injection tests around each boundary.

#### SC-P0-02 — Till key and cashier verifiers are stored in unencrypted renderer storage

**Files:** `src/lib/pos-data.ts`, `src/lib/pos-types.ts`, `src/components/pos/SettingsScreen.tsx`  

The localStorage JSON contains `settings.tillKey`, cashier PIN hashes and salts, products and sales. Anyone with access to the Windows user profile/browser storage can read or alter this data; localStorage is not a secure secret store or a tamper-evident transaction database.

**Required design:** keep secrets in OS-protected storage (DPAPI/credential vault) and transaction data in the current SQLite repository with appropriate integrity controls and backup/recovery. Never migrate the old storage model into the current app.

#### SC-P0-03 — Sync endpoint trusts client-supplied sale amounts without reconciling arithmetic

**File:** `src/routes/api/public/pos.ts`  

The Zod schema validates basic types and bounds, but it does not prove that each line total equals quantity × unit price, that the sale total equals the sum of line totals, or that tendered minus change equals the total. The order endpoint then uses the supplied line totals when creating the WooCommerce order. A modified or compromised till can therefore submit internally inconsistent or manipulated sale amounts using the till key.

**Required design:** validate all monetary invariants server-side; validate products and allowed price/discount changes against store policy; include the correct tax treatment; persist a canonical sale payload and audit trail. The client is not an accounting authority.

#### SC-P1-01 — Reprinting a receipt can open the cash drawer

**Files:** `src/components/pos/ReceiptModal.tsx`, `src/components/pos/SalesScreen.tsx`, `electron/main.cjs`  

The same receipt modal is used for a new sale and for a historical reprint. Its print call always passes `openDrawer: settings.drawerEnabled`. There is no reprint flag to suppress the drawer pulse. Reprinting an old receipt can therefore trigger the cash drawer unexpectedly.

**Required design:** distinguish first print from reprint in the print contract and enforce `kickDrawer = false` in the trusted Electron/main-process layer for all reprints. The current WooPOS receipt implementation already explicitly prevents drawer kicks on reprints; preserve that invariant and add a regression test.

#### SC-P1-02 — Offline PIN login has no lockout or attempt throttling

**Files:** `src/lib/pos-auth.ts`, `src/components/pos/PinScreen.tsx`, `src/routes/index.tsx`  

PINs are six digits and derived with PBKDF2-SHA256 at 120,000 iterations, but the login path has no failed-attempt counter, lockout, or throttling. The cashier session is held in React memory and there is no idle timeout in the older implementation. A manual lock control exists, but it does not replace automatic idle locking or brute-force controls.

**Required design:** keep the current app's stronger scrypt-based verifier, per-cashier failure tracking, lockout and offline TTL policy. Add tests for idle lock and privilege transitions; do not port the older auth implementation.

#### SC-P1-03 — Product sync silently stops after 2,000 products and excludes variations

**File:** `src/routes/api/public/pos.ts`  

The products endpoint requests at most 20 pages of 100 products and maps only simple products. If a store has more than 2,000 products, the endpoint can return a partial catalogue without reporting truncation. Variable products and their variations are excluded by design.

**Required design:** use complete pagination/cursors with an explicit continuation or failure state, support variable-product/variation lifecycle, and never report a partial result as a successful full sync.

#### SC-P1-04 — Remote idempotency uses a check-then-create sequence

**File:** `src/routes/api/public/pos.ts`  

The endpoint queries WooCommerce for `_pos_sale_id` and creates an order if no match is found. Two concurrent requests for the same sale can both observe no order and both create one. A timeout after remote creation but before the till receives the response also requires reliable reconciliation.

**Required design:** use a remote idempotency mechanism with an atomic uniqueness guarantee where available; otherwise introduce a server-side durable idempotency ledger and reconciliation state machine, with explicit duplicate detection and recovery tests.

#### SC-P1-05 — Wildcard CORS and till-key exposure need tightening

**Files:** `src/routes/api/public/pos.ts`, `src/lib/pos-data.ts`  

The endpoint returns `access-control-allow-origin: *` and permits the custom `x-pos-key` header. Combined with a till key stored in localStorage, this is an unnecessarily broad browser-facing trust boundary. A custom header alone is not an origin policy.

**Required design:** use an explicit origin allow-list where browser access is needed, rate-limit and monitor failed authentication, support per-terminal key revocation/rotation, and keep the secret out of renderer-readable storage.

#### SC-P1-06 — Ghana currency and fiscal requirements are absent

**Files:** `src/lib/pos-types.ts`, `src/lib/pos-data.ts`, `src/routes/api/public/pos.ts`, `POS-SETUP.md`  

The app defaults to USD and permits only USD, GBP, EUR and CAD. The order payload does not implement the newer product's GRA E-VAT/fiscal workflow or the required Ghana tax breakdown. It should not be treated as a Ghana-ready POS merely because it is branded FadronPOS.

**Required design:** keep currency and tax rules centralised in the current product's domain/tax engine and fiscal adapter. Test GHS end-to-end and validate fiscal responses before printing fiscal identifiers or QR payloads.

#### SC-P1-07 — Local data parsing and schema evolution are fragile

**File:** `src/lib/pos-data.ts`  

The local JSON parser performs shallow checks (version, cashier array and sales array) and otherwise falls back to an empty database. It does not validate the complete data model or provide a migration/recovery path. A malformed or future-version record can be replaced by an empty database view.

**Required design:** keep versioned database migrations, integrity checks, backup and restore procedures in the current SQLite layer. Never silently replace unrecoverable transaction data with an empty database.

#### SC-P1-08 — Automated verification is narrow

**Files:** `src/test/pos-rules.test.ts`, `src/test/app-routing.test.tsx`, `package.json`  

The repository contains a small set of unit tests for arithmetic helpers, barcode lookup, local stock checks, pending sales and PIN format, plus a route matching test. There are no visible tests for the API endpoint, durable storage, network retry races, WooCommerce idempotency, Electron IPC validation, or actual receipt/drawer behaviour. No CI workflow was present in the inspected repository tree. Tests were not run as part of this source review.

**Required design:** treat the older tests as examples of business-rule test intent, not as evidence of production readiness. Add integration and failure-injection coverage to the current project and require a passing CI run for the release candidate.

### 9.4 Additional UX and product requirements to consider in the current POS

Prioritise these only after the existing P0 data-integrity and security blockers are resolved:

1. **Cashier checkout ergonomics:** test a large-touch-target keypad, common cash denominations, exact-cash shortcut and continuously visible change due. Keep all calculations in trusted domain code.
2. **Fast catalogue navigation:** category filters, prominent barcode/search input, product thumbnails, stock warnings and a visible catalogue last-sync timestamp.
3. **Sales reconciliation workspace:** filters for pending, synced, failed/quarantined; receipt/cashier/order search; expandable line and payment detail; clear retry/reconciliation actions; safe receipt reprint.
4. **Low-stock monitoring:** configurable thresholds and clear stale/offline stock warnings. Avoid calling retail-price stock value “inventory valuation”.
5. **Guided terminal setup:** a first-run checklist for store connection, terminal identity, printer selection, drawer test, opening float and first backup. The older `POS-SETUP.md` is a useful documentation pattern, but rewrite it for the current SQLite, connector, GRA and multi-terminal architecture.

### 9.5 Consolidated recommendation after reviewing both repositories

`shopfloor-checkout` is a useful earlier product prototype. It demonstrates the intended till workflow and surfaces several practical cashier UX ideas. However, its localStorage persistence, renderer-held credentials, lack of PIN lockout, permissive sync endpoint, simple-product limit and receipt reprint drawer behaviour make it an unsafe source for direct code migration.

The current `fadron-woo-pos` should remain the source of truth. Selectively borrow or redesign the older project's UX patterns and operator documentation. Do not transplant its local database, authentication, WooCommerce route, idempotency implementation, or raw printer code.

**The release verdict does not change: continue development and controlled internal testing only. Customer pilot and live transactions remain on hold until the current project's P0 findings are closed and independently evidenced.**

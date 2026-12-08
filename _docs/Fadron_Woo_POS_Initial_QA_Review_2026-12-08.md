# Fadron Woo POS --- Initial QA Review

**Review date:** 8 December 2026\
**Repository:** https://github.com/phad92/fadron-woo-pos\
**Review type:** Static code inspection\
**Status:** Baseline review --- remediation required before production
use

------------------------------------------------------------------------

## 1. Executive summary

Fadron Woo POS has a promising architectural foundation. The monorepo
separates the desktop application, WordPress/WooCommerce connector,
shared contracts and types, and tax engine. The local-first approach,
SQLite persistence, outbox pattern, and separation of the WooCommerce
connector from the desktop application are sensible choices for a POS
product.

However, the inspected implementation is **not production-ready**. The
most important concerns are inconsistent authorization in the local API,
development substitutes being wired into application startup, checkout
trusting basket data supplied by the UI, and gaps in fiscalisation and
audit integrity. There are also material risks around shift lifecycle
enforcement, outbox retries, printer recovery, catalogue
synchronization, and hardware readiness.

### Overall recommendation

> **Do not deploy this build for live commercial use or process real
> customer transactions yet.**
>
> Treat the current codebase as a promising development/pilot
> foundation. First close all P0 security and transaction-integrity
> findings, then address the P1 reliability and synchronization
> findings. After that, validate GRA fiscalisation requirements and
> complete end-to-end testing against a real WooCommerce staging site
> and the actual target hardware. Only proceed to a controlled pilot
> after those gates pass.

This is a readiness recommendation, not a rejection of the architecture.
The design direction is good; the implementation needs stronger
production controls and operational proof.

------------------------------------------------------------------------

## 2. Scope and review method

The review examined the repository structure and selected implementation
files, including the Electron desktop application, local UI server, POS
controller, database and outbox logic, printer handling, GRA E-VAT
integration, and WordPress connector.

**Important limitation:** this was a static code review. The repository
was not installed, built, or executed as part of this review. No live
WooCommerce staging site, GRA endpoint, physical receipt printer, cash
drawer, or barcode scanner was exercised. Findings should therefore be
confirmed with automated tests and runtime validation during
remediation.

------------------------------------------------------------------------

## 3. Existing strengths

The following are good foundations worth preserving:

-   **Clear monorepo boundaries:** desktop app, WordPress connector,
    shared contracts/types, and tax engine are separated.
-   **Connector boundary:** the desktop application can communicate
    through a WooCommerce connector instead of holding broad WordPress
    administrator credentials.
-   **Local-first persistence:** SQLite and WAL support local operation
    and durable transaction storage.
-   **Outbox pattern:** sales can be committed locally before remote
    synchronization, which is appropriate for unreliable connectivity.
-   **Money representation:** integer minor-unit currency handling
    reduces floating-point monetary errors.
-   **Checkout sequencing:** saving a sale before attempting to print is
    the right general approach.
-   **Cashier controls:** offline PIN controls, lockout, TTL, and
    monotonic-clock protection are useful foundations.
-   **Operational features:** shift management, cash paid-outs,
    Z-reports, receipt reprints, and hardware test actions are
    considered.
-   **Backup support:** a SQLite backup helper exists.
-   **Test foundation:** tests cover areas such as security, database
    behavior, tax, checkout, printing, connector synchronization, and
    the UI server.
-   **Connector authentication:** the inspected WordPress connector uses
    HMAC-SHA256, timestamp freshness checks, and constant-time signature
    comparison. Inspected order routes also include permission checks.

These strengths should be retained while the findings below are
addressed.

------------------------------------------------------------------------

## 4. Findings and required remediation

Severity definitions:

-   **P0 --- Critical:** must be fixed before any production deployment
    or live transaction pilot.
-   **P1 --- High:** must be fixed before a controlled pilot, or
    explicitly mitigated and documented.
-   **P2 --- Medium:** required for dependable production operation and
    supportability.

### P0 --- Critical

#### P0.1 Local API authorization is inconsistent

**Area:** `apps/desktop/electron/ui-server.ts`

The inspected route handlers do not apply a consistent
authenticated-cashier or role-based authorization policy. Examples
include:

-   `GET /api/users`
-   `GET /api/sales`
-   Sale detail access
-   `POST /api/sales/:id/reprint`
-   `POST /api/shifts/close`
-   `POST /api/hardware/settings`
-   `POST /api/hardware/test`

Some other routes do check for an active cashier, so the concern is
inconsistency rather than a complete absence of authentication.

Binding the service to `127.0.0.1` reduces network exposure, but it is
not a complete security boundary. Other local processes, browser
contexts, or malicious pages may still create risk depending on how
requests and sessions are handled.

**Recommendation:**

1.  Create centralized route guards for unauthenticated,
    authenticated-cashier, supervisor, and administrator access.
2.  Require an authenticated cashier for sales, sale details, reprints,
    and shift operations.
3.  Require an appropriately privileged role for hardware configuration
    and sensitive user-management operations.
4.  Remove fallback actor identities from privileged actions. An action
    without a valid actor should fail.
5.  Review Origin/Host validation, session-token handling, browser
    request exposure, and CSRF-style risks.
6.  Add request-size limits and strict request schemas.
7.  Add tests for every protected endpoint, including both unauthorized
    and insufficient-role cases.

**Acceptance criteria:** every protected route rejects unauthenticated
or underprivileged requests with 401/403, leaks no protected data, and
performs no side effect.

#### P0.2 Development substitutes are wired into application startup

**Area:** `apps/desktop/electron/start-ui.ts`

The inspected startup composition includes development or test
implementations such as:

-   `StubGraEvatClient(false)`, which can produce synthetic SDC/QR
    success.
-   `MemoryPrinterTransport`, rather than a physical Windows printer
    transport.
-   `InMemoryTestProtector` for monotonic-clock protection.
-   Demo product and cashier seeding, including predictable PINs such as
    `1234` and `9999`.
-   A fallback terminal secret of `local-dev-terminal-secret` when the
    HMAC environment secret is missing.

These are useful for development and automated tests, but they must not
silently become the production configuration.

**Recommendation:**

1.  Separate development/demo and production composition roots.
2.  Make production startup fail closed when required secrets,
    fiscalisation configuration, secure storage, or hardware adapters
    are unavailable.
3.  Remove predictable demo credentials from production builds and
    production database initialization.
4.  Use Windows DPAPI or Windows Credential Manager for sensitive local
    secrets.
5.  Require controlled first-supervisor provisioning.
6.  Ensure the production GRA client cannot return synthetic approval or
    synthetic SDC/QR data.
7.  Add a startup diagnostic that clearly identifies the active
    environment and refuses unsafe production configuration.

**Acceptance criteria:** a production build cannot start with demo PINs,
fallback secrets, in-memory security protection, stub fiscalisation, or
fake printer transport.

#### P0.3 Checkout trusts caller-supplied basket data

**Area:** `apps/desktop/electron/ipc/pos-controller.ts`

The inspected `completeCashSale` flow uses basket properties supplied by
the caller, including item name, product/variation identifiers, SKU,
quantity, unit price, and tax class, for calculation and persistence.
The inspected method does not itself establish that all these values are
resolved from a trusted local catalogue.

A modified renderer request could therefore attempt to alter the price,
tax class, SKU, or item identity.

**Recommendation:**

1.  The renderer should submit only the product/variation identifier and
    requested quantity, plus explicitly supported user inputs such as an
    authorized discount.
2.  Resolve product name, SKU, price, tax class, status, and other
    authoritative attributes inside the trusted main-process/controller
    or repository layer.
3.  Reject inactive, deleted, unpublished, or otherwise unsellable
    products.
4.  Validate quantity bounds, integer minor-unit values, discounts, and
    tax calculations server-side.
5.  Verify the active shift and cashier ownership before committing the
    sale.
6.  Add tampering tests that modify price, tax class, SKU, and product
    identity in the renderer request.

**Acceptance criteria:** altering client-submitted price or tax data
cannot change the persisted sale; trusted catalogue values are used or
the request is rejected.

#### P0.4 Fiscalisation state and audit integrity are incomplete

**Areas:** `gra-evat.ts`, `outbox-worker.ts`, sale hashing and fiscal
event handling.

The inspected GRA client queues a sale for later processing when an
error occurs and returns a pending state. That behavior alone does not
establish that the application follows an officially approved offline
fiscalisation process.

The inspected flow also has these concerns:

-   The stub implementation can generate synthetic SDC/QR data.
-   The sale hash is calculated before fiscalisation and does not
    include later fiscal fields such as fiscal status, SDC ID, QR
    payload, or signing timestamp.
-   The outbox worker updates fiscal fields without a separate, durable
    fiscalisation audit event or integrity record.
-   If the local sale is missing, the worker can mark the GRA event as
    synced rather than treating it as an orphan or integrity error.

**Recommendation:**

1.  Separate the commercial sale lifecycle from the fiscal document
    lifecycle.
2.  Record fiscal submission attempts, responses, identifiers,
    timestamps, errors, and state transitions in an immutable audit
    trail.
3.  Do not treat a queued or pending sale as fiscally approved.
4.  Treat a missing local sale as an integrity exception; quarantine it
    for investigation instead of marking it synced.
5.  Prevent synthetic SDC/QR values from entering production data.
6.  Confirm the permitted offline process, submission deadlines, receipt
    wording, and recovery requirements directly with the Ghana Revenue
    Authority (GRA) or the authorized fiscalisation provider.
7.  Make receipt wording reflect the actual fiscal state.

**Acceptance criteria:** the application can prove the fiscal state of
every sale, distinguish pending from approved, and preserve an auditable
history of every fiscalisation transition. The offline workflow must be
validated against the applicable GRA requirements before live use.

### P1 --- High

#### P1.1 Shift lifecycle invariants need stronger enforcement

**Areas:** shift repository/controller and Z-report calculations.

The inspected implementation does not visibly enforce all important
shift invariants:

-   `openShift` inserts a shift without a clearly enforced
    one-open-shift-per-terminal rule.
-   `closeShift` does not visibly reject an already-closed shift.
-   `recordCashPaidOut` does not check the affected-row count before
    writing the audit event.
-   Z-report cash totals use completed sale totals. This is only valid
    while all sales are cash-only.

**Recommendation:**

1.  Enforce one active shift per terminal at the database level where
    practical, not only in UI logic.
2.  Reject sales unless the cashier has a valid active shift.
3.  Make shift closing idempotent or explicitly reject duplicate close
    attempts.
4.  Check affected-row counts before recording related audit events.
5.  Calculate drawer cash from cash tender amounts, not total sale
    value, once non-cash payment methods are supported.
6.  Add concurrent-open and duplicate-close tests.

#### P1.2 Outbox handling and refund retries need hardening

**Area:** `outbox-worker.ts`

Concerns include:

-   Unknown event types can be marked as synced instead of being
    quarantined.
-   Refund polling submits credit notes and advances a cursor after a
    batch. If a later refund fails after an earlier one succeeds, the
    earlier credit note may be submitted again on the next run unless
    the remote operation is idempotent.
-   Broad error handling can make transient and permanent failures
    difficult to distinguish.

**Recommendation:**

1.  Quarantine unknown event types and surface them to an operator.
2.  Persist per-refund processing state and use durable idempotency
    keys.
3.  Categorize transient, permanent, authentication, validation, and
    conflict errors.
4.  Add bounded retries and a dead-letter/quarantine state.
5.  Expose queue depth, oldest pending event, last successful sync, and
    last error.
6.  Test partial batch failure and repeated worker execution.

#### P1.3 Catalogue synchronization needs complete lifecycle handling

**Area:** WooCommerce catalogue import/synchronization.

The Phase 1 checklist identifies a 200-product limit. The implementation
needs to support complete pagination and product lifecycle changes, not
just an initial bounded import.

**Recommendation:**

1.  Implement complete pagination.
2.  Support product variations and their own sellable attributes.
3.  Track deleted, draft, unpublished, and otherwise unavailable
    products.
4.  Use tombstones or equivalent state so removed products cannot remain
    silently sellable.
5.  Use stable synchronization cursors and handle concurrent catalogue
    changes.
6.  Display a stale-catalogue warning and define how long offline
    selling is permitted.
7.  Test imports with more than 200 products and with products changing
    during synchronization.

#### P1.4 QR raster fallback is a placeholder, not a scannable QR

**Area:** `escpos-receipt.ts`

The inspected `buildRasterQrFallback` path prints a placeholder such as
`[GRA E-VAT QR]` with a truncated URL. That is not a raster QR code that
a customer or auditor can scan.

**Recommendation:**

-   Implement a real QR-to-bitmap/raster path supported by the target
    ESC/POS printers, or remove/disable this fallback until it is
    implemented.
-   Verify QR size, error correction, alignment, and scanning on the
    actual 58mm and 80mm printer models.

#### P1.5 Printer failure recovery can cause duplicate sales

**Area:** checkout and receipt printing flow.

Persisting a sale before printing is correct. However, if printing fails
after the sale has been committed, the UI may report checkout failure. A
cashier may retry and accidentally create a second sale.

**Recommendation:**

1.  Treat sale completion and receipt printing as separate outcomes.
2.  Return the committed sale identifier even if printing fails.
3.  Persist print-job state and error details.
4.  Provide a clear reprint workflow.
5.  Ensure retrying a failed print cannot create another sale.
6.  Test printer disconnection immediately after sale commit.

#### P1.6 Request validation, logging, and diagnostics need consistency

**Recommendation:**

1.  Validate all HTTP and IPC inputs at their boundaries using strict
    schemas.
2.  Set request-size and timeout limits where appropriate.
3.  Use structured error codes and correlation IDs.
4.  Avoid logging secrets, PINs, full payment details, or unnecessary
    customer information.
5.  Add operator-visible diagnostics for sync health, pending queues,
    printer state, and last successful fiscalisation.
6.  Test backup restoration, not only backup creation.

### P2 --- Medium / production hardening

#### P2.1 WooCommerce connector needs broader compatibility and reconciliation tests

The HMAC timestamp approach is a reasonable foundation. Further controls
and tests are recommended:

-   Add durable idempotency for sale creation and bind requests to a
    terminal identity.
-   Validate the complete order payload server-side, including item
    ownership, quantities, amounts, currency, tax breakdown, and
    receipt/sale identifiers.
-   Use a durable unique local sale identifier to reconcile uncertain
    network outcomes.
-   Verify compatibility with WooCommerce versions and High-Performance
    Order Storage (HPOS).
-   Test stock conflicts and overselling, order attribution, email
    suppression, marketing exclusion, total parity, and duplicate
    request handling on a real staging site.

#### P2.2 Operational readiness and recovery

Before a production rollout, document and test:

-   Backup frequency, retention, and restore procedure.
-   Recovery after power loss or forced application termination.
-   Recovery after network outage and prolonged offline operation.
-   Device replacement and terminal re-provisioning.
-   Operator procedures for fiscalisation exceptions and failed prints.
-   Upgrade and rollback procedures.
-   Support diagnostics that do not expose sensitive data.

------------------------------------------------------------------------

## 5. Required test plan

The following tests should be part of the remediation evidence.

  -----------------------------------------------------------------------
  ID                      Scenario                Expected result
  ----------------------- ----------------------- -----------------------
  T01                     Unauthenticated access  401/403; no data leak
                          to every protected      or side effect
                          GET/POST route          

  T02                     Cashier attempts        403 and auditable
                          supervisor-only action  denial

  T03                     Renderer modifies price Trusted catalogue
                          or tax class            values used or request
                                                  rejected

  T04                     Concurrent sales        No duplicate receipt
                          allocate receipt        identifiers
                          numbers                 

  T05                     Two shifts opened on    Second open rejected
                          one terminal            

  T06                     Shift closed twice      Duplicate close
                                                  rejected or safely
                                                  idempotent

  T07                     Printer disconnects     Sale remains committed;
                          after sale commit       reprint available; no
                                                  duplicate sale

  T08                     WooCommerce request     Retry/reconciliation
                          times out after remote  produces exactly one
                          order creation          WooCommerce order

  T09                     Catalogue contains more All pages imported
                          than 200 products       without duplication or
                                                  omission

  T10                     Product is deleted or   Local item becomes
                          unpublished remotely    unsellable after
                                                  synchronization

  T11                     GRA endpoint fails      Approved offline policy
                                                  is followed; no false
                                                  fiscal approval

  T12                     Refund batch fails      Previously successful
                          part-way through        credit notes are not
                                                  duplicated

  T13                     Unknown outbox event    Event is quarantined,
                          appears                 not marked synced

  T14                     Backup is restored      Database integrity
                                                  passes and pending
                                                  sales remain
                                                  recoverable

  T15                     Actual printer and      Receipt layout, QR,
                          scanner are used        barcode input, and
                                                  recovery work on target
                                                  hardware
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 6. Recommended remediation sequence

Do not attempt to solve every concern at once. Work in controlled stages
and attach test evidence to each stage.

### Stage 1 --- P0 security and transaction integrity

1.  Centralize local API authorization and role checks.
2.  Separate production startup from demo/test implementations.
3.  Resolve checkout product and pricing data from trusted local
    records.
4.  Enforce shift and cashier validation at transaction boundaries.
5.  Correct fiscalisation state handling and create an immutable fiscal
    audit trail.

**Gate:** all P0 findings closed, with automated tests proving the
acceptance criteria.

### Stage 2 --- P1 reliability and synchronization

1.  Enforce shift lifecycle invariants.
2.  Make outbox and refund processing idempotent and observable.
3.  Complete catalogue pagination and product lifecycle synchronization.
4.  Implement a genuine scannable QR raster fallback.
5.  Separate sale success from print success and prevent duplicate
    checkout retries.
6.  Add strict request validation and useful diagnostics.

**Gate:** required P1 tests pass, including retry, partial failure, and
recovery scenarios.

### Stage 3 --- External integration and hardware validation

1.  Validate fiscalisation behavior and offline requirements with GRA or
    the authorized provider.
2.  Test WooCommerce order creation, reconciliation, stock behavior, and
    HPOS on a staging site.
3.  Test the actual Windows hardware, printers, cash drawer, and barcode
    scanner.
4.  Test backup restoration and power/network interruption recovery.

**Gate:** successful end-to-end evidence from the real integration and
target hardware.

### Stage 4 --- Controlled pilot

1.  Prepare an operator runbook and support procedure.
2.  Define monitoring and escalation for fiscalisation and sync
    failures.
3.  Train pilot users.
4.  Define rollback and data-reconciliation procedures.
5.  Run a limited pilot with explicit acceptance criteria before wider
    rollout.

**Gate:** pilot results demonstrate stable operations, accurate
reconciliation, and compliant fiscalisation.

------------------------------------------------------------------------

## 7. Initial scorecard

These are qualitative engineering judgments from the static review, not
measured test results.

  Area                                               Initial assessment
  ---------------------------------------------- ----------------------
  Architecture                                                   8.5/10
  Database design                                                8.0/10
  Offline-first design                                           8.0/10
  Security                                                       5.5/10
  WooCommerce integration                                        7.0/10
  Hardware readiness                                             5.5/10
  Testing approach                                               7.5/10
  Production readiness                                           3.0/10
  Overall architecture / engineering direction     Approximately 7.5/10

The overall architecture score should not be confused with production
readiness. A sound architecture can still contain critical
implementation and operational gaps.

------------------------------------------------------------------------

## 8. Re-review checklist

When a revised version is ready, the next QA review should:

-   Compare the new commit against this baseline.
-   Verify each P0 and P1 finding against the actual changed code.
-   Run or inspect the relevant automated tests and their results.
-   Confirm that fixes are enforced at trusted boundaries, not only in
    the UI.
-   Look for regressions introduced by remediation.
-   Review production configuration separately from development
    configuration.
-   Verify integration and hardware evidence where static inspection is
    insufficient.
-   Update the scorecard based on evidence rather than intended changes.

For each finding, record one of these statuses:

-   **Resolved:** code and test evidence demonstrate the acceptance
    criteria.
-   **Partially resolved:** some risk is reduced, but acceptance
    criteria remain unmet.
-   **Open:** issue remains.
-   **Not verifiable:** requires runtime, external integration, or
    hardware evidence not supplied.
-   **Regressed:** a previously working behavior has been broken.

------------------------------------------------------------------------

## 9. Conclusion

Fadron Woo POS demonstrates good architectural thinking, particularly
around modularity, local-first operation, and the WooCommerce connector
boundary. Those foundations are worth continuing with.

The immediate priority is not adding more features. It is making the
transaction path trustworthy: secure authorization, trusted pricing,
safe production configuration, enforceable shift rules, and truthful
fiscalisation state. Reliability work around synchronization, refunds,
catalogue changes, and printing follows closely.

**Final recommendation: keep the project in active development; do not
use the reviewed build for live production transactions.** Close the P0
findings first, prove the P1 recovery and synchronization behavior, and
then complete GRA, WooCommerce staging, and physical-hardware validation
before a controlled pilot.

------------------------------------------------------------------------

## Appendix A --- Key areas inspected

The review included selected files and areas such as:

-   `apps/desktop/electron/ui-server.ts`
-   `apps/desktop/electron/start-ui.ts`
-   `apps/desktop/electron/ipc/pos-controller.ts`
-   `outbox-worker.ts`
-   `gra-evat.ts`
-   `escpos-receipt.ts`
-   WordPress/WooCommerce connector authentication and order routes
-   Shared contracts, types, tax logic, database code, tests, and
    project documentation

This list is representative of the inspected areas, not a claim that
every line of the repository was exhaustively reviewed.

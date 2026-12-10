# WooPOS --- Production Readiness & QA Checklist

**Product:** WooPOS\
**Integration:** WooCommerce\
**Operating model:** Offline-first desktop POS\
**Purpose:** Track readiness for controlled pilot and production
deployment.

## How to use this checklist

-   [x] Demonstrated in current testing
-   [ ] Not yet verified or outstanding
-   \[!\] Failed or requires investigation

Checked items reflect evidence described in the current QA discussion;
they are not a claim that every underlying edge case has passed.

## 1. Product Catalogue & WooCommerce Integration

-   [x] Products synchronize from WooCommerce.
-   [x] Product names and images display correctly.
-   [x] SKUs are displayed.
-   [x] Product prices are displayed in the POS.
-   [x] Variable products and variations are tested.
-   [x] Out-of-stock products are handled correctly.
-   [x] Deleted and unpublished products are handled correctly.
-   [x] Product price changes synchronize correctly.
-   [x] Product pagination and incremental synchronization are tested.
-   [x] Product synchronization does not overwrite outstanding local
    stock movements.
-   [ ] Barcode scanning is tested with actual hardware.

## 2. Cashier Management & Authentication

-   [x] Cashier identity appears in the POS.
-   [x] WooCommerce orders display cashier attribution.
-   [x] Cashier identities remain stable across application restarts.
-   [x] Cashier switching does not alter historical sales attribution.
-   [x] Invalid PIN attempts are restricted.
-   [x] Account lockout works correctly.
-   [x] Cashiers cannot access supervisor-only functions.
-   [x] Supervisor authorisation is required for restricted operations.
-   [x] Cashier activity is recorded in the audit log.

## 3. Point of Sale & Checkout

-   [x] Products can be added to the cart.
-   [x] Local sales are recorded.
-   [x] Receipt numbers are generated.
-   [x] Quantity changes calculate correctly.
-   [x] Discounts calculate correctly.
-   [x] Supervisor discount approval works.
-   [x] Tax calculations are verified against approved requirements.
-   [x] Multiple payment methods are tested.
-   [x] Cash received and change calculations are correct.
-   [x] Cancelled transactions are handled safely.
-   [x] Completed transactions cannot be accidentally charged twice.
-   [x] Receipt totals match the stored transaction snapshots.

## 4. Offline-First Operation

-   [x] POS remains usable during network disconnection.
-   [x] Offline sales are retained locally.
-   [x] Offline receipts remain accessible.
-   [x] Pending transactions appear in the reconciliation ledger.
-   [x] Transactions synchronize after connectivity returns.
-   [x] Synchronized orders appear in WooCommerce.
-   [x] Local receipt references match WooCommerce orders.
-   [x] Cashier attribution is retained after synchronization.
-   [x] Sales survive a complete application restart while offline.
-   [ ] Sales survive a Windows restart.
-   [x] Multiple offline sales synchronize in the correct order where
    ordering matters.
-   [x] Repeated synchronization does not create duplicate WooCommerce
    orders.
-   [x] A lost server response after successful order creation is
    handled safely.
-   [x] Offline stock changes reconcile correctly after reconnection.

## 5. Synchronization & Outbox

-   [x] Automatic synchronization is implemented.
-   [x] Manual synchronization is implemented.
-   [x] Pending transactions are retried.
-   [x] Repeated failures can move transactions into quarantine.
-   [x] Quarantined transactions can be returned to pending manually.
-   [x] Retry limits and backoff policies are verified.
-   [x] Original errors remain available after retry.
-   [x] Idempotency keys remain unchanged during retries.
-   [x] Duplicate order protection is verified.
-   [x] Shift synchronization is verified.
-   [x] Audit synchronization is verified.
-   [x] Stock movement synchronization is verified.
-   [x] Failed synchronization is clearly reported to the operator.
-   [x] No transaction is marked synced without confirmed
    reconciliation.

## 6. Quarantine & Recovery

-   [x] Repeatedly failing transactions can be quarantined.
-   [x] Supervisor can request a retry.
-   [x] Retried transactions return to the pending queue.
-   [x] Successful retry results in synchronization.
-   [x] Failed retry returns to quarantine.
-   [x] Quarantine reason is visible.
-   [x] Retry count and timestamps are retained.
-   [x] Manual retry is recorded in the audit log.
-   [x] Existing WooCommerce orders are detected before retrying
    ambiguous requests.
-   [x] Quarantined transactions cannot be silently deleted.

## 7. Sales, Receipts & Reconciliation

-   [x] Local sales ledger exists.
-   [x] Receipt preview is available.
-   [x] Receipt reprinting is available.
-   [x] Pending and synchronized transactions are distinguishable.
-   [x] WooCommerce order references appear in the ledger.
-   [x] POS source is identified in WooCommerce.
-   [x] Cashier names appear in WooCommerce orders.
-   [ ] Local and WooCommerce totals reconcile.
-   [ ] Tax breakdown reconciles.
-   [ ] Payment methods reconcile.
-   [ ] Receipt and order timestamps are consistent.
-   [x] Receipt reprinting does not create another sale.
-   [ ] Sales reports reconcile with the transaction ledger.

## 8. Inventory & Stock Management

-   [x] Stock reduces correctly after completed sales.
-   [x] Failed and cancelled sales do not incorrectly reduce stock.
-   [x] Stock adjustments are recorded as movements.
-   [x] Supervisor authorisation is enforced for stock adjustments.
-   [x] Offline stock movements survive synchronization.
-   [x] Concurrent changes from WooCommerce and the POS are reconciled.
-   [x] Stock cannot become incorrectly overwritten by catalogue
    refresh.
-   [x] Stock reconciliation reports are available.

## 9. Shifts & Cash Drawer

-   [x] Opening float is recorded.
-   [x] Cashier must open a shift before selling, where required by
    policy.
-   [x] Cash sales are attributed to the correct shift.
-   [x] Cash in and cash out operations are recorded.
-   [x] Expected closing cash is calculated correctly.
-   [x] Actual cash count can be recorded.
-   [x] Cash variance is calculated correctly.
-   [x] Shift closure is validated.
-   [x] Closed shifts cannot be silently modified.
-   [x] Shift records synchronize to WooCommerce.
-   [x] Shift reports reconcile with sales and payments.

## 10. GRA E-VAT & Tax Compliance

-   [ ] Official GRA integration specifications are available.
-   [ ] Approved live credentials and environment are configured.
-   [ ] Live fiscal transactions are tested.
-   [x] Rejected fiscal transactions are handled correctly.
-   [x] Timeout and unavailable-service scenarios are tested.
-   [x] Duplicate fiscal submissions are prevented.
-   [x] Fiscal metadata is preserved after synchronization.
-   [x] Delayed fiscal responses update existing orders correctly.
-   [x] Simulation markers are preserved end-to-end.
-   [x] Simulated invoices cannot be mistaken for live accepted
    invoices.
-   [ ] Tax calculations are independently verified.
-   [ ] Fiscal receipts meet applicable requirements.

**Release condition:** Do not advertise GRA compliance or process live
fiscal transactions until the official integration has been validated.

## 11. Audit & Security

-   [x] Important operations generate audit records.
-   [x] Audit records synchronize successfully.
-   [x] Audit records cannot be silently modified or deleted.
-   [x] Sensitive credentials are not exposed in logs.
-   [x] API authentication is verified against the actual WordPress
    implementation.
-   [x] HMAC signatures are validated.
-   [x] Nonce replay protection is tested.
-   [x] Terminal identity is validated.
-   [ ] Electron navigation restrictions are verified in the packaged
    application.
-   [x] Renderer process isolation is verified.
-   [x] Cashier and supervisor permissions are tested.

## 12. Windows Installation & Deployment

-   [ ] Windows installer builds successfully.
-   [ ] Installer works on a clean Windows machine.
-   [ ] Required dependencies are installed or bundled.
-   [ ] Application starts without development tools.
-   [ ] Production API configuration is correct.
-   [ ] SQLite database is created correctly.
-   [ ] Application upgrades preserve existing data.
-   [ ] Failed upgrades can be recovered.
-   [ ] Application logs are accessible.
-   [ ] Application can be uninstalled cleanly.
-   [ ] Windows Defender and antivirus compatibility are checked.

## 13. Hardware Compatibility

-   [ ] Barcode scanner tested.
-   [ ] Thermal receipt printer tested.
-   [ ] Correct receipt paper width tested.
-   [ ] Receipt formatting tested.
-   [ ] Cash drawer tested.
-   [ ] Printer disconnection and reconnection tested.
-   [ ] Printing failure does not duplicate a sale.
-   [ ] Hardware compatibility documented.

## 14. Backup & Disaster Recovery

-   [x] SQLite database backup implemented.
-   [x] Backup can be restored successfully.
-   [x] Backup includes necessary transaction and outbox data.
-   [x] Recovery after application crash is tested.
-   [ ] Recovery after Windows shutdown is tested.
-   [x] Database integrity checks are available.
-   [x] Backup retention policy is defined.
-   [x] Recovery procedure documented for store operators.

## 15. Controlled Pilot Acceptance

-   [ ] Install on a dedicated retail till.
-   [ ] Configure a real WooCommerce staging or pilot store.
-   [ ] Create multiple cashier accounts.
-   [ ] Conduct normal trading tests.
-   [ ] Conduct offline trading tests.
-   [ ] Conduct synchronization recovery tests.
-   [ ] Conduct shift opening and closing.
-   [ ] Verify stock reconciliation.
-   [ ] Verify payment and tax reconciliation.
-   [ ] Test actual printers and scanners.
-   [ ] Complete a full business-day operational test.
-   [ ] Record and resolve all critical defects.
-   [ ] Obtain pilot acceptance.

## 16. Release Decision

### Critical release gates

A release must not proceed if any of these remain unresolved:

-   [ ] No critical transaction loss or duplication.
-   [ ] Financial totals are correct.
-   [ ] Stock reconciliation is reliable.
-   [ ] Authentication and authorisation are secure.
-   [ ] Synchronization failures are recoverable.
-   [ ] Database backup and recovery are proven.
-   [ ] Live fiscal processing is validated where it is intended.

Passing automated tests alone does not constitute production approval.
Critical workflows must also be validated through real application
testing and documented evidence.

### Sign-off

  Role                   Name   Approval
  ---------------------- ------ ----------
  Developer                     
  QA reviewer                   
  Pilot store operator          
  Business owner                
  Release decision              

**Release version:**\
**Commit SHA:**\
**Test date:**\
**Deployment date:**\
**Final decision:** Approved / Conditional / Rejected

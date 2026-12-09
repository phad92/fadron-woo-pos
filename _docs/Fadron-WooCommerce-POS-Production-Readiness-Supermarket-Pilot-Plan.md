# Fadron WooCommerce POS
## Production Readiness & Supermarket Pilot Plan

**Organisation:** Fadron Icon Ventures  
**Product:** Fadron WooCommerce POS  
**Release objective:** First production release  
**Pilot environment:** Supermarket  
**Status:** Planning and implementation

---

## 1. Executive objective

Prepare Fadron WooCommerce POS for reliable daily use in a real supermarket before offering it to external retailers.

The immediate priority is to stabilise the existing WooCommerce-connected application, resolve critical defects, complete Windows deployment, validate retail hardware and conduct a controlled pilot.

The longer-term standalone Fadron POS architecture will evolve incrementally without disrupting this release.

## 2. Initial pilot configuration

| Item | Specification |
|---|---|
| Business | Supermarket |
| Checkout counters | 1 |
| POS terminals | 1 |
| Product catalogue | 500–2,000 |
| Platform | Windows desktop |
| E-commerce integration | WooCommerce |
| Payment methods | Cash and mobile money |
| Barcode scanning | Required |
| Receipt printing | 80mm thermal |
| Cash drawer | Required |
| Connectivity | Online with offline capability |
| Pilot duration | 2 weeks |

## 3. Production readiness workstreams

### Workstream A: Critical defect remediation

Resolve the eight outstanding P1 findings from the December 9, 2026 QA assessment.

| ID | Task | Acceptance criteria |
|---|---|---|
| PR-001 | Fix shift synchronisation payload mismatch | Desktop and WordPress use the same validated contract. |
| PR-002 | Complete audit synchronisation | Audit events enter the outbox atomically and sync only after confirmation. |
| PR-003 | Fix offline stock reconciliation | Catalogue refresh cannot overwrite outstanding local stock movements. |
| PR-004 | Propagate fiscal simulation markers | Simulated fiscal records cannot be mistaken for genuine fiscal transactions. |
| PR-005 | Implement delayed fiscal metadata sync | Fiscal metadata can be updated after WooCommerce order creation. |
| PR-006 | Secure Electron navigation | Exact origin validation; unexpected navigation is blocked. |
| PR-007 | Implement discount authorisation | Configured limits, supervisor approval, reasons and audit records. |
| PR-008 | Verify connector authentication | Actual WordPress plugin and desktop signing implementations pass integration tests. |

### Workstream B: Windows application deployment

- Produce a distributable Windows installer.
- Validate fresh installation on a clean Windows machine.
- Persist application configuration securely.
- Validate application startup and shutdown.
- Implement crash recovery.
- Test database backup and restoration.
- Establish a reliable upgrade process.
- Verify application logging and diagnostics.

**Acceptance:** A non-developer can install, configure, launch and update the application without manual source-code intervention.

### Workstream C: Retail checkout

Validate the complete transaction lifecycle:

- Barcode scanning.
- Product search by name, SKU and barcode.
- Adding and removing products.
- Quantity adjustments.
- Multiple items in one transaction.
- Discounts and authorisation.
- Cash payment recording.
- Mobile money payment recording and confirmation.
- Receipt generation and printing.
- Transaction cancellation and recovery.

**Acceptance:** A cashier can complete a normal supermarket sale without developer assistance.

### Workstream D: Inventory management

- Initial WooCommerce catalogue synchronisation.
- Product pagination for 2,000 products.
- Barcode uniqueness and validation.
- Product variation handling.
- Stock deductions after sales.
- Stock adjustments.
- Damaged and expired stock recording.
- Reconciliation between WooCommerce and local inventory.
- Recovery from failed synchronisation.

**Acceptance:** Stock changes remain consistent across online and offline operations without losing pending movements.

### Workstream E: Offline reliability

Test the following scenarios:

1. Internet disconnects before checkout.
2. Internet disconnects during checkout.
3. Internet disconnects after a completed sale.
4. Application closes with pending transactions.
5. Computer restarts with pending transactions.
6. Internet returns after several offline sales.
7. Synchronisation fails halfway through.
8. The same transaction is retried.

**Acceptance:** No completed sale is lost, duplicated or silently altered during recovery.

### Workstream F: Cashier and shift management

- Cashier authentication.
- Individual cashier permissions.
- Shift opening and closing.
- Opening float.
- Cash sales and cash reconciliation.
- Cash withdrawals and adjustments where supported.
- Supervisor authorisation.
- Audit trail.
- Shift synchronisation.

**Acceptance:** Every transaction is attributable to the appropriate cashier and shift.

### Workstream G: Receipts, tax and fiscalisation

- Verify receipt formatting.
- Verify product and quantity details.
- Verify discounts and totals.
- Verify tax calculations against applicable Ghanaian requirements.
- Preserve immutable transaction snapshots.
- Test simulated fiscal scenarios.
- Prevent mock fiscalisation in production.
- Keep genuine GRA integration behind an independently validated approval gate.

**Important:** No GRA compliance or genuine fiscalisation claim will be made until official specifications, credentials, integration testing and the required approval process are completed.

## 4. Supermarket hardware validation

| Hardware | Requirement |
|---|---|
| Windows computer | Stable application operation |
| Barcode scanner | USB HID compatibility |
| Thermal printer | 80mm receipt printing |
| Cash drawer | Reliable opening mechanism |
| Internet connection | WooCommerce synchronisation |

Hardware testing must cover repeated scanning, continuous receipt printing, paper exhaustion, printer disconnection and reconnection.

## 5. Two-week pilot

### Week 1: Operational validation

- Install and configure the POS.
- Import the supermarket catalogue.
- Configure cashier accounts.
- Connect and test hardware.
- Perform controlled sales.
- Compare POS transactions against WooCommerce.
- Test stock deductions and reconciliation.
- Test refunds and adjustments.

### Week 2: Reliability validation

- Operate during normal business hours.
- Test deliberate internet outages.
- Test application restarts.
- Validate pending transaction recovery.
- Reconcile daily sales.
- Investigate and resolve reported defects.
- Produce a pilot assessment.

## 6. Release acceptance criteria

The first production release must satisfy all the following:

- [ ] CI pipeline passes.
- [ ] No unresolved critical security or transaction defects.
- [ ] All eight P1 findings resolved and independently verified.
- [ ] WooCommerce authentication validated against the real plugin.
- [ ] Product synchronisation works for 2,000 products.
- [ ] Barcode checkout works reliably.
- [ ] Cash and mobile money workflows validated.
- [ ] Receipt printing verified.
- [ ] Inventory reconciliation passes.
- [ ] Offline transactions recover without loss or duplication.
- [ ] Cashier and shift management verified.
- [ ] Refund and cancellation workflows verified.
- [ ] Backup and restoration tested.
- [ ] Windows installer and upgrade process verified.
- [ ] Two-week pilot completed successfully.
- [ ] Fiscalisation limitations clearly documented.

## 7. Implementation approach

Development will follow a controlled sequence:

1. Inspect the latest GitHub implementation.
2. Identify the specific defect and its root cause.
3. Define expected behaviour and acceptance criteria.
4. Implement the smallest safe correction.
5. Add unit, integration or contract tests.
6. Review the code changes and database implications.
7. Run CI.
8. Update this task register.
9. Proceed to the next task.

Avoid large unverified rewrites and unrelated feature additions during production stabilisation.

## 8. Architecture evolution

The existing WooCommerce POS repository remains the primary application.

The longer-term direction is a shared Fadron POS business engine with:

- WooCommerce-connected operation.
- Standalone operation.
- Internal product identities.
- External integration mappings.
- Movement-based inventory.
- Immutable sales records.
- Future branch and multi-terminal support.

These changes must be incremental and must not compromise the first production release.

## 9. Task tracking

| Task group | Priority | Status |
|---|---|---|
| PR-001 to PR-008 | Critical | Implemented & verified locally (CI run pending) |
| Windows packaging | High | NSIS & Electron shell configured (`electron-builder` install pending) |
| Checkout validation | Critical | Cash & Mobile Money implemented/tested; pilot validation pending |
| Inventory validation | Critical | Adjustments, damaged/expired & sync preservation tested; pilot pending |
| Offline recovery | Critical | Automated tests passing; field power-loss drill pending |
| Hardware integration | High | Pending physical printer/scanner/drawer test |
| Supermarket pilot | High | Pending |
| General availability | Final gate | Not started |

## 10. Definition of success

Fadron WooCommerce POS is ready for its first production deployment when a supermarket cashier can independently open a shift, scan products, complete sales, accept payments, print receipts and close the shift reliably.

The system must also survive internet interruptions, application restarts and synchronisation failures without losing or duplicating transactions.

**Final objective:** A stable, supportable and commercially credible first release of Fadron WooCommerce POS.

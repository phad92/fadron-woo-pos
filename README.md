# WooPOS

Offline-first Point of Sale (POS) desktop client and WooCommerce connector plugin built for Ghana Act 1151 tax compliance (15% VAT, 2.5% NHIL, 2.5% GETFund), SQLite WAL local persistence, GRA E-VAT integration, and ESC/POS thermal receipt printing.

## Repository Structure

| Path                         | Description                                                                                                          |
| :--------------------------- | :------------------------------------------------------------------------------------------------------------------- |
| `apps/desktop`             | `@woopos/desktop` — Electron + local HTTP UI server + SQLite WAL repository & outbox sync worker                  |
| `apps/wp-plugin`           | WordPress / WooCommerce connector plugin (`WooPOS_Auth` HMAC-SHA256 REST endpoints, reports, cashiers, stock sync) |
| `packages/shared-types`    | `@woopos/shared-types` — Shared TypeScript domain types                                                           |
| `packages/tax-engine`      | `@woopos/tax-engine` — Ghana Act 1151 tax calculation engine                                                      |
| `packages/contracts`       | `@woopos/contracts` — API and sync contract definitions                                                           |
| `.github/workflows/ci.yml` | GitHub Actions CI verification (`windows-latest`, Node.js 22, pnpm 9)                                              |

## Requirements

- **Node.js** `>= 22.0.0` (uses built-in `node:sqlite` and `node --test`)
- **pnpm** `>= 9.0.0`

## Getting Started

```powershell
# Install workspace dependencies
pnpm install

# Build all packages
pnpm build

# Run TypeScript typechecks
pnpm typecheck

# Run all unit and integration tests
pnpm test
```

### Running Locally

`WOOPOS_ENV` must be explicitly set to `development` or `production` before starting `@woopos/desktop`:

```powershell
# Start the local POS UI server (browser mode)
$env:WOOPOS_ENV = "development"
pnpm --filter @woopos/desktop start

# Start the Electron desktop app
$env:WOOPOS_ENV = "development"
pnpm --filter @woopos/desktop electron:start
```

### Packaging for Windows

```powershell
pnpm --filter @woopos/desktop package:win
```

Outputs the NSIS installer to `apps/desktop/release/`.

## Encrypted Backups & Restore

- Supervisors/Admins can export an **AES-256-GCM encrypted** `.wooposbak` snapshot from **Settings → Backups & Integrity** using a passphrase (minimum 8 characters).
- No backup files are stored on the server; temporary snapshots are deleted immediately after encryption.
- Uploading a `.wooposbak` file in **Settings → Backups & Integrity** decrypts and verifies `PRAGMA integrity_check(1)`, then stages a `.pending-restore` file applied atomically on the next POS restart.

## CI Verification

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on pushes and pull requests to `main` on `windows-latest`:

1. `pnpm install --frozen-lockfile`
2. `pnpm build`
3. `pnpm typecheck`
4. `pnpm test`

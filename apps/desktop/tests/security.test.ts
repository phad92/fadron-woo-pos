import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openPosDatabase } from '../local-db/schema.js';
import { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import { InMemoryTestProtector } from '../electron/security/dpapi.js';
import { ClockTamperError, MonotonicClockGuard } from '../electron/security/monotonic-clock.js';
import {
  deriveOfflinePinVerifier,
  LOCKOUT_DURATION_MS,
  OfflineAuthService,
} from '../electron/security/offline-auth.js';

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'woopos-sec-'));
  return path.join(dir, 'pos.sqlite');
}

describe('Security: Monotonic Clock & Offline Cashier Auth', () => {
  it('blocks setting the system clock backwards beyond jitter tolerance', () => {
    const db = openPosDatabase(makeTempDbPath());
    const repo = new SqlitePosRepository(db);
    const guard = new MonotonicClockGuard(repo, new InMemoryTestProtector());

    const t0 = Date.parse('2026-12-08T12:00:00Z');
    guard.assertAndAdvance(t0);
    guard.assertAndAdvance(t0 + 60_000);

    assert.throws(
      () => guard.assertAndAdvance(t0 - 24 * 3600 * 1000),
      (err: unknown) => err instanceof ClockTamperError,
    );
    db.close();
  });

  it('enforces 5-attempt lockout, supervisor unlock, and GRA-capped TTL', () => {
    const db = openPosDatabase(makeTempDbPath());
    const repo = new SqlitePosRepository(db);
    const guard = new MonotonicClockGuard(repo, new InMemoryTestProtector());
    const terminalSecret = 'terminal-secret-123';
    const salt = 'cashier-salt-1';
    const cachedAt = Date.parse('2026-12-08T08:00:00Z');

    repo.upsertCashiers(
      [
        {
          id: 'c-1',
          name: 'Ama Mensah',
          surname: 'Mensah',
          othernames: 'Ama',
          phone: '0240000001',
          role: 'cashier',
          status: 'active',
          offlineVerifier: deriveOfflinePinVerifier('1234', salt, terminalSecret),
          salt,
          expiresAt: new Date(cachedAt + 48 * 3600 * 1000).toISOString(),
        },
      ],
      new Date(cachedAt).toISOString(),
    );

    const auth = new OfflineAuthService(db, guard, terminalSecret, {
      configuredTtlHours: 48,
      graOfflineAllowanceHours: 24,
    });

    // Valid PIN works within 24h GRA allowance
    const ok = auth.authenticateOffline('c-1', '1234', false, cachedAt + 3600_000);
    assert.equal(ok.ok, true);
    assert.equal(ok.cashier?.name, 'Ama Mensah');

    // 5 failed attempts trigger lockout
    for (let i = 1; i <= 4; i++) {
      const bad = auth.authenticateOffline('c-1', '9999', false, cachedAt + 3600_000 + i * 1000);
      assert.equal(bad.ok, false);
      assert.equal(bad.reason, 'INVALID_PIN');
      assert.equal(bad.remainingAttempts, 5 - i);
    }
    const locked = auth.authenticateOffline('c-1', '9999', false, cachedAt + 3600_000 + 5000);
    assert.equal(locked.ok, false);
    assert.equal(locked.reason, 'LOCKED_OUT');

    // Still locked even with right PIN before lockout expires
    const stillLocked = auth.authenticateOffline('c-1', '1234', false, cachedAt + 3600_000 + 6000);
    assert.equal(stillLocked.ok, false);
    assert.equal(stillLocked.reason, 'LOCKED_OUT');

    // Supervisor unlock clears lockout
    auth.unlockCashierBySupervisor('c-1');
    const unlocked = auth.authenticateOffline('c-1', '1234', false, cachedAt + 3600_000 + LOCKOUT_DURATION_MS + 1000);
    assert.equal(unlocked.ok, true);

    // After 25h (> 24h GRA allowance), login is blocked unless shift is open
    const afterGraWindow = cachedAt + 25 * 3600 * 1000;
    const expired = auth.authenticateOffline('c-1', '1234', false, afterGraWindow);
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, 'TTL_EXPIRED');

    const graceOpenShift = auth.authenticateOffline('c-1', '1234', true, afterGraWindow);
    assert.equal(graceOpenShift.ok, true);

    db.close();
  });
});

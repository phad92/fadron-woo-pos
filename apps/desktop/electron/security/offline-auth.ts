import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CashierRole } from '@woopos/shared-types';
import type { MonotonicClockGuard } from './monotonic-clock.js';

export const DEFAULT_OFFLINE_TTL_HOURS = 48;
export const MAX_FAILED_PIN_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

export interface OfflineAuthOptions {
  configuredTtlHours?: number;
  graOfflineAllowanceHours?: number;
  getSyncSecret?: () => string;
}

export interface OfflineAuthResult {
  ok: boolean;
  reason?:
    | 'CASHIER_NOT_FOUND'
    | 'CASHIER_REVOKED'
    | 'LOCKED_OUT'
    | 'TTL_EXPIRED'
    | 'INVALID_PIN';
  cashier?: {
    id: string;
    name: string;
    role: CashierRole;
  };
  lockedUntil?: string;
  remainingAttempts?: number;
}

/**
 * Derives an offline PIN verifier using scrypt and a per-cashier salt + terminal secret.
 */
export function deriveOfflinePinVerifier(pin: string, salt: string, terminalSecret: string): string {
  if (salt.startsWith('hmac-sha256:')) {
    return crypto.createHmac('sha256', salt).update(`${pin}:${terminalSecret}`).digest('hex');
  }
  const key = crypto.scryptSync(`${pin}:${terminalSecret}`, salt, 32);
  return key.toString('hex');
}

/**
 * Computes the effective offline TTL: min(configuredTtlHours, graOfflineAllowanceHours).
 */
export function effectiveOfflineTtlMs(options: OfflineAuthOptions = {}): number {
  const configured = options.configuredTtlHours ?? DEFAULT_OFFLINE_TTL_HOURS;
  const graLimit = options.graOfflineAllowanceHours ?? configured;
  const effectiveHours = Math.max(1, Math.min(configured, graLimit));
  return effectiveHours * 60 * 60 * 1000;
}

export class OfflineAuthService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly clockGuard: MonotonicClockGuard,
    private readonly terminalSecret: string,
    private readonly options: OfflineAuthOptions = {},
  ) {}

  authenticateOffline(
    cashierId: string,
    pin: string,
    hasOpenShift = false,
    nowMs: number = Date.now(),
  ): OfflineAuthResult {
    // 1. Monotonic clock guard (throws ClockTamperError if clock moved backwards)
    this.clockGuard.assertAndAdvance(nowMs);

    const row = this.db
      .prepare('SELECT * FROM cached_cashiers WHERE id = ?')
      .get(cashierId) as Record<string, unknown> | undefined;

    if (!row) {
      return { ok: false, reason: 'CASHIER_NOT_FOUND' };
    }

    if (row.status !== 'active') {
      return { ok: false, reason: 'CASHIER_REVOKED' };
    }

    const lockedUntil = row.locked_until ? String(row.locked_until) : null;
    if (lockedUntil && Date.parse(lockedUntil) > nowMs) {
      return { ok: false, reason: 'LOCKED_OUT', lockedUntil };
    }

    const cachedAtMs = Date.parse(String(row.cached_at));
    const expiresAtMs = Math.min(
      Date.parse(String(row.expires_at)),
      cachedAtMs + effectiveOfflineTtlMs(this.options),
    );
    if (!hasOpenShift && nowMs > expiresAtMs) {
      return { ok: false, reason: 'TTL_EXPIRED' };
    }

    const salt = String(row.salt);
    const secretForRow =
      salt.startsWith('hmac-sha256:') && this.options.getSyncSecret
        ? this.options.getSyncSecret()
        : this.terminalSecret;
    const candidateHex = deriveOfflinePinVerifier(pin, salt, secretForRow);
    const expectedBuf = Buffer.from(String(row.offline_verifier), 'hex');
    const candidateBuf = Buffer.from(candidateHex, 'hex');

    const matches =
      expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(expectedBuf, candidateBuf);

    if (!matches) {
      const nextAttempts = Number(row.failed_attempts) + 1;
      if (nextAttempts >= MAX_FAILED_PIN_ATTEMPTS) {
        const lockIso = new Date(nowMs + LOCKOUT_DURATION_MS).toISOString();
        this.db
          .prepare('UPDATE cached_cashiers SET failed_attempts = ?, locked_until = ? WHERE id = ?')
          .run(nextAttempts, lockIso, cashierId);
        return { ok: false, reason: 'LOCKED_OUT', lockedUntil: lockIso, remainingAttempts: 0 };
      }

      this.db
        .prepare('UPDATE cached_cashiers SET failed_attempts = ? WHERE id = ?')
        .run(nextAttempts, cashierId);
      return {
        ok: false,
        reason: 'INVALID_PIN',
        remainingAttempts: MAX_FAILED_PIN_ATTEMPTS - nextAttempts,
      };
    }

    this.db
      .prepare('UPDATE cached_cashiers SET failed_attempts = 0, locked_until = NULL WHERE id = ?')
      .run(cashierId);

    return {
      ok: true,
      cashier: {
        id: String(row.id),
        name: String(row.name),
        role: row.role as CashierRole,
      },
    };
  }

  unlockCashierBySupervisor(cashierId: string): void {
    this.db
      .prepare('UPDATE cached_cashiers SET failed_attempts = 0, locked_until = NULL WHERE id = ?')
      .run(cashierId);
  }
}

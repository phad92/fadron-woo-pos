import type { SqlitePosRepository } from '../../local-db/sqlite-repository.js';
import type { SecretProtector } from './dpapi.js';

const LAST_SEEN_TIME_KEY = 'dpapi_last_seen_time_ms';

export class ClockTamperError extends Error {
  constructor(
    public readonly lastSeenMs: number,
    public readonly observedMs: number,
  ) {
    super(
      `Monotonic clock violation: system time (${new Date(observedMs).toISOString()}) is earlier than last seen time (${new Date(lastSeenMs).toISOString()}).`,
    );
    this.name = 'ClockTamperError';
  }
}

/**
 * Guards against extending offline TTL by setting the Windows system clock backwards.
 * Persists `last_seen_time` encrypted with DPAPI in `local_settings`.
 */
export class MonotonicClockGuard {
  constructor(
    private readonly repo: SqlitePosRepository,
    private readonly protector: SecretProtector,
  ) {}

  getLastSeenMs(): number | null {
    const raw = this.repo.getSetting(LAST_SEEN_TIME_KEY);
    if (!raw) {
      return null;
    }
    const decoded = this.protector.unprotect(raw);
    const parsed = Number(decoded);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error('Corrupted monotonic clock state in local_settings');
    }
    return parsed;
  }

  /**
   * Checks that `nowMs` is not earlier than `last_seen_time` (with a small 5s NTP jitter tolerance),
   * and advances `last_seen_time` when `nowMs` moves forward.
   */
  assertAndAdvance(nowMs: number = Date.now(), jitterToleranceMs = 5000): number {
    const lastSeen = this.getLastSeenMs();
    if (lastSeen !== null && nowMs + jitterToleranceMs < lastSeen) {
      throw new ClockTamperError(lastSeen, nowMs);
    }

    const nextSeen = lastSeen === null ? nowMs : Math.max(lastSeen, nowMs);
    this.repo.setSetting(LAST_SEEN_TIME_KEY, this.protector.protect(String(nextSeen)));
    return nextSeen;
  }

  /**
   * Advances `last_seen_time` from an authenticated server timestamp during online sync.
   */
  syncFromServerTime(serverIso: string): number {
    const serverMs = Date.parse(serverIso);
    if (!Number.isFinite(serverMs)) {
      throw new Error(`Invalid serverTime: ${serverIso}`);
    }
    const current = this.getLastSeenMs() ?? 0;
    const nextSeen = Math.max(current, serverMs);
    this.repo.setSetting(LAST_SEEN_TIME_KEY, this.protector.protect(String(nextSeen)));
    return nextSeen;
  }
}

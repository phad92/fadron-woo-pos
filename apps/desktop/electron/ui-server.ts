import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqlitePosRepository, StockMovementType } from '../local-db/sqlite-repository.js';
import type { CartItemInput, HardwareTestAction, PosController } from './ipc/pos-controller.js';
import type { PrinterSettings } from './printing/escpos-receipt.js';
import { deriveOfflinePinVerifier, type OfflineAuthService } from './security/offline-auth.js';
import { createEncryptedSqliteBackupBuffer, decryptSqliteBackupBuffer } from './security/sqlite-backup.js';
import { createPosLogger, type PosLogger } from './logger.js';
import { ConnectorHttpError } from './sync/connector-client.js';

export interface PeriodicBackupSettings {
  frequency: 'off' | 'daily' | 'weekly';
  retainCount: number;
  targetDir: string;
  hasPassphrase: boolean;
  lastBackupAt: string | null;
}

export interface UiServerOptions {
  db: DatabaseSync;
  repo: SqlitePosRepository;
  controller: PosController;
  authService?: OfflineAuthService;
  terminalSecret?: string;
  terminalId?: string;
  sessionIdleTimeoutMs?: number;
  now?: () => number;
  uiDir: string;
  dbPath?: string;
  backupDir?: string;
  getPrinterSettings: () => PrinterSettings;
  updatePrinterSettings: (next: Partial<PrinterSettings>) => void;
  getConnectorSettings?: () => { wpUrl: string | null; hasHmacSecret: boolean };
  updateConnectorSettings?: (next: { wpUrl: string; hmacSecret?: string }) => void;
  getGraSettings?: () => { graUrl: string | null; hasGraKey: boolean };
  updateGraSettings?: (next: { graUrl: string; graKey?: string }) => void;
  getPeriodicBackupSettings?: () => PeriodicBackupSettings;
  updatePeriodicBackupSettings?: (next: {
    frequency: 'off' | 'daily' | 'weekly';
    retainCount: number;
    targetDir: string;
    passphrase?: string;
  }) => PeriodicBackupSettings;
  onPickBackupFolder?: (currentPath?: string) => Promise<string | null>;
  onTestConnection?: (override?: { wpUrl?: string; hmacSecret?: string }) => Promise<{
    ok: boolean;
    serverTime?: string;
    error?: string;
  }>;
  onSyncNow?: () => Promise<{ synced: number }>;
  onReconcileOrders?: () => Promise<{ imported: number; skipped: number }>;
  logger?: PosLogger;
}

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const DEFAULT_SESSION_IDLE_MS = 15 * 60 * 1000;
const SESSION_COOKIE_NAME = 'woopos_session';

class HttpClientError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface PosSession {
  id: string;
  csrfToken: string;
  cashier: { id: string; name: string; role: string } | null;
  createdAt: number;
  lastActivityAt: number;
}

function readJson(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk: Buffer | string) => {
      size += Buffer.byteLength(chunk);
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function isAllowedLoopbackRemote(req: http.IncomingMessage): boolean {
  const remoteAddr = req.socket?.remoteAddress;
  if (!remoteAddr) return true;
  return remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
}

function isAllowedHost(req: http.IncomingMessage): boolean {
  const host = (req.headers.host ?? '').toLowerCase();
  if (!host) return false;
  return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host);
}

function isAllowedOrigin(req: http.IncomingMessage): boolean {
  const host = (req.headers.host ?? '').toLowerCase();
  const origin = req.headers.origin;
  if (!host || !origin) return false;
  if (origin.toLowerCase() !== `http://${host}`) return false;
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  return true;
}

function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https: http://localhost:* http://127.0.0.1:*; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string | string[]> = {},
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export function createPosUiServer(opts: UiServerOptions): http.Server {
  let activeShiftId: string | null = null;
  let integrityIncidentLogged = false;
  const terminalId = (opts.terminalId ?? 'till-1').trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/i.test(terminalId)) {
    throw new Error(`Invalid terminalId "${terminalId}"`);
  }
  const logger = opts.logger ?? createPosLogger();
  const sessionIdleTimeoutMs = opts.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_MS;
  const now = opts.now ?? Date.now;
  const sessions = new Map<string, PosSession>();

  const enqueueCashierSync = (cashierId: string, pin?: string): void => {
    const row = opts.db
      .prepare('SELECT id, name, surname, othernames, phone, role, status FROM cached_cashiers WHERE id = ?')
      .get(cashierId) as
      | { id: string; name: string; surname: string; othernames: string; phone: string; role: string; status: string }
      | undefined;
    if (!row) return;
    const nowIso = new Date().toISOString();
    opts.db
      .prepare(
        `INSERT INTO outbox_events (id, event_type, aggregate_id, payload, status, attempts, next_attempt_at, created_at)
         VALUES (?, 'CASHIER_SYNC', ?, ?, 'PENDING', 0, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        row.id,
        JSON.stringify({
          id: row.id,
          name: row.name,
          surname: row.surname,
          othernames: row.othernames,
          phone: row.phone,
          role: row.role,
          status: row.status,
          ...(pin ? { pin } : {}),
        }),
        nowIso,
        nowIso,
      );
  };

  const verifySupervisorOverride = (body: Record<string, unknown>): string | undefined => {
    if (!opts.authService || !body.supervisorId || !body.supervisorPin) {
      return undefined;
    }
    const supCheck = opts.authService.authenticateOffline(
      String(body.supervisorId),
      String(body.supervisorPin),
      true,
    );
    if (
      supCheck.ok &&
      supCheck.cashier &&
      (supCheck.cashier.role === 'supervisor' || supCheck.cashier.role === 'admin')
    ) {
      return supCheck.cashier.id;
    }
    return undefined;
  };

  const getPersistedOpenShifts = (): Array<{
    id: string;
    terminal_id: string;
    cashier_id: string;
    opening_float_minor: number;
    opened_at: string;
  }> => {
    return opts.db
      .prepare(
        `SELECT id, terminal_id, cashier_id, opening_float_minor, opened_at
         FROM local_shifts
         WHERE terminal_id = ? AND closed_at IS NULL
         ORDER BY opened_at DESC`,
      )
      .all(terminalId) as Array<{
      id: string;
      terminal_id: string;
      cashier_id: string;
      opening_float_minor: number;
      opened_at: string;
    }>;
  };

  const inspectTerminalShiftState = (): {
    integrityError: boolean;
    openShift: {
      id: string;
      terminal_id: string;
      cashier_id: string;
      opening_float_minor: number;
      opened_at: string;
    } | null;
  } => {
    const openShifts = getPersistedOpenShifts();
    if (openShifts.length > 1) {
      if (!integrityIncidentLogged) {
        integrityIncidentLogged = true;
        opts.repo.appendAuditLog('system', 'SHIFT_INTEGRITY_INCIDENT', {
          terminalId,
          shiftIds: openShifts.map((s) => s.id),
        });
      }
      return { integrityError: true, openShift: null };
    }
    integrityIncidentLogged = false;
    return { integrityError: false, openShift: openShifts[0] ?? null };
  };

  // Inspect persisted shift state on startup without auto-authenticating any cashier.
  inspectTerminalShiftState();

  const createSession = (cashier: { id: string; name: string; role: string } | null): PosSession => {
    const ts = now();
    const session: PosSession = {
      id: crypto.randomBytes(32).toString('hex'),
      csrfToken: crypto.randomBytes(32).toString('hex'),
      cashier,
      createdAt: ts,
      lastActivityAt: ts,
    };
    sessions.set(session.id, session);
    return session;
  };

  const sessionCookieHeader = (sessionId: string): string =>
    `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`;

  const clearSessionCookieHeader = (): string =>
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

  const getValidSession = (req: http.IncomingMessage): PosSession | null => {
    const cookies = parseCookies(req);
    const sid = cookies[SESSION_COOKIE_NAME];
    if (!sid) return null;
    const session = sessions.get(sid);
    if (!session) return null;
    const ts = now();
    if (ts - session.lastActivityAt > sessionIdleTimeoutMs) {
      sessions.delete(sid);
      if (session.cashier) {
        opts.repo.appendAuditLog(session.cashier.id, 'SESSION_EXPIRED', { terminalId });
      }
      return null;
    }
    session.lastActivityAt = ts;
    return session;
  };

  const requireCashier = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): { session: PosSession; cashier: { id: string; name: string; role: string } } | null => {
    const session = getValidSession(req);
    if (!session || !session.cashier) {
      sendJson(res, 401, { error: 'Cashier authentication required.' });
      return null;
    }
    return { session, cashier: session.cashier };
  };

  const requireSupervisor = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    action: string,
  ): { id: string; name: string; role: string } | null => {
    const auth = requireCashier(req, res);
    if (!auth) return null;
    const actor = auth.cashier;
    if (actor.role !== 'supervisor' && actor.role !== 'admin') {
      opts.repo.appendAuditLog(actor.id, 'AUTHORIZATION_DENIED', { action, role: actor.role });
      sendJson(res, 403, { error: 'Supervisor or Admin role required.' });
      return null;
    }
    return actor;
  };

  return http.createServer(async (req, res) => {
    if (!isAllowedLoopbackRemote(req) || !isAllowedHost(req)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const isStateChanging = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';

    try {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': UI_CSP,
          ...SECURITY_HEADERS,
        });
        res.end(fs.readFileSync(path.join(opts.uiDir, 'index.html')));
        return;
      }
      if (req.method === 'GET' && pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ...SECURITY_HEADERS });
        res.end(fs.readFileSync(path.join(opts.uiDir, 'styles.css')));
        return;
      }
      if (req.method === 'GET' && pathname === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...SECURITY_HEADERS });
        res.end(fs.readFileSync(path.join(opts.uiDir, 'app.js')));
        return;
      }

      if (isStateChanging) {
        if (!isAllowedOrigin(req)) {
          sendJson(res, 403, { error: 'Forbidden or missing origin' });
          return;
        }
        const csrfSession = getValidSession(req);
        const csrfHeader = req.headers['x-csrf-token'];
        if (
          !csrfSession ||
          typeof csrfHeader !== 'string' ||
          !timingSafeStringEqual(csrfHeader, csrfSession.csrfToken)
        ) {
          sendJson(res, 403, { error: 'Invalid or missing CSRF token' });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        let session = getValidSession(req);
        const extraHeaders: Record<string, string> = {};
        if (!session) {
          session = createSession(null);
          extraHeaders['Set-Cookie'] = sessionCookieHeader(session.id);
        }

        const cashiers = opts.db
          .prepare('SELECT id, name, role, status, locked_until FROM cached_cashiers ORDER BY name ASC')
          .all() as Array<Record<string, unknown>>;
        const sanitizedCashiers = cashiers.map((c) => ({
          id: String(c.id),
          name: String(c.name),
          role: String(c.role),
          status: String(c.status),
          lockedUntil: c.locked_until ? String(c.locked_until) : null,
        }));

        if (!session.cashier) {
          sendJson(
            res,
            200,
            {
              products: [],
              pendingOutbox: 0,
              pricesIncludeTax: true,
              activeShiftId: null,
              activeCashier: null,
              authRequired: true,
              cashiers: sanitizedCashiers,
              csrfToken: session.csrfToken,
            },
            extraHeaders,
          );
          return;
        }

        const products = opts.repo.searchProducts('', 200);
        const pendingOutbox = await opts.repo.getPendingOutboxCount();
        const pricesIncludeTax = opts.repo.getSetting('prices_include_tax') !== 'false';
        const lastCatalogueSyncAt = opts.repo.getLastSyncAt('products') ?? opts.repo.getSyncCursor('products');
        const printerSettings = opts.getPrinterSettings();
        const printerName = printerSettings.printerName;
        const syncSettings = {
          autoSyncEnabled: opts.repo.getSetting('auto_sync_enabled') !== 'false',
          outboxIntervalSec: Number(opts.repo.getSetting('outbox_interval_sec') ?? 30) || 30,
          catalogueIntervalMin: Number(opts.repo.getSetting('catalogue_interval_min') ?? 5) || 5,
        };
        const shopSettings = {
          shopName: printerSettings.shopName,
          shopTin: printerSettings.shopTin ?? '',
          cashierPaidOutLimitMinor: Number(opts.repo.getSetting('cashier_paid_out_limit_minor') ?? 5000),
          cashierDiscountLimitMinor: Number(opts.repo.getSetting('cashier_discount_limit_minor') ?? 0),
        };
        const connectorSettings = opts.getConnectorSettings
          ? opts.getConnectorSettings()
          : { wpUrl: null, hasHmacSecret: Boolean(opts.terminalSecret) };
        const graSettings = opts.getGraSettings
          ? opts.getGraSettings()
          : { graUrl: null, hasGraKey: false };
        const shiftState = inspectTerminalShiftState();
        const effectiveActiveShiftId =
          !shiftState.integrityError &&
          activeShiftId &&
          shiftState.openShift?.id === activeShiftId &&
          shiftState.openShift.cashier_id === session.cashier.id
            ? activeShiftId
            : null;
        const recoverableShift =
          !shiftState.integrityError && shiftState.openShift && !effectiveActiveShiftId
            ? {
                id: shiftState.openShift.id,
                cashierId: shiftState.openShift.cashier_id,
                openedAt: shiftState.openShift.opened_at,
                openingFloatMinor: Number(shiftState.openShift.opening_float_minor),
                requiresSupervisorOverride: shiftState.openShift.cashier_id !== session.cashier.id,
              }
            : null;
        sendJson(
          res,
          200,
          {
            terminalId,
            products,
            pendingOutbox,
            pricesIncludeTax,
            lastCatalogueSyncAt,
            printerName,
            syncSettings,
            shopSettings,
            connectorSettings,
            graSettings,
            activeShiftId: effectiveActiveShiftId,
            recoverableShift,
            shiftIntegrityError: shiftState.integrityError,
            activeCashier: session.cashier,
            authRequired: true,
            cashiers: sanitizedCashiers,
            csrfToken: session.csrfToken,
          },
          extraHeaders,
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const preSession = getValidSession(req);
        if (!opts.authService) {
          sendJson(res, 503, { error: 'Authentication service unavailable.' });
          return;
        }
        const body = await readJson(req);
        const loginCashierId = String(body.cashierId ?? '');
        const shiftState = inspectTerminalShiftState();
        const cashierRow = opts.db
          .prepare('SELECT role FROM cached_cashiers WHERE id = ?')
          .get(loginCashierId) as { role?: string } | undefined;
        const isSupRole = cashierRow?.role === 'supervisor' || cashierRow?.role === 'admin';
        const allowOpenShiftTtl = Boolean(
          !shiftState.integrityError &&
            shiftState.openShift &&
            (shiftState.openShift.cashier_id === loginCashierId || isSupRole),
        );
        const result = opts.authService.authenticateOffline(
          loginCashierId,
          String(body.pin ?? ''),
          allowOpenShiftTtl,
        );
        if (!result.ok || !result.cashier) {
          sendJson(res, 401, result);
          return;
        }
        if (preSession) {
          sessions.delete(preSession.id);
        }
        const rotated = createSession(result.cashier);
        opts.repo.appendAuditLog(result.cashier.id, 'CASHIER_LOGIN', { terminalId });
        sendJson(
          res,
          200,
          { ...result, csrfToken: rotated.csrfToken },
          { 'Set-Cookie': sessionCookieHeader(rotated.id) },
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const session = getValidSession(req);
        if (session) {
          if (session.cashier) {
            opts.repo.appendAuditLog(session.cashier.id, 'CASHIER_LOCK', { terminalId });
          }
          sessions.delete(session.id);
        }
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookieHeader() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/unlock') {
        if (!opts.authService) {
          sendJson(res, 200, { ok: true });
          return;
        }
        const body = await readJson(req);
        const supCheck = opts.authService.authenticateOffline(
          String(body.supervisorId ?? ''),
          String(body.supervisorPin ?? ''),
          true,
        );
        if (!supCheck.ok || (supCheck.cashier?.role !== 'supervisor' && supCheck.cashier?.role !== 'admin')) {
          sendJson(res, 403, { error: 'Invalid supervisor PIN.' });
          return;
        }
        opts.authService.unlockCashierBySupervisor(String(body.targetCashierId ?? ''));
        opts.repo.appendAuditLog(supCheck.cashier.id, 'SUPERVISOR_UNLOCK', {
          targetCashierId: String(body.targetCashierId ?? ''),
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/users') {
        if (!requireSupervisor(req, res, 'GET /api/users')) return;
        const rows = opts.db
          .prepare('SELECT id, name, surname, othernames, phone, role, status, failed_attempts, locked_until FROM cached_cashiers ORDER BY surname ASC, othernames ASC')
          .all() as Array<Record<string, unknown>>;
        sendJson(res, 200, {
          users: rows.map((r) => ({
            id: String(r.id),
            name: String(r.name),
            surname: String(r.surname ?? ''),
            othernames: String(r.othernames ?? ''),
            phone: String(r.phone ?? ''),
            role: String(r.role),
            status: String(r.status),
            failedAttempts: Number(r.failed_attempts),
            lockedUntil: r.locked_until ? String(r.locked_until) : null,
          })),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/users') {
        const actor = requireSupervisor(req, res, 'POST /api/users');
        if (!actor) return;
        const body = await readJson(req);
        const surname = String(body.surname ?? '').trim();
        const othernames = String(body.othernames ?? '').trim();
        const phone = String(body.phone ?? '').trim();
        const name = `${othernames} ${surname}`.trim();
        const role = body.role === 'supervisor' ? 'supervisor' : 'cashier';
        const pin = String(body.pin ?? '').trim();
        if (!surname || !othernames || !phone || !/^\d{4,6}$/.test(pin)) {
          sendJson(res, 400, { error: 'Surname, other names, phone number, and a 4–6 digit numeric PIN are required.' });
          return;
        }
        const id = `cashier-${crypto.randomUUID().slice(0, 8)}`;
        const salt = crypto.randomBytes(8).toString('hex');
        const secret = opts.terminalSecret || 'local-dev-terminal-secret';
        const nowIso = new Date().toISOString();
        const expiresIso = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
        opts.repo.upsertCashiers(
          [
            {
              id,
              name,
              surname,
              othernames,
              phone,
              role,
              status: 'active',
              offlineVerifier: deriveOfflinePinVerifier(pin, salt, secret),
              salt,
              expiresAt: expiresIso,
            },
          ],
          nowIso,
        );
        enqueueCashierSync(id, pin);
        opts.repo.appendAuditLog(actor.id, 'CASHIER_CREATED', { id, surname, othernames, phone, role });
        sendJson(res, 201, { id, name, surname, othernames, phone, role, status: 'active' });
        return;
      }

      const userEditMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
      if (req.method === 'PUT' && userEditMatch) {
        const actor = requireSupervisor(req, res, 'PUT /api/users/:id');
        if (!actor) return;
        const targetId = decodeURIComponent(userEditMatch[1]);
        const existing = opts.db
          .prepare('SELECT id FROM cached_cashiers WHERE id = ?')
          .get(targetId) as { id: string } | undefined;
        if (!existing) {
          sendJson(res, 404, { error: 'Cashier not found.' });
          return;
        }
        const body = await readJson(req);
        const surname = String(body.surname ?? '').trim();
        const othernames = String(body.othernames ?? '').trim();
        const phone = String(body.phone ?? '').trim();
        const name = `${othernames} ${surname}`.trim();
        const role = body.role === 'supervisor' ? 'supervisor' : 'cashier';
        const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
        if (!surname || !othernames || !phone) {
          sendJson(res, 400, { error: 'Surname, other names, and phone number are required.' });
          return;
        }
        if (pin !== '' && !/^\d{4,6}$/.test(pin)) {
          sendJson(res, 400, { error: 'PIN must be a 4–6 digit number.' });
          return;
        }
        if (pin !== '') {
          const salt = crypto.randomBytes(8).toString('hex');
          const secret = opts.terminalSecret || 'local-dev-terminal-secret';
          const verifier = deriveOfflinePinVerifier(pin, salt, secret);
          opts.db
            .prepare(
              `UPDATE cached_cashiers
               SET name = ?, surname = ?, othernames = ?, phone = ?, role = ?, salt = ?, offline_verifier = ?, failed_attempts = 0, locked_until = NULL
               WHERE id = ?`,
            )
            .run(name, surname, othernames, phone, role, salt, verifier, targetId);
        } else {
          opts.db
            .prepare(
              `UPDATE cached_cashiers
               SET name = ?, surname = ?, othernames = ?, phone = ?, role = ?
               WHERE id = ?`,
            )
            .run(name, surname, othernames, phone, role, targetId);
        }
        enqueueCashierSync(targetId, pin !== '' ? pin : undefined);
        opts.repo.appendAuditLog(actor.id, 'CASHIER_UPDATED', {
          targetId,
          surname,
          othernames,
          phone,
          role,
          pinChanged: pin !== '',
        });
        sendJson(res, 200, { id: targetId, name, surname, othernames, phone, role });
        return;
      }

      const userStatusMatch = pathname.match(/^\/api\/users\/([^/]+)\/status$/);
      if (req.method === 'POST' && userStatusMatch) {
        const actor = requireSupervisor(req, res, 'POST /api/users/:id/status');
        if (!actor) return;
        const targetId = userStatusMatch[1];
        const body = await readJson(req);
        const status = body.status === 'revoked' ? 'revoked' : 'active';
        opts.db
          .prepare('UPDATE cached_cashiers SET status = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?')
          .run(status, targetId);
        enqueueCashierSync(targetId);
        opts.repo.appendAuditLog(actor.id, 'CASHIER_STATUS_CHANGED', { targetId, status });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/products') {
        if (!requireCashier(req, res)) return;
        const q = (url.searchParams.get('q') ?? '').trim();
        const page = Math.max(1, Math.floor(Number(url.searchParams.get('page') ?? 1) || 1));
        const limit = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 50) || 50)));
        const offset = (page - 1) * limit;
        const products = opts.repo.searchProducts(q, limit, offset);
        const total = opts.repo.countProducts(q);
        sendJson(res, 200, { products, total, page, limit });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/products/stock-movements') {
        if (!requireSupervisor(req, res, 'GET /api/products/stock-movements')) return;
        sendJson(res, 200, { movements: opts.repo.listStockMovements(200) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/products/stock-adjust') {
        const actor = requireSupervisor(req, res, 'POST /api/products/stock-adjust');
        if (!actor) return;
        const body = await readJson(req);
        const wcProductId = Number(body.wcProductId);
        const variationId = body.variationId === undefined ? 0 : Number(body.variationId);
        const movementType = String(body.movementType ?? '') as StockMovementType;
        const deltaQty = Math.round(Number(body.deltaQty));
        const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
        if (!Number.isInteger(wcProductId) || wcProductId <= 0) {
          throw new RangeError('wcProductId must be a positive integer.');
        }
        if (!Number.isInteger(variationId) || variationId < 0) {
          throw new RangeError('variationId must be a non-negative integer.');
        }
        if (!['RESTOCK', 'ADJUSTMENT', 'DAMAGED', 'EXPIRED'].includes(movementType)) {
          throw new RangeError('movementType must be RESTOCK, ADJUSTMENT, DAMAGED, or EXPIRED.');
        }
        const movement = opts.repo.adjustStock({
          wcProductId,
          variationId,
          movementType,
          deltaQty,
          reason,
          actorId: actor.id,
        });
        sendJson(res, 201, { movement });
        return;
      }

      const barcodeMatch = pathname.match(/^\/api\/products\/barcode\/([^/]+)$/);
      if (req.method === 'GET' && barcodeMatch) {
        if (!requireCashier(req, res)) return;
        const product = opts.repo.findProductByBarcode(decodeURIComponent(barcodeMatch[1]));
        if (!product) {
          sendJson(res, 404, { error: 'Product not found' });
          return;
        }
        sendJson(res, 200, { product });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sales/reconcile') {
        const actor = requireSupervisor(req, res, 'POST /api/sales/reconcile');
        if (!actor) return;
        if (!opts.onReconcileOrders) {
          sendJson(res, 400, { error: 'WooCommerce connector is not configured.' });
          return;
        }
        const result = await opts.onReconcileOrders();
        opts.repo.appendAuditLog(actor.id, 'SALES_RECONCILED_FROM_WC', result);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/dashboard/analytics') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const isPrivileged = auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin';
        const cashierFilter = isPrivileged ? '' : 'AND s.cashier_id = ?';
        const cashierArgs = isPrivileged ? [] : [auth.cashier.id];

        const topProducts = opts.db
          .prepare(
            `SELECT i.sku_snapshot AS sku,
                    i.name_snapshot AS name,
                    SUM(i.quantity) AS unitsSold,
                    SUM(i.line_total_minor) AS revenueMinor
             FROM local_sale_items i
             JOIN local_sales s ON s.id = i.sale_id
             WHERE s.status = 'COMPLETED' ${cashierFilter}
             GROUP BY i.wc_product_id, i.variation_id, i.name_snapshot
             ORDER BY unitsSold DESC, revenueMinor DESC
             LIMIT 5`,
          )
          .all(...cashierArgs) as Array<{ sku: string; name: string; unitsSold: number; revenueMinor: number }>;

        const paymentMix = opts.db
          .prepare(
            `SELECT COALESCE(p.method, 'CASH') AS method,
                    COUNT(DISTINCT s.id) AS orders,
                    COALESCE(SUM(s.total_minor), 0) AS totalMinor
             FROM local_sales s
             LEFT JOIN local_payments p ON p.sale_id = s.id
             WHERE s.status = 'COMPLETED' ${cashierFilter}
             GROUP BY COALESCE(p.method, 'CASH')
             ORDER BY totalMinor DESC`,
          )
          .all(...cashierArgs) as Array<{ method: string; orders: number; totalMinor: number }>;

        const weekStartIso = new Date(Date.now() - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
        const dailyTrend = opts.db
          .prepare(
            `SELECT substr(s.created_at, 1, 10) AS day,
                    COUNT(*) AS orders,
                    COALESCE(SUM(s.total_minor), 0) AS totalMinor
             FROM local_sales s
             WHERE s.status = 'COMPLETED' AND substr(s.created_at, 1, 10) >= ? ${cashierFilter}
             GROUP BY substr(s.created_at, 1, 10)
             ORDER BY day ASC`,
          )
          .all(weekStartIso, ...cashierArgs) as Array<{ day: string; orders: number; totalMinor: number }>;

        const summaryRow = opts.db
          .prepare(
            `SELECT COUNT(*) AS totalOrders,
                    COALESCE(SUM(s.total_minor), 0) AS totalRevenueMinor
             FROM local_sales s
             WHERE s.status = 'COMPLETED' ${cashierFilter}`,
          )
          .get(...cashierArgs) as { totalOrders: number; totalRevenueMinor: number };

        const unitsRow = opts.db
          .prepare(
            `SELECT COALESCE(SUM(i.quantity), 0) AS totalUnitsSold
             FROM local_sale_items i
             JOIN local_sales s ON s.id = i.sale_id
             WHERE s.status = 'COMPLETED' ${cashierFilter}`,
          )
          .get(...cashierArgs) as { totalUnitsSold: number };

        const totalOrders = Number(summaryRow?.totalOrders ?? 0);
        const totalRevenueMinor = Number(summaryRow?.totalRevenueMinor ?? 0);
        const avgBasketMinor = totalOrders > 0 ? Math.round(totalRevenueMinor / totalOrders) : 0;

        sendJson(res, 200, {
          topProducts,
          paymentMix,
          dailyTrend,
          summary: {
            totalOrders,
            totalRevenueMinor,
            avgBasketMinor,
            totalUnitsSold: Number(unitsRow?.totalUnitsSold ?? 0),
          },
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sales') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const isPrivileged = auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin';
        const quarantinedRows = opts.db
          .prepare("SELECT id, aggregate_id FROM outbox_events WHERE event_type = 'ORDER_CREATE' AND status = 'QUARANTINED'")
          .all() as Array<{ id: string; aggregate_id: string }>;
        const quarantinedSaleIds = new Set(quarantinedRows.map((r) => r.aggregate_id));
        const outboxToSale = new Map(quarantinedRows.map((r) => [r.id, r.aggregate_id]));
        const quarantineReasons = new Map<string, string>();
        if (quarantinedRows.length > 0) {
          const auditRows = opts.db
            .prepare(
              `SELECT payload FROM local_audit_logs
               WHERE action IN ('OUTBOX_MAX_RETRIES_QUARANTINED', 'OUTBOX_RETRY_FAILED')
               ORDER BY created_at DESC LIMIT 200`,
            )
            .all() as Array<{ payload: string | null }>;
          for (const row of auditRows) {
            if (!row.payload) continue;
            try {
              const parsed = JSON.parse(row.payload) as { outboxId?: string; aggregateId?: string; error?: string };
              const saleId = parsed.aggregateId ?? (parsed.outboxId ? outboxToSale.get(parsed.outboxId) : undefined);
              if (saleId && parsed.error && !quarantineReasons.has(saleId)) {
                quarantineReasons.set(saleId, parsed.error);
              }
            } catch {
              // Ignore malformed audit JSON
            }
          }
        }
        const allSales = opts.repo.listSales().map((s) => {
          const isQ = quarantinedSaleIds.has(s.id) && s.syncStatus !== 'SYNCED';
          return {
            ...s,
            syncStatus: isQ ? ('QUARANTINED' as const) : s.syncStatus,
            ...(isQ && quarantineReasons.has(s.id) ? { quarantineReason: quarantineReasons.get(s.id) } : {}),
          };
        });
        const sales = isPrivileged ? allSales : allSales.filter((s) => s.cashierId === auth.cashier.id);
        sendJson(res, 200, { sales });
        return;
      }

      const saleDetailMatch = pathname.match(/^\/api\/sales\/([^/]+)$/);
      if (req.method === 'GET' && saleDetailMatch) {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const sale = opts.repo.listSales().find((s) => s.id === saleDetailMatch[1]);
        if (!sale) {
          sendJson(res, 404, { error: 'Sale not found' });
          return;
        }
        const isPrivileged = auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin';
        if (!isPrivileged && sale.cashierId !== auth.cashier.id) {
          opts.repo.appendAuditLog(auth.cashier.id, 'AUTHORIZATION_DENIED', {
            action: 'GET /api/sales/:id',
            saleId: sale.id,
          });
          sendJson(res, 403, { error: 'Forbidden: you can only view your own sales.' });
          return;
        }
        const itemRows = opts.db
          .prepare('SELECT * FROM local_sale_items WHERE sale_id = ?')
          .all(sale.id) as Array<Record<string, unknown>>;
        const payment = opts.db
          .prepare('SELECT method, received_minor, change_minor, provider, reference FROM local_payments WHERE sale_id = ? LIMIT 1')
          .get(sale.id) as
          | {
              method: string;
              received_minor: number;
              change_minor: number;
              provider: string | null;
              reference: string | null;
            }
          | undefined;

        sendJson(res, 200, {
          sale,
          items: itemRows.map((r) => ({
            name: String(r.name_snapshot),
            sku: String(r.sku_snapshot),
            quantity: Number(r.quantity),
            unitPriceMinor: Number(r.unit_price_minor),
            lineTotalMinor: Number(r.line_total_minor),
          })),
          paymentMethod: payment?.method === 'MOMO' ? 'MOMO' : 'CASH',
          paymentProvider: payment?.provider ?? undefined,
          paymentReference: payment?.reference ?? undefined,
          receivedMinor: payment?.received_minor ?? sale.totalMinor,
          changeMinor: payment?.change_minor ?? 0,
          printerSettings: opts.getPrinterSettings(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sales') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const shiftState = inspectTerminalShiftState();
        if (shiftState.integrityError) {
          sendJson(res, 409, { error: 'Multiple open shifts detected for terminal. Supervisor reconciliation required.' });
          return;
        }
        if (
          !activeShiftId ||
          !shiftState.openShift ||
          shiftState.openShift.id !== activeShiftId ||
          shiftState.openShift.cashier_id !== auth.cashier.id
        ) {
          sendJson(res, 400, { error: 'Open or resume your shift before completing a sale.' });
          return;
        }
        const body = await readJson(req);
        if (!Array.isArray(body.items) || body.items.length === 0) {
          throw new RangeError('items must be a non-empty array.');
        }
        const validatedItems: CartItemInput[] = body.items.map((raw, idx) => {
          if (!raw || typeof raw !== 'object') {
            throw new RangeError(`items[${idx}] must be an object.`);
          }
          const item = raw as Record<string, unknown>;
          const wcProductId = Number(item.wcProductId);
          const variationId = item.variationId === undefined ? 0 : Number(item.variationId);
          const quantity = Number(item.quantity);
          const discountMinor = item.discountMinor === undefined ? 0 : Number(item.discountMinor);
          if (!Number.isInteger(wcProductId) || wcProductId <= 0) {
            throw new RangeError(`items[${idx}].wcProductId must be a positive integer.`);
          }
          if (!Number.isInteger(variationId) || variationId < 0) {
            throw new RangeError(`items[${idx}].variationId must be a non-negative integer.`);
          }
          if (!Number.isInteger(quantity) || quantity <= 0) {
            throw new RangeError(`items[${idx}].quantity must be a positive integer.`);
          }
          if (!Number.isInteger(discountMinor) || discountMinor < 0) {
            throw new RangeError(`items[${idx}].discountMinor must be a non-negative integer.`);
          }
          return { wcProductId, variationId, quantity, discountMinor };
        });
        const paymentMethod: 'CASH' | 'MOMO' = body.paymentMethod === 'MOMO' ? 'MOMO' : 'CASH';
        const paymentProvider =
          typeof body.paymentProvider === 'string' && body.paymentProvider.trim()
            ? body.paymentProvider.trim().slice(0, 64)
            : paymentMethod === 'MOMO'
              ? 'Mobile Money'
              : undefined;
        const paymentReference =
          typeof body.paymentReference === 'string' && body.paymentReference.trim()
            ? body.paymentReference.trim().slice(0, 64)
            : undefined;
        if (paymentMethod === 'MOMO' && !paymentReference) {
          throw new RangeError('Mobile Money transaction reference is required.');
        }
        const receivedMinor = paymentMethod === 'MOMO' ? 0 : Number(body.receivedMinor);
        if (paymentMethod === 'CASH' && (!Number.isInteger(receivedMinor) || receivedMinor < 0)) {
          throw new RangeError('receivedMinor must be a non-negative integer in minor units.');
        }
        const buyerName = typeof body.buyerName === 'string' && body.buyerName.trim()
          ? body.buyerName.trim().slice(0, 120)
          : undefined;
        const buyerTin = typeof body.buyerTin === 'string' && body.buyerTin.trim()
          ? body.buyerTin.trim().slice(0, 32)
          : undefined;

        const totalDiscountMinor = validatedItems.reduce((sum, it) => sum + (it.discountMinor ?? 0), 0);
        let discountReason: string | undefined;
        let discountAuthorizedBy: string | undefined;
        if (totalDiscountMinor > 0) {
          discountReason = typeof body.discountReason === 'string' ? body.discountReason.trim().slice(0, 200) : '';
          if (!discountReason) {
            throw new RangeError('Discount reason is required when applying a discount.');
          }
          const discountLimitMinor = Number(opts.repo.getSetting('cashier_discount_limit_minor') ?? 0);
          const isPrivileged = auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin';
          if (isPrivileged) {
            discountAuthorizedBy = auth.cashier.id;
          } else if (totalDiscountMinor > discountLimitMinor) {
            discountAuthorizedBy = verifySupervisorOverride(body);
            if (!discountAuthorizedBy) {
              opts.repo.appendAuditLog(auth.cashier.id, 'AUTHORIZATION_DENIED', {
                action: 'POST /api/sales#discount',
                shiftId: activeShiftId,
                totalDiscountMinor,
                limitMinor: discountLimitMinor,
              });
              sendJson(res, 403, {
                error: `Supervisor approval (ID & PIN) is required for discounts above GHS ${(discountLimitMinor / 100).toFixed(2)}.`,
              });
              return;
            }
          } else {
            discountAuthorizedBy = auth.cashier.id;
          }
        }

        const pricesIncludeTax = opts.repo.getSetting('prices_include_tax') !== 'false';
        const result = await opts.controller.completeCashSale({
          terminalId,
          cashierId: auth.cashier.id,
          shiftId: activeShiftId,
          pricesIncludeTax,
          items: validatedItems,
          receivedMinor,
          buyerName,
          buyerTin,
          paymentMethod,
          paymentProvider,
          paymentReference,
          discountReason,
          discountAuthorizedBy,
        });
        sendJson(res, 201, result);
        return;
      }

      const reprintMatch = pathname.match(/^\/api\/sales\/([^/]+)\/reprint$/);
      if (req.method === 'POST' && reprintMatch) {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const sale = opts.repo.listSales().find((s) => s.id === reprintMatch[1]);
        if (!sale) {
          sendJson(res, 404, { error: 'Sale not found' });
          return;
        }
        const isPrivileged = auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin';
        if (!isPrivileged && sale.cashierId !== auth.cashier.id) {
          opts.repo.appendAuditLog(auth.cashier.id, 'AUTHORIZATION_DENIED', {
            action: 'POST /api/sales/:id/reprint',
            saleId: sale.id,
          });
          sendJson(res, 403, { error: 'Forbidden: you can only reprint your own sales.' });
          return;
        }
        try {
          await opts.controller.reprintReceipt(reprintMatch[1], auth.cashier.id);
          sendJson(res, 200, { ok: true, printStatus: 'PRINTED' });
        } catch (err) {
          const printError = err instanceof Error ? err.message : 'Printer unavailable';
          logger.warn('RECEIPT_REPRINT_FAILED', { saleId: sale.id, error: printError });
          sendJson(res, 200, { ok: false, printStatus: 'FAILED', printError });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shifts/open') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const shiftState = inspectTerminalShiftState();
        if (shiftState.integrityError) {
          sendJson(res, 409, { error: 'Multiple open shifts detected for terminal. Supervisor reconciliation required.' });
          return;
        }
        if (shiftState.openShift) {
          sendJson(res, 409, {
            error: 'An open shift already exists for this terminal. Resume or close it before opening another.',
            shiftId: shiftState.openShift.id,
          });
          return;
        }
        const body = await readJson(req);
        activeShiftId = opts.controller.openShift(terminalId, auth.cashier.id, Number(body.openingFloatMinor ?? 0));
        sendJson(res, 201, { shiftId: activeShiftId });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shifts/resume') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const shiftState = inspectTerminalShiftState();
        if (shiftState.integrityError) {
          sendJson(res, 409, { error: 'Multiple open shifts detected for terminal. Supervisor reconciliation required.' });
          return;
        }
        if (!shiftState.openShift) {
          sendJson(res, 404, { error: 'No open shift found to resume on this terminal.' });
          return;
        }
        const shift = shiftState.openShift;
        if (shift.cashier_id === auth.cashier.id) {
          activeShiftId = shift.id;
          opts.repo.appendAuditLog(auth.cashier.id, 'SHIFT_RESUMED', {
            shiftId: shift.id,
            terminalId,
          });
          sendJson(res, 200, { shiftId: shift.id, cashierId: auth.cashier.id, resumed: true });
          return;
        }

        // Shift belongs to a different cashier: require supervisor override.
        const body = await readJson(req);
        let supervisorId: string | null = null;
        if (auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin') {
          if (body.supervisorOverride === true) {
            supervisorId = auth.cashier.id;
          }
        }
        if (!supervisorId && opts.authService && body.supervisorId && body.supervisorPin) {
          const supCheck = opts.authService.authenticateOffline(
            String(body.supervisorId),
            String(body.supervisorPin),
            true,
          );
          if (supCheck.ok && supCheck.cashier && (supCheck.cashier.role === 'supervisor' || supCheck.cashier.role === 'admin')) {
            supervisorId = supCheck.cashier.id;
          }
        }
        if (!supervisorId) {
          opts.repo.appendAuditLog(auth.cashier.id, 'AUTHORIZATION_DENIED', {
            action: 'POST /api/shifts/resume',
            shiftId: shift.id,
            ownerCashierId: shift.cashier_id,
          });
          sendJson(res, 403, { error: 'Shift belongs to another cashier. Supervisor override required.' });
          return;
        }

        opts.db
          .prepare('UPDATE local_shifts SET cashier_id = ? WHERE id = ? AND closed_at IS NULL')
          .run(auth.cashier.id, shift.id);
        activeShiftId = shift.id;
        opts.repo.appendAuditLog(supervisorId, 'SHIFT_RECOVERY_OVERRIDE', {
          shiftId: shift.id,
          terminalId,
          previousCashierId: shift.cashier_id,
          newCashierId: auth.cashier.id,
        });
        sendJson(res, 200, { shiftId: shift.id, cashierId: auth.cashier.id, reassigned: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/shifts/paid-outs') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const isPrivileged = auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin';
        const rows = (
          isPrivileged
            ? opts.db
                .prepare(
                  `SELECT a.id, a.actor_id, a.payload, a.created_at, c.name AS actor_name
                   FROM local_audit_logs a
                   LEFT JOIN cached_cashiers c ON c.id = a.actor_id
                   WHERE a.action = 'CASH_PAID_OUT'
                   ORDER BY a.created_at DESC
                   LIMIT 1000`,
                )
                .all()
            : opts.db
                .prepare(
                  `SELECT a.id, a.actor_id, a.payload, a.created_at, c.name AS actor_name
                   FROM local_audit_logs a
                   LEFT JOIN cached_cashiers c ON c.id = a.actor_id
                   WHERE a.action = 'CASH_PAID_OUT' AND a.actor_id = ?
                   ORDER BY a.created_at DESC
                   LIMIT 1000`,
                )
                .all(auth.cashier.id)
        ) as Array<Record<string, unknown>>;

        const records = rows.map((r) => {
          let parsed: { shiftId?: string; amountMinor?: number; reference?: string } = {};
          try {
            parsed = r.payload ? (JSON.parse(String(r.payload)) as typeof parsed) : {};
          } catch {
            parsed = {};
          }
          return {
            id: String(r.id),
            actorId: String(r.actor_id),
            actorName: r.actor_name ? String(r.actor_name) : String(r.actor_id),
            shiftId: String(parsed.shiftId ?? ''),
            amountMinor: Number(parsed.amountMinor ?? 0),
            reference: String(parsed.reference ?? ''),
            createdAt: String(r.created_at),
          };
        });
        sendJson(res, 200, { records });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shifts/paid-out') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const shiftState = inspectTerminalShiftState();
        if (shiftState.integrityError) {
          sendJson(res, 409, { error: 'Multiple open shifts detected for terminal. Supervisor reconciliation required.' });
          return;
        }
        if (!activeShiftId || !shiftState.openShift || shiftState.openShift.id !== activeShiftId) {
          sendJson(res, 400, { error: 'No active shift.' });
          return;
        }
        const body = await readJson(req);

        const amountMinor = Math.round(Number(body.amountMinor ?? 0));
        const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
        if (!reference) {
          throw new RangeError('Reference / reason is required for cash paid out.');
        }

        const limitMinor = Number(opts.repo.getSetting('cashier_paid_out_limit_minor') ?? 5000);
        const isSupervisor = auth.cashier.role === 'supervisor' || auth.cashier.role === 'admin';
        const needsSupervisor = !isSupervisor && amountMinor > limitMinor;

        let supervisorId: string | undefined;
        if (isSupervisor) {
          supervisorId = auth.cashier.id;
        } else if (needsSupervisor) {
          supervisorId = verifySupervisorOverride(body);
        }
        if (needsSupervisor && !supervisorId) {
          opts.repo.appendAuditLog(auth.cashier.id, 'AUTHORIZATION_DENIED', {
            action: 'POST /api/shifts/paid-out',
            shiftId: activeShiftId,
            amountMinor,
            limitMinor,
          });
          sendJson(res, 403, {
            error: `Supervisor approval (ID & PIN) is required for cash paid out above GHS ${(limitMinor / 100).toFixed(2)}.`,
          });
          return;
        }

        const result = opts.controller.recordCashPaidOut(
          activeShiftId,
          auth.cashier.id,
          amountMinor,
          reference,
          supervisorId,
        );
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shifts/close') {
        const auth = requireCashier(req, res);
        if (!auth) return;
        const shiftState = inspectTerminalShiftState();
        if (shiftState.integrityError) {
          sendJson(res, 409, { error: 'Multiple open shifts detected for terminal. Supervisor reconciliation required.' });
          return;
        }
        if (!activeShiftId || !shiftState.openShift || shiftState.openShift.id !== activeShiftId) {
          sendJson(res, 400, { error: 'No active shift.' });
          return;
        }
        if (
          shiftState.openShift.cashier_id !== auth.cashier.id &&
          auth.cashier.role !== 'supervisor' &&
          auth.cashier.role !== 'admin'
        ) {
          opts.repo.appendAuditLog(auth.cashier.id, 'AUTHORIZATION_DENIED', {
            action: 'POST /api/shifts/close',
            shiftId: activeShiftId,
          });
          sendJson(res, 403, { error: 'Only the shift owner or a supervisor can close this shift.' });
          return;
        }
        const body = await readJson(req);
        const z = opts.controller.closeShift(activeShiftId, auth.cashier.id, Number(body.closingCashMinor ?? 0));
        activeShiftId = null;
        sendJson(res, 200, z);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/backups') {
        if (!requireSupervisor(req, res, 'GET /api/backups')) return;
        const integrityRow = opts.db.prepare('PRAGMA integrity_check(1)').get() as { integrity_check?: string } | undefined;
        const integrityOk = integrityRow?.integrity_check === 'ok';
        const periodicSettings = opts.getPeriodicBackupSettings ? opts.getPeriodicBackupSettings() : null;
        sendJson(res, 200, { integrityOk, ...(periodicSettings ? { periodicSettings } : {}) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backups/schedule') {
        const actor = requireSupervisor(req, res, 'POST /api/backups/schedule');
        if (!actor) return;
        if (!opts.updatePeriodicBackupSettings || !opts.getPeriodicBackupSettings) {
          sendJson(res, 400, { error: 'Periodic backup scheduling is not configured on this server.' });
          return;
        }
        const body = await readJson(req);
        const frequency = body.frequency === 'daily' || body.frequency === 'weekly' ? body.frequency : 'off';
        const retainCount = Math.round(Number(body.retainCount ?? 7));
        if (!Number.isInteger(retainCount) || retainCount < 1 || retainCount > 90) {
          throw new RangeError('Retention count must be between 1 and 90.');
        }
        const current = opts.getPeriodicBackupSettings();
        const targetDir =
          typeof body.targetDir === 'string' && body.targetDir.trim() ? body.targetDir.trim() : current.targetDir;
        const passphrase =
          typeof body.passphrase === 'string' && body.passphrase.length > 0 ? body.passphrase : undefined;
        if (passphrase !== undefined && passphrase.length < 8) {
          throw new RangeError('Backup passphrase must be at least 8 characters.');
        }
        if (frequency !== 'off' && !passphrase && !current.hasPassphrase) {
          throw new RangeError('Set an encryption passphrase (min 8 characters) to enable scheduled backups.');
        }
        const updated = opts.updatePeriodicBackupSettings({ frequency, retainCount, targetDir, passphrase });
        opts.repo.appendAuditLog(actor.id, 'BACKUP_SCHEDULE_UPDATED', {
          frequency: updated.frequency,
          retainCount: updated.retainCount,
          targetDir: updated.targetDir,
          passphraseUpdated: Boolean(passphrase),
        });
        sendJson(res, 200, { ok: true, periodicSettings: updated });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backups/pick-folder') {
        if (!requireSupervisor(req, res, 'POST /api/backups/pick-folder')) return;
        if (!opts.onPickBackupFolder) {
          sendJson(res, 400, { error: 'Folder picker is not available on this server.' });
          return;
        }
        const body = await readJson(req);
        const currentPath = typeof body.currentPath === 'string' ? body.currentPath.trim() : undefined;
        const selected = await opts.onPickBackupFolder(currentPath);
        sendJson(res, 200, { canceled: !selected, path: selected });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backups/export') {
        const actor = requireSupervisor(req, res, 'POST /api/backups/export');
        if (!actor) return;
        const body = await readJson(req);
        const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
        const { fileName, buffer } = createEncryptedSqliteBackupBuffer(opts.db, passphrase);
        opts.repo.appendAuditLog(actor.id, 'BACKUP_EXPORTED', { fileName, sizeBytes: buffer.length, encrypted: true });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Content-Length': String(buffer.length),
          'X-Backup-Filename': fileName,
          'Cache-Control': 'no-store',
        });
        res.end(buffer);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backups/restore-upload') {
        const actor = requireSupervisor(req, res, 'POST /api/backups/restore-upload');
        if (!actor) return;
        if (!opts.dbPath) {
          sendJson(res, 400, { error: 'Backup restore is not configured on this server.' });
          return;
        }
        const body = await readJson(req, 64 * 1024 * 1024);
        const fileName = typeof body.fileName === 'string' ? path.basename(body.fileName.trim()) : 'uploaded.wooposbak';
        const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
        const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
        if (!dataBase64 || !passphrase) {
          throw new RangeError('Encrypted backup file and passphrase are required.');
        }
        const encryptedPayload = Buffer.from(dataBase64, 'base64');
        const plainSqlite = decryptSqliteBackupBuffer(encryptedPayload, passphrase);
        const tmpRestorePath = path.join(os.tmpdir(), `woopos-restore-${crypto.randomUUID()}.sqlite`);
        try {
          fs.writeFileSync(tmpRestorePath, plainSqlite);
          const checkDb = new DatabaseSync(tmpRestorePath, { readOnly: true });
          let integrityOk = false;
          try {
            const row = checkDb.prepare('PRAGMA integrity_check(1)').get() as { integrity_check?: string } | undefined;
            integrityOk = row?.integrity_check === 'ok';
          } finally {
            checkDb.close();
          }
          if (!integrityOk) {
            sendJson(res, 400, { error: 'Decrypted backup failed integrity check and cannot be restored.' });
            return;
          }
          fs.copyFileSync(tmpRestorePath, `${opts.dbPath}.pending-restore`);
        } finally {
          try {
            if (fs.existsSync(tmpRestorePath)) fs.unlinkSync(tmpRestorePath);
          } catch {
            // ignore cleanup error
          }
        }
        opts.repo.appendAuditLog(actor.id, 'BACKUP_RESTORE_STAGED', { fileName, encrypted: true });
        sendJson(res, 200, { ok: true, fileName, restartRequired: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/hardware/settings') {
        if (!requireSupervisor(req, res, 'POST /api/hardware/settings')) return;
        const body = await readJson(req);
        opts.updatePrinterSettings(body as Partial<PrinterSettings>);
        sendJson(res, 200, opts.getPrinterSettings());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/hardware/test') {
        const actor = requireSupervisor(req, res, 'POST /api/hardware/test');
        if (!actor) return;
        const body = await readJson(req);
        await opts.controller.runHardwareTest(body.action as HardwareTestAction, actor.id);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync/settings') {
        const actor = requireSupervisor(req, res, 'POST /api/sync/settings');
        if (!actor) return;
        const body = await readJson(req);
        const autoSyncEnabled = body.autoSyncEnabled !== false;
        const outboxIntervalSec = Math.round(Number(body.outboxIntervalSec ?? 30));
        const catalogueIntervalMin = Math.round(Number(body.catalogueIntervalMin ?? 5));
        if (!Number.isInteger(outboxIntervalSec) || outboxIntervalSec < 10 || outboxIntervalSec > 3600) {
          throw new RangeError('Outbox sync interval must be between 10 and 3600 seconds.');
        }
        if (!Number.isInteger(catalogueIntervalMin) || catalogueIntervalMin < 1 || catalogueIntervalMin > 1440) {
          throw new RangeError('Catalogue sync interval must be between 1 and 1440 minutes.');
        }

        opts.repo.setSetting('auto_sync_enabled', String(autoSyncEnabled));
        opts.repo.setSetting('outbox_interval_sec', String(outboxIntervalSec));
        opts.repo.setSetting('catalogue_interval_min', String(catalogueIntervalMin));
        if (body.cashierPaidOutLimitMinor !== undefined) {
          const limitMinor = Math.round(Number(body.cashierPaidOutLimitMinor));
          if (!Number.isInteger(limitMinor) || limitMinor < 0) {
            throw new RangeError('Cashier cash-out limit must be 0 or greater.');
          }
          opts.repo.setSetting('cashier_paid_out_limit_minor', String(limitMinor));
        }
        if (body.cashierDiscountLimitMinor !== undefined) {
          const discountLimitMinor = Math.round(Number(body.cashierDiscountLimitMinor));
          if (!Number.isInteger(discountLimitMinor) || discountLimitMinor < 0) {
            throw new RangeError('Cashier discount limit must be 0 or greater.');
          }
          opts.repo.setSetting('cashier_discount_limit_minor', String(discountLimitMinor));
        }

        const nextShopName = typeof body.shopName === 'string' ? body.shopName.trim() : '';
        const nextShopTin = typeof body.shopTin === 'string' ? body.shopTin.trim() : '';
        if (nextShopName || nextShopTin) {
          opts.updatePrinterSettings({
            ...(nextShopName ? { shopName: nextShopName } : {}),
            ...(nextShopTin ? { shopTin: nextShopTin } : {}),
          });
        }

        opts.repo.appendAuditLog(actor.id, 'SYNC_SETTINGS_UPDATED', {
          autoSyncEnabled,
          outboxIntervalSec,
          catalogueIntervalMin,
        });

        const updatedPrinter = opts.getPrinterSettings();
        sendJson(res, 200, {
          syncSettings: { autoSyncEnabled, outboxIntervalSec, catalogueIntervalMin },
          shopSettings: {
            shopName: updatedPrinter.shopName,
            shopTin: updatedPrinter.shopTin ?? '',
            cashierPaidOutLimitMinor: Number(opts.repo.getSetting('cashier_paid_out_limit_minor') ?? 5000),
          },
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync/connection') {
        const actor = requireSupervisor(req, res, 'POST /api/sync/connection');
        if (!actor) return;
        const body = await readJson(req);
        const wpUrl = typeof body.wpUrl === 'string' ? body.wpUrl.trim() : '';
        if (!wpUrl) {
          throw new RangeError('Store WordPress URL is required.');
        }
        let parsed: URL;
        try {
          parsed = new URL(wpUrl);
        } catch {
          throw new RangeError('Invalid WordPress URL format.');
        }
        const isLocal =
          parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal && process.env.WOOPOS_ENV !== 'production')) {
          throw new RangeError('Remote WordPress URL must use https:// (plain http:// is only allowed on localhost in development).');
        }
        const hmacSecret = typeof body.hmacSecret === 'string' && body.hmacSecret.trim() ? body.hmacSecret.trim() : undefined;
        opts.updateConnectorSettings?.({ wpUrl: wpUrl.replace(/\/+$/, ''), hmacSecret });
        opts.repo.appendAuditLog(actor.id, 'CONNECTOR_SETTINGS_UPDATED', {
          wpUrl: wpUrl.replace(/\/+$/, ''),
          secretUpdated: Boolean(hmacSecret),
        });
        sendJson(res, 200, {
          connectorSettings: opts.getConnectorSettings
            ? opts.getConnectorSettings()
            : { wpUrl: wpUrl.replace(/\/+$/, ''), hasHmacSecret: Boolean(hmacSecret || opts.terminalSecret) },
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/gra/settings') {
        const actor = requireSupervisor(req, res, 'POST /api/gra/settings');
        if (!actor) return;
        const body = await readJson(req);
        const graUrl = typeof body.graUrl === 'string' ? body.graUrl.trim() : '';
        if (!graUrl) {
          throw new RangeError('GRA E-VAT Endpoint URL is required.');
        }
        let parsed: URL;
        try {
          parsed = new URL(graUrl);
        } catch {
          throw new RangeError('Invalid GRA E-VAT URL format.');
        }
        const isLocal =
          parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal && process.env.WOOPOS_ENV !== 'production')) {
          throw new RangeError('Remote GRA E-VAT URL must use https:// (plain http:// is only allowed on localhost in development).');
        }
        const graKey = typeof body.graKey === 'string' && body.graKey.trim() ? body.graKey.trim() : undefined;
        const normalizedUrl = graUrl.replace(/\/+$/, '');
        opts.updateGraSettings?.({ graUrl: normalizedUrl, graKey });
        opts.repo.appendAuditLog(actor.id, 'GRA_SETTINGS_UPDATED', {
          graUrl: normalizedUrl,
          keyUpdated: Boolean(graKey),
        });
        sendJson(res, 200, {
          graSettings: opts.getGraSettings
            ? opts.getGraSettings()
            : { graUrl: normalizedUrl, hasGraKey: Boolean(graKey) },
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync/test') {
        const actor = requireSupervisor(req, res, 'POST /api/sync/test');
        if (!actor) return;
        if (!opts.onTestConnection) {
          sendJson(res, 400, { ok: false, error: 'Connector is not configured.' });
          return;
        }
        const body = await readJson(req);
        const wpUrl = typeof body.wpUrl === 'string' && body.wpUrl.trim() ? body.wpUrl.trim().replace(/\/+$/, '') : undefined;
        if (wpUrl) {
          let parsed: URL;
          try {
            parsed = new URL(wpUrl);
          } catch {
            throw new RangeError('Invalid WordPress URL format.');
          }
          const isLocal =
            parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
          if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal && process.env.WOOPOS_ENV !== 'production')) {
            throw new RangeError('Remote WordPress URL must use https:// (plain http:// is only allowed on localhost in development).');
          }
        }
        const hmacSecret = typeof body.hmacSecret === 'string' && body.hmacSecret.trim() ? body.hmacSecret.trim() : undefined;
        const result = await opts.onTestConnection({ wpUrl, hmacSecret });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync/retry-quarantined') {
        const actor = requireSupervisor(req, res, 'POST /api/sync/retry-quarantined');
        if (!actor) return;
        const nowIso = new Date().toISOString();
        const upd = opts.db
          .prepare(
            `UPDATE outbox_events
             SET status = 'PENDING', attempts = 0, next_attempt_at = ?, locked_until = NULL
             WHERE status = 'QUARANTINED' AND event_type IN ('ORDER_CREATE', 'SHIFT_SYNC', 'AUDIT_SYNC', 'CASHIER_SYNC')`,
          )
          .run(nowIso);
        const requeued = Number(upd.changes ?? 0);
        if (requeued > 0) {
          opts.repo.appendAuditLog(actor.id, 'OUTBOX_QUARANTINED_REQUEUED', { requeued });
        }
        const syncRes = opts.onSyncNow ? await opts.onSyncNow() : { synced: 0 };
        sendJson(res, 200, { requeued, ...syncRes });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync') {
        if (!requireCashier(req, res)) return;
        const result = opts.onSyncNow ? await opts.onSyncNow() : { synced: 0 };
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof HttpClientError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      if (err instanceof ConnectorHttpError) {
        logger.error(`${req.method ?? 'HTTP'} ${pathname}`, err);
        sendJson(res, 502, { error: err.message });
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: 'Invalid JSON request body.' });
        return;
      }
      if (err instanceof RangeError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      if (
        err instanceof Error &&
        /^(Insufficient cash tender|Insufficient local stock|Cannot complete sale|Active open shift|Shift |Product .* not (found|sellable)|Terminal .* already has an open shift)/.test(
          err.message,
        )
      ) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      logger.error(`${req.method ?? 'HTTP'} ${pathname}`, err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  });
}

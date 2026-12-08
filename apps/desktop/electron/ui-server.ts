import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SqlitePosRepository } from '../local-db/sqlite-repository.js';
import type { HardwareTestAction, PosController } from './ipc/pos-controller.js';
import type { PrinterSettings } from './printing/escpos-receipt.js';
import { deriveOfflinePinVerifier, type OfflineAuthService } from './security/offline-auth.js';

export interface UiServerOptions {
  db: DatabaseSync;
  repo: SqlitePosRepository;
  controller: PosController;
  authService?: OfflineAuthService;
  terminalSecret?: string;
  uiDir: string;
  getPrinterSettings: () => PrinterSettings;
  updatePrinterSettings: (next: Partial<PrinterSettings>) => void;
  onSyncNow?: () => Promise<{ synced: number }>;
}

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk: Buffer | string) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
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

function isAllowedHost(req: http.IncomingMessage): boolean {
  const host = (req.headers.host ?? '').toLowerCase();
  if (!host) return true;
  return host.startsWith('127.0.0.1:') || host.startsWith('localhost:') || host === '127.0.0.1' || host === 'localhost';
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function createPosUiServer(opts: UiServerOptions): http.Server {
  let activeShiftId: string | null = null;
  const terminalId = 'till-1';
  let activeCashier: { id: string; name: string; role: string } | null = null;

  const requireCashier = (res: http.ServerResponse): { id: string; name: string; role: string } | null => {
    if (!activeCashier) {
      sendJson(res, 401, { error: 'Cashier authentication required.' });
      return null;
    }
    return activeCashier;
  };

  const requireSupervisor = (
    res: http.ServerResponse,
    action: string,
  ): { id: string; name: string; role: string } | null => {
    const actor = requireCashier(res);
    if (!actor) return null;
    if (actor.role !== 'supervisor' && actor.role !== 'admin') {
      opts.repo.appendAuditLog(actor.id, 'AUTHORIZATION_DENIED', { action, role: actor.role });
      sendJson(res, 403, { error: 'Supervisor or Admin role required.' });
      return null;
    }
    return actor;
  };

  return http.createServer(async (req, res) => {
    if (!isAllowedHost(req)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(path.join(opts.uiDir, 'index.html')));
        return;
      }
      if (req.method === 'GET' && pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(fs.readFileSync(path.join(opts.uiDir, 'styles.css')));
        return;
      }
      if (req.method === 'GET' && pathname === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(path.join(opts.uiDir, 'app.js')));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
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

        if (!activeCashier) {
          sendJson(res, 200, {
            products: [],
            pendingOutbox: 0,
            pricesIncludeTax: true,
            activeShiftId: null,
            activeCashier: null,
            authRequired: true,
            cashiers: sanitizedCashiers,
          });
          return;
        }

        const products = opts.repo.searchProducts('', 200);
        const pendingOutbox = await opts.repo.getPendingOutboxCount();
        const pricesIncludeTax = opts.repo.getSetting('prices_include_tax') !== 'false';
        sendJson(res, 200, {
          products,
          pendingOutbox,
          pricesIncludeTax,
          activeShiftId,
          activeCashier,
          authRequired: true,
          cashiers: sanitizedCashiers,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        if (!opts.authService) {
          sendJson(res, 200, { ok: true, cashier: activeCashier });
          return;
        }
        const body = await readJson(req);
        const result = opts.authService.authenticateOffline(
          String(body.cashierId ?? ''),
          String(body.pin ?? ''),
          Boolean(activeShiftId),
        );
        if (!result.ok || !result.cashier) {
          sendJson(res, 401, result);
          return;
        }
        activeCashier = result.cashier;
        opts.repo.appendAuditLog(activeCashier.id, 'CASHIER_LOGIN', { terminalId });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        if (activeCashier) {
          opts.repo.appendAuditLog(activeCashier.id, 'CASHIER_LOCK', { terminalId });
        }
        activeCashier = opts.authService ? null : activeCashier;
        sendJson(res, 200, { ok: true });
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
        if (!requireSupervisor(res, 'GET /api/users')) return;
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
        const actor = requireSupervisor(res, 'POST /api/users');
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
        opts.repo.appendAuditLog(actor.id, 'CASHIER_CREATED', { id, surname, othernames, phone, role });
        sendJson(res, 201, { id, name, surname, othernames, phone, role, status: 'active' });
        return;
      }

      const userStatusMatch = pathname.match(/^\/api\/users\/([^/]+)\/status$/);
      if (req.method === 'POST' && userStatusMatch) {
        const actor = requireSupervisor(res, 'POST /api/users/:id/status');
        if (!actor) return;
        const targetId = userStatusMatch[1];
        const body = await readJson(req);
        const status = body.status === 'revoked' ? 'revoked' : 'active';
        opts.db
          .prepare('UPDATE cached_cashiers SET status = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?')
          .run(status, targetId);
        opts.repo.appendAuditLog(actor.id, 'CASHIER_STATUS_CHANGED', { targetId, status });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sales') {
        if (!requireCashier(res)) return;
        sendJson(res, 200, { sales: opts.repo.listSales() });
        return;
      }

      const saleDetailMatch = pathname.match(/^\/api\/sales\/([^/]+)$/);
      if (req.method === 'GET' && saleDetailMatch) {
        if (!requireCashier(res)) return;
        const sale = opts.repo.listSales().find((s) => s.id === saleDetailMatch[1]);
        if (!sale) {
          sendJson(res, 404, { error: 'Sale not found' });
          return;
        }
        const itemRows = opts.db
          .prepare('SELECT * FROM local_sale_items WHERE sale_id = ?')
          .all(sale.id) as Array<Record<string, unknown>>;
        const payment = opts.db
          .prepare('SELECT received_minor, change_minor FROM local_payments WHERE sale_id = ? LIMIT 1')
          .get(sale.id) as { received_minor: number; change_minor: number } | undefined;

        sendJson(res, 200, {
          sale,
          items: itemRows.map((r) => ({
            name: String(r.name_snapshot),
            sku: String(r.sku_snapshot),
            quantity: Number(r.quantity),
            unitPriceMinor: Number(r.unit_price_minor),
            lineTotalMinor: Number(r.line_total_minor),
          })),
          receivedMinor: payment?.received_minor ?? sale.totalMinor,
          changeMinor: payment?.change_minor ?? 0,
          printerSettings: opts.getPrinterSettings(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sales') {
        if (!activeCashier) {
          sendJson(res, 401, { error: 'Cashier login required.' });
          return;
        }
        if (!activeShiftId) {
          sendJson(res, 400, { error: 'Open a shift before completing a sale.' });
          return;
        }
        const body = await readJson(req);
        const pricesIncludeTax = opts.repo.getSetting('prices_include_tax') !== 'false';
        const result = await opts.controller.completeCashSale({
          terminalId,
          cashierId: activeCashier.id,
          shiftId: activeShiftId,
          pricesIncludeTax,
          items: body.items as never,
          receivedMinor: Number(body.receivedMinor ?? 0),
          buyerName: body.buyerName ? String(body.buyerName) : undefined,
          buyerTin: body.buyerTin ? String(body.buyerTin) : undefined,
        });
        sendJson(res, 201, result);
        return;
      }

      const reprintMatch = pathname.match(/^\/api\/sales\/([^/]+)\/reprint$/);
      if (req.method === 'POST' && reprintMatch) {
        const actor = requireCashier(res);
        if (!actor) return;
        await opts.controller.reprintReceipt(reprintMatch[1], actor.id);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shifts/open') {
        const actor = requireCashier(res);
        if (!actor) return;
        const body = await readJson(req);
        activeShiftId = opts.controller.openShift(terminalId, actor.id, Number(body.openingFloatMinor ?? 0));
        sendJson(res, 201, { shiftId: activeShiftId });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/shifts/close') {
        const actor = requireCashier(res);
        if (!actor) return;
        if (!activeShiftId) {
          sendJson(res, 400, { error: 'No active shift.' });
          return;
        }
        const body = await readJson(req);
        const z = opts.controller.closeShift(activeShiftId, actor.id, Number(body.closingCashMinor ?? 0));
        activeShiftId = null;
        sendJson(res, 200, z);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/hardware/settings') {
        if (!requireSupervisor(res, 'POST /api/hardware/settings')) return;
        const body = await readJson(req);
        opts.updatePrinterSettings(body as Partial<PrinterSettings>);
        sendJson(res, 200, opts.getPrinterSettings());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/hardware/test') {
        const actor = requireSupervisor(res, 'POST /api/hardware/test');
        if (!actor) return;
        const body = await readJson(req);
        await opts.controller.runHardwareTest(body.action as HardwareTestAction, actor.id);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sync') {
        if (!requireCashier(res)) return;
        const result = opts.onSyncNow ? await opts.onSyncNow() : { synced: 0 };
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal error' });
    }
  });
}

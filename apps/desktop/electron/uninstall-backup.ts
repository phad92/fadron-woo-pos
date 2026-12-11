import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEncryptedSqliteBackupBuffer } from './security/sqlite-backup.js';

export interface UninstallBackupElectron {
  app: {
    getPath(name: 'userData' | 'desktop' | 'appData'): string;
    on(event: string, listener: (...args: unknown[]) => void): void;
    quit(): void;
  };
  BrowserWindow: new (opts: Record<string, unknown>) => {
    loadURL(url: string): Promise<void>;
    close(): void;
  };
  dialog: {
    showErrorBox(title: string, content: string): void;
    showSaveDialog(opts: Record<string, unknown>): Promise<{ canceled: boolean; filePath?: string }>;
  };
}

export function findInstalledDatabasePath(userDataDir: string, appDataDir: string): string | null {
  const candidates = [
    path.join(userDataDir, 'woopos-local.sqlite'),
    path.join(appDataDir, '@woopos', 'desktop', 'woopos-local.sqlite'),
    path.join(appDataDir, 'Fadron WooPOS', 'woopos-local.sqlite'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>WooPOS — Pre-Uninstall Backup</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, sans-serif; }
    body { margin: 0; padding: 20px; background: #0f172a; color: #e2e8f0; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0 0 16px; font-size: 13px; color: #94a3b8; line-height: 1.45; }
    label { display: grid; gap: 6px; margin-bottom: 12px; font-size: 13px; color: #cbd5e1; }
    input { padding: 9px 11px; border-radius: 7px; border: 1px solid #334155; background: #020617; color: #f8fafc; font-size: 14px; }
    .err { min-height: 18px; margin-bottom: 10px; font-size: 12px; color: #f87171; }
    .actions { display: flex; justify-content: flex-end; gap: 8px; }
    button { padding: 9px 14px; border-radius: 7px; border: 1px solid #334155; cursor: pointer; font-size: 13px; font-weight: 600; }
    .btn-ghost { background: transparent; color: #cbd5e1; }
    .btn-primary { background: #10b981; border-color: #10b981; color: #022c22; }
  </style>
</head>
<body>
  <h1>Create Restorable Backup</h1>
  <p>Your WooPOS database will be encrypted (AES-256-GCM) as a <code>.wooposbak</code> file. You can restore it later from <strong>Settings &rarr; Backups &amp; Integrity</strong>.</p>
  <form id="bk-form">
    <label>Encryption Passphrase (min 8 characters)
      <input id="p1" type="password" minlength="8" required autofocus />
    </label>
    <label>Confirm Passphrase
      <input id="p2" type="password" minlength="8" required />
    </label>
    <div id="err" class="err"></div>
    <div class="actions">
      <button type="button" id="skip-btn" class="btn-ghost">Skip</button>
      <button type="submit" class="btn-primary">Save Encrypted Backup</button>
    </div>
  </form>
  <script src="/uninstall-backup.js"></script>
</body>
</html>`;

const PAGE_JS = `
document.getElementById('skip-btn').addEventListener('click', () => {
  fetch('/cancel', { method: 'POST' }).catch(() => {});
});
document.getElementById('bk-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('err');
  errEl.textContent = '';
  const p1 = document.getElementById('p1').value;
  const p2 = document.getElementById('p2').value;
  if (p1.length < 8) { errEl.textContent = 'Passphrase must be at least 8 characters.'; return; }
  if (p1 !== p2) { errEl.textContent = 'Passphrases do not match.'; return; }
  const res = await fetch('/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase: p1 }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { errEl.textContent = body.error || 'Backup failed.'; }
});
`;

export async function runUninstallBackupDialog(electronMod: UninstallBackupElectron): Promise<void> {
  const { app, BrowserWindow, dialog } = electronMod;
  const dbPath = findInstalledDatabasePath(app.getPath('userData'), app.getPath('appData'));
  if (!dbPath) {
    dialog.showErrorBox('WooPOS Backup', 'No local WooPOS database was found to back up.');
    app.quit();
    return;
  }

  let win: { loadURL(url: string): Promise<void>; close(): void } | null = null;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';",
      });
      res.end(PAGE_HTML);
      return;
    }
    if (req.method === 'GET' && req.url === '/uninstall-backup.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(PAGE_JS);
      return;
    }
    if (req.method === 'POST' && req.url === '/cancel') {
      res.writeHead(200);
      res.end('ok');
      server.close();
      app.quit();
      return;
    }
    if (req.method === 'POST' && req.url === '/save') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(raw || '{}') as { passphrase?: string };
          const passphrase = typeof parsed.passphrase === 'string' ? parsed.passphrase : '';
          const db = new DatabaseSync(dbPath, { readOnly: true });
          let exported: { fileName: string; buffer: Buffer };
          try {
            exported = createEncryptedSqliteBackupBuffer(db, passphrase);
          } finally {
            db.close();
          }
          const picked = await dialog.showSaveDialog({
            title: 'Save Encrypted WooPOS Backup',
            defaultPath: path.join(app.getPath('desktop'), exported.fileName),
            filters: [{ name: 'WooPOS Encrypted Backup', extensions: ['wooposbak'] }],
          });
          if (picked.canceled || !picked.filePath) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Save canceled. Choose a location or click Skip.' }));
            return;
          }
          fs.writeFileSync(picked.filePath, exported.buffer);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, filePath: picked.filePath }));
          server.close();
          win?.close();
          app.quit();
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Backup failed.' }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;

  win = new BrowserWindow({
    width: 480,
    height: 360,
    resizable: false,
    title: 'WooPOS — Pre-Uninstall Backup',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  app.on('window-all-closed', () => {
    server.close();
    app.quit();
  });

  await win.loadURL(`http://127.0.0.1:${port}/`);
}

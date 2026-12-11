import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runUninstallBackupDialog } from './uninstall-backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

interface ElectronAppLike {
  whenReady(): Promise<void>;
  getPath(name: 'userData' | 'logs' | 'appData' | 'desktop'): string;
  on(event: string, listener: (...args: unknown[]) => void): void;
  quit(): void;
}

interface BrowserWindowLike {
  loadURL(url: string): Promise<void>;
  close(): void;
  webContents: {
    on(event: string, listener: (event: { preventDefault(): void }, url: string) => void): void;
    setWindowOpenHandler(handler: () => { action: 'deny' }): void;
  };
}

interface ElectronModuleLike {
  app: ElectronAppLike;
  BrowserWindow: new (opts: Record<string, unknown>) => BrowserWindowLike;
  dialog: {
    showErrorBox(title: string, content: string): void;
    showSaveDialog(opts: Record<string, unknown>): Promise<{ canceled: boolean; filePath?: string }>;
  };
}

let electronRef: ElectronModuleLike | null = null;

async function bootElectronShell(): Promise<void> {
  let electronMod: ElectronModuleLike;
  try {
    electronMod = require('electron') as ElectronModuleLike;
  } catch {
    throw new Error(
      'Electron runtime is not installed. Run "pnpm --filter @woopos/desktop add -D electron" outside the sandbox to launch the desktop shell.',
    );
  }

  electronRef = electronMod;
  const { app, BrowserWindow } = electronMod;
  await app.whenReady();

  if (process.argv.includes('--uninstall-backup')) {
    await runUninstallBackupDialog(electronMod);
    return;
  }

  if (!process.env.WOOPOS_DB_PATH) {
    process.env.WOOPOS_DB_PATH = path.join(app.getPath('userData'), 'woopos-local.sqlite');
  }
  // Resolve runtime config automatically (first found wins):
  //   1. %APPDATA%\<app>\.env      — optional per-till override
  //   2. <install dir>\.env        — optional admin override
  //   3. resources\app.env         — bundled at package time (default)
  if (!process.env.WOOPOS_ENV_FILE) {
    const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
    const candidates = [
      path.join(app.getPath('userData'), '.env'),
      path.join(path.dirname(process.execPath), '.env'),
      ...(resourcesPath ? [path.join(resourcesPath, 'app.env')] : []),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    if (found) process.env.WOOPOS_ENV_FILE = found;
  }

  // Start the local 127.0.0.1 POS UI server in-process.
  await import('./start-ui.js');

  const port = Number(process.env.WOOPOS_UI_PORT ?? 4173);
  const targetOrigin = `http://127.0.0.1:${port}`;

  const win = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    title: 'WooPOS — Retail Terminal',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    try {
      if (new URL(url).origin !== targetOrigin) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });

  await win.loadURL(targetOrigin);

  app.on('window-all-closed', () => {
    app.quit();
  });
}

bootElectronShell().catch((err) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  console.error('Failed to launch WooPOS Electron shell:', err);
  const dbPath = process.env.WOOPOS_DB_PATH;
  const dataDir = dbPath ? path.dirname(dbPath) : null;
  if (dataDir) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.appendFileSync(path.join(dataDir, 'startup-error.log'), `[${new Date().toISOString()}] ${message}\n`);
    } catch {
      // ignore log write failure
    }
  }
  try {
    electronRef?.dialog.showErrorBox(
      'WooPOS failed to start',
      `${err instanceof Error ? err.message : String(err)}\n\n` +
        `Place a .env file (with WOOPOS_ENV, WOOPOS_WP_URL, WOOPOS_HMAC_SECRET, etc.) in one of:\n` +
        `  • ${dataDir ?? '%APPDATA%\\Fadron WooPOS'}\\.env\n` +
        `  • ${path.dirname(process.execPath)}\\.env\n\n` +
        (dataDir ? `Details logged to ${path.join(dataDir, 'startup-error.log')}` : ''),
    );
  } catch {
    // ignore dialog failure
  }
  process.exit(1);
});

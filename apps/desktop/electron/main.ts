import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

interface ElectronAppLike {
  whenReady(): Promise<void>;
  getPath(name: 'userData' | 'logs' | 'appData'): string;
  on(event: string, listener: (...args: unknown[]) => void): void;
  quit(): void;
}

interface BrowserWindowLike {
  loadURL(url: string): Promise<void>;
  webContents: {
    on(event: string, listener: (event: { preventDefault(): void }, url: string) => void): void;
    setWindowOpenHandler(handler: () => { action: 'deny' }): void;
  };
}

interface ElectronModuleLike {
  app: ElectronAppLike;
  BrowserWindow: new (opts: Record<string, unknown>) => BrowserWindowLike;
}

async function bootElectronShell(): Promise<void> {
  let electronMod: ElectronModuleLike;
  try {
    electronMod = require('electron') as ElectronModuleLike;
  } catch {
    throw new Error(
      'Electron runtime is not installed. Run "pnpm --filter @woopos/desktop add -D electron" outside the sandbox to launch the desktop shell.',
    );
  }

  const { app, BrowserWindow } = electronMod;
  await app.whenReady();

  if (!process.env.WOOPOS_DB_PATH) {
    process.env.WOOPOS_DB_PATH = path.join(app.getPath('userData'), 'woopos-local.sqlite');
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
  console.error('Failed to launch WooPOS Electron shell:', err);
  process.exit(1);
});

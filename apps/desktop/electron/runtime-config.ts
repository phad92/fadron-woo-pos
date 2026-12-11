import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  ElectronSafeStorageProtector,
  InMemoryTestProtector,
  WindowsDpapiProtector,
  type ElectronSafeStorageLike,
  type SecretProtector,
} from './security/dpapi.js';
import { MemoryPrinterTransport, WindowsSpoolerTransport, type RawPrinterTransport } from './printing/windows-spooler.js';
import { HttpGraEvatClient, StubGraEvatClient, UnconfiguredGraEvatClient, type GraEvatClient } from './sync/gra-evat.js';

export type RuntimeEnvironment = 'development' | 'production';

export interface ResolvedRuntimeConfig {
  env: RuntimeEnvironment;
  port: number;
  terminalId: string;
  wpUrl: string | null;
  hmacSecret: string;
  graUrl: string | null;
  graKey: string | null;
  printerName: string;
  shopName: string;
  shopTin: string | null;
  allowDemoSeeding: boolean;
}

function isLocalhostHttp(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1');
  } catch {
    return false;
  }
}

export function loadEnvFiles(candidatePaths: string[], targetEnv: NodeJS.ProcessEnv = process.env): string | null {
  for (const filePath of candidatePaths) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!key || targetEnv[key] !== undefined) continue;
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        // Strip inline comments on unquoted values: KEY=value # comment
        val = val.replace(/\s+#.*$/, '').trim();
      }
      targetEnv[key] = val;
    }
    return filePath;
  }
  return null;
}

/**
 * Resolves and validates runtime configuration.
 * Fails closed if WOOPOS_ENV is missing or unrecognized.
 * In production mode (`WOOPOS_ENV=production`), fails closed if any required secret,
 * HTTPS WordPress URL, GRA E-VAT endpoint/key, merchant TIN, or Windows printer name is missing.
 */
export function resolveRuntimeConfig(env: NodeJS.ProcessEnv): ResolvedRuntimeConfig {
  const rawEnv = env.WOOPOS_ENV?.trim();
  if (rawEnv !== 'production' && rawEnv !== 'development') {
    throw new Error(
      `Startup aborted: WOOPOS_ENV must be explicitly set to 'production' or 'development' (got '${rawEnv ?? ''}')`,
    );
  }
  const mode: RuntimeEnvironment = rawEnv;
  const port = Number(env.WOOPOS_UI_PORT ?? 4173);
  const terminalId = (env.WOOPOS_TERMINAL_ID ?? 'till-1').trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/i.test(terminalId)) {
    throw new Error(`Invalid WOOPOS_TERMINAL_ID "${terminalId}": must be 2-32 alphanumeric/dash/underscore characters`);
  }

  if (mode === 'production') {
    const missing: string[] = [];
    if (!env.WOOPOS_WP_URL?.trim()) missing.push('WOOPOS_WP_URL');
    if (!env.WOOPOS_HMAC_SECRET?.trim()) missing.push('WOOPOS_HMAC_SECRET');
    if (!env.WOOPOS_PRINTER_NAME?.trim()) missing.push('WOOPOS_PRINTER_NAME');
    if (!env.WOOPOS_SHOP_TIN?.trim()) missing.push('WOOPOS_SHOP_TIN');

    if (missing.length > 0) {
      throw new Error(
        `Production startup aborted: missing required environment variables: ${missing.join(', ')}`,
      );
    }

    const wpUrl = env.WOOPOS_WP_URL!.trim();
    if (!wpUrl.startsWith('https://')) {
      throw new Error('Production startup aborted: WOOPOS_WP_URL must use https://');
    }
    const graUrl = env.WOOPOS_GRA_URL?.trim() || null;
    if (graUrl && !graUrl.startsWith('https://')) {
      throw new Error('Production startup aborted: WOOPOS_GRA_URL must use https://');
    }
    const shopTin = env.WOOPOS_SHOP_TIN!.trim();
    if (!/^[A-Z0-9-]{6,20}$/i.test(shopTin)) {
      throw new Error('Production startup aborted: WOOPOS_SHOP_TIN has invalid format');
    }

    return {
      env: 'production',
      port,
      terminalId,
      wpUrl,
      hmacSecret: env.WOOPOS_HMAC_SECRET!.trim(),
      graUrl,
      graKey: env.WOOPOS_GRA_KEY?.trim() || null,
      printerName: env.WOOPOS_PRINTER_NAME!.trim(),
      shopName: env.WOOPOS_SHOP_NAME?.trim() || 'WooPOS Merchant',
      shopTin,
      allowDemoSeeding: false,
    };
  }

  const devWpUrl = env.WOOPOS_WP_URL?.trim() || null;
  if (devWpUrl && !devWpUrl.startsWith('https://') && !isLocalhostHttp(devWpUrl)) {
    throw new Error('Development startup aborted: remote WOOPOS_WP_URL must use https:// (plain http:// is only allowed for localhost/127.0.0.1)');
  }

  return {
    env: 'development',
    port,
    terminalId,
    wpUrl: devWpUrl,
    hmacSecret: env.WOOPOS_HMAC_SECRET?.trim() || 'local-dev-terminal-secret',
    graUrl: env.WOOPOS_GRA_URL?.trim() || null,
    graKey: env.WOOPOS_GRA_KEY?.trim() || null,
    printerName: env.WOOPOS_PRINTER_NAME?.trim() || 'Generic / Text Only',
    shopName: env.WOOPOS_SHOP_NAME?.trim() || 'WooPOS Ghana (Dev)',
    shopTin: env.WOOPOS_SHOP_TIN?.trim() || null,
    allowDemoSeeding: env.WOOPOS_ALLOW_DEMO === '1',
  };
}

export function createRuntimeAdapters(cfg: ResolvedRuntimeConfig): {
  protector: SecretProtector;
  printer: RawPrinterTransport;
  graClient: GraEvatClient;
} {
  if (cfg.env === 'production') {
    let protector: SecretProtector | null = null;
    if (process.versions.electron) {
      try {
        const req = createRequire(import.meta.url);
        const electronMod = req('electron') as { safeStorage?: ElectronSafeStorageLike };
        if (electronMod.safeStorage?.isEncryptionAvailable()) {
          protector = new ElectronSafeStorageProtector(electronMod.safeStorage);
        }
      } catch {
        // Fall back to WindowsDpapiProtector if safeStorage cannot be loaded
      }
    }
    return {
      protector: protector ?? new WindowsDpapiProtector(),
      printer: new WindowsSpoolerTransport(),
      graClient:
        cfg.graUrl && cfg.graKey
          ? new HttpGraEvatClient(cfg.graUrl, cfg.graKey)
          : new UnconfiguredGraEvatClient(),
    };
  }

  return {
    protector: new InMemoryTestProtector(),
    printer: new MemoryPrinterTransport(),
    graClient:
      cfg.graUrl && cfg.graKey
        ? new HttpGraEvatClient(cfg.graUrl, cfg.graKey)
        : new StubGraEvatClient(false),
  };
}

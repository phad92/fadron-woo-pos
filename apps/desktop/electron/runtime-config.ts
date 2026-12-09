import { InMemoryTestProtector, WindowsDpapiProtector, type SecretProtector } from './security/dpapi.js';
import { MemoryPrinterTransport, WindowsSpoolerTransport, type RawPrinterTransport } from './printing/windows-spooler.js';
import { HttpGraEvatClient, StubGraEvatClient, type GraEvatClient } from './sync/gra-evat.js';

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
  allowDemoSeeding: boolean;
}

/**
 * Resolves and validates runtime configuration.
 * In production mode (`WOOPOS_ENV=production`), fails closed if any required secret,
 * WordPress URL, GRA E-VAT endpoint/key, or Windows printer name is missing.
 */
export function resolveRuntimeConfig(env: NodeJS.ProcessEnv): ResolvedRuntimeConfig {
  const mode: RuntimeEnvironment = env.WOOPOS_ENV === 'production' ? 'production' : 'development';
  const port = Number(env.WOOPOS_UI_PORT ?? 4173);
  const terminalId = (env.WOOPOS_TERMINAL_ID ?? 'till-1').trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/i.test(terminalId)) {
    throw new Error(`Invalid WOOPOS_TERMINAL_ID "${terminalId}": must be 2-32 alphanumeric/dash/underscore characters`);
  }

  if (mode === 'production') {
    const missing: string[] = [];
    if (!env.WOOPOS_WP_URL?.trim()) missing.push('WOOPOS_WP_URL');
    if (!env.WOOPOS_HMAC_SECRET?.trim()) missing.push('WOOPOS_HMAC_SECRET');
    if (!env.WOOPOS_GRA_URL?.trim()) missing.push('WOOPOS_GRA_URL');
    if (!env.WOOPOS_GRA_KEY?.trim()) missing.push('WOOPOS_GRA_KEY');
    if (!env.WOOPOS_PRINTER_NAME?.trim()) missing.push('WOOPOS_PRINTER_NAME');

    if (missing.length > 0) {
      throw new Error(
        `Production startup aborted: missing required environment variables: ${missing.join(', ')}`,
      );
    }

    return {
      env: 'production',
      port,
      terminalId,
      wpUrl: env.WOOPOS_WP_URL!.trim(),
      hmacSecret: env.WOOPOS_HMAC_SECRET!.trim(),
      graUrl: env.WOOPOS_GRA_URL!.trim(),
      graKey: env.WOOPOS_GRA_KEY!.trim(),
      printerName: env.WOOPOS_PRINTER_NAME!.trim(),
      allowDemoSeeding: false,
    };
  }

  return {
    env: 'development',
    port,
    terminalId,
    wpUrl: env.WOOPOS_WP_URL?.trim() || null,
    hmacSecret: env.WOOPOS_HMAC_SECRET?.trim() || 'local-dev-terminal-secret',
    graUrl: env.WOOPOS_GRA_URL?.trim() || null,
    graKey: env.WOOPOS_GRA_KEY?.trim() || null,
    printerName: env.WOOPOS_PRINTER_NAME?.trim() || 'Generic / Text Only',
    allowDemoSeeding: true,
  };
}

export function createRuntimeAdapters(cfg: ResolvedRuntimeConfig): {
  protector: SecretProtector;
  printer: RawPrinterTransport;
  graClient: GraEvatClient;
} {
  if (cfg.env === 'production') {
    return {
      protector: new WindowsDpapiProtector(),
      printer: new WindowsSpoolerTransport(),
      graClient: new HttpGraEvatClient(cfg.graUrl!, cfg.graKey!),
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

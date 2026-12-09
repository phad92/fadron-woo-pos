import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface PosLogger {
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
  error(event: string, err?: unknown, meta?: Record<string, unknown>): void;
  readonly logDir: string;
  getLogFilePath(now?: Date): string;
}

const REDACTED_KEYS = new Set(['pin', 'supervisorPin', 'hmacSecret', 'graKey', 'password', 'token', 'csrfToken']);

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    out[k] = REDACTED_KEYS.has(k) ? '[REDACTED]' : v;
  }
  return out;
}

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function createPosLogger(logDir = path.join(process.cwd(), 'logs')): PosLogger {
  const getLogFilePath = (now: Date = new Date()): string =>
    path.join(logDir, `woopos-${formatLocalDate(now)}.log`);

  const write = (level: LogLevel, event: string, meta?: Record<string, unknown>): void => {
    const now = new Date();
    const safeMeta = sanitizeMeta(meta);
    const line = `[${now.toISOString()}] [${level}] ${event}${safeMeta ? ` ${JSON.stringify(safeMeta)}` : ''}`;
    if (level === 'ERROR') console.error(line);
    else if (level === 'WARN') console.warn(line);
    else console.log(line);

    try {
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(getLogFilePath(now), `${line}\n`, 'utf8');
    } catch {
      // Best-effort file logging
    }
  };

  return {
    logDir,
    getLogFilePath,
    info: (event, meta) => write('INFO', event, meta),
    warn: (event, meta) => write('WARN', event, meta),
    error: (event, err, meta) =>
      write('ERROR', event, {
        ...meta,
        error: err instanceof Error ? err.stack || err.message : err ? String(err) : undefined,
      }),
  };
}

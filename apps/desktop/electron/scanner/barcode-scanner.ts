export interface BarcodeScannedEvent {
  barcode: string;
  source: 'keyboard-wedge' | 'usb-com' | 'hid-pos';
  scannedAt: string;
}

export interface KeyboardWedgeOptions {
  /** Maximum milliseconds between consecutive keystrokes in a scanner burst (default 25ms). */
  maxInterKeyMs?: number;
  /** Minimum barcode length to accept as a valid scan (default 4). */
  minLength?: number;
  /** Optional prefix character(s) configured on the scanner to strip. */
  prefix?: string;
  /** Suffix key that terminates a scan (default 'Enter'). */
  suffixKey?: string;
}

/**
 * Brand-agnostic keyboard-wedge barcode interceptor.
 * Distinguishes rapid scanner keystroke bursts (<25ms) from human typing.
 */
export class KeyboardWedgeInterceptor {
  private readonly maxInterKeyMs: number;
  private readonly minLength: number;
  private readonly prefix: string;
  private readonly suffixKey: string;

  private buffer = '';
  private lastKeyAtMs: number | null = null;
  private listeners: Array<(ev: BarcodeScannedEvent) => void> = [];

  constructor(options: KeyboardWedgeOptions = {}) {
    this.maxInterKeyMs = options.maxInterKeyMs ?? 25;
    this.minLength = options.minLength ?? 4;
    this.prefix = options.prefix ?? '';
    this.suffixKey = options.suffixKey ?? 'Enter';
  }

  onScan(listener: (ev: BarcodeScannedEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  /**
   * Feeds a keydown event from Electron's `before-input-event`.
   * Returns `true` if a complete barcode scan was emitted.
   */
  handleKey(key: string, nowMs: number = Date.now()): boolean {
    if (key === this.suffixKey) {
      const candidate = this.stripPrefix(this.buffer);
      const withinBurst =
        this.lastKeyAtMs !== null && nowMs - this.lastKeyAtMs <= this.maxInterKeyMs * 2;
      this.reset();

      if (withinBurst && candidate.length >= this.minLength) {
        const event: BarcodeScannedEvent = {
          barcode: candidate,
          source: 'keyboard-wedge',
          scannedAt: new Date(nowMs).toISOString(),
        };
        for (const listener of this.listeners) {
          listener(event);
        }
        return true;
      }
      return false;
    }

    if (key.length !== 1) {
      return false;
    }

    if (this.lastKeyAtMs !== null && nowMs - this.lastKeyAtMs > this.maxInterKeyMs) {
      this.buffer = '';
    }

    this.buffer += key;
    this.lastKeyAtMs = nowMs;
    return false;
  }

  reset(): void {
    this.buffer = '';
    this.lastKeyAtMs = null;
  }

  private stripPrefix(raw: string): string {
    if (this.prefix && raw.startsWith(this.prefix)) {
      return raw.slice(this.prefix.length);
    }
    return raw;
  }
}

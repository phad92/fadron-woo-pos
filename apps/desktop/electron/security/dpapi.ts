import { execFileSync } from 'node:child_process';

export interface SecretProtector {
  protect(plaintext: string): string;
  unprotect(ciphertext: string): string;
}

/**
 * Windows DPAPI secret protector using CurrentUser scope via .NET ProtectedData.
 * Protects terminal HMAC keys, GRA E-VAT keys, and monotonic clock state at rest.
 */
export class WindowsDpapiProtector implements SecretProtector {
  protect(plaintext: string): string {
    const b64Input = Buffer.from(plaintext, 'utf8').toString('base64');
    const script = [
      'Add-Type -AssemblyName System.Security;',
      `$bytes = [Convert]::FromBase64String('${b64Input}');`,
      '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '[Convert]::ToBase64String($enc)',
    ].join(' ');

    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
    }).trim();
  }

  unprotect(ciphertext: string): string {
    if (!/^[A-Za-z0-9+/=]+$/.test(ciphertext)) {
      throw new Error('Invalid DPAPI ciphertext format');
    }
    const script = [
      'Add-Type -AssemblyName System.Security;',
      `$bytes = [Convert]::FromBase64String('${ciphertext}');`,
      '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '[System.Text.Encoding]::UTF8.GetString($dec)',
    ].join(' ');

    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
    }).trim();
  }
}

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * Native Electron safeStorage protector (uses Windows DPAPI in-process without
 * spawning powershell.exe, avoiding AV behavioral detections).
 */
export class ElectronSafeStorageProtector implements SecretProtector {
  constructor(private readonly safeStorage: ElectronSafeStorageLike) {}

  protect(plaintext: string): string {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('OS-level safeStorage encryption is unavailable');
    }
    return `ss:${this.safeStorage.encryptString(plaintext).toString('base64')}`;
  }

  unprotect(ciphertext: string): string {
    if (!ciphertext.startsWith('ss:')) {
      throw new Error('Ciphertext is not an Electron safeStorage payload');
    }
    return this.safeStorage.decryptString(Buffer.from(ciphertext.slice(3), 'base64'));
  }
}

/**
 * Deterministic in-memory protector for unit tests (never use in production).
 */
export class InMemoryTestProtector implements SecretProtector {
  protect(plaintext: string): string {
    return Buffer.from(plaintext, 'utf8').toString('base64');
  }

  unprotect(ciphertext: string): string {
    const decoded = Buffer.from(ciphertext, 'base64').toString('utf8');
    // Reject binary DPAPI blobs (which contain NUL/control bytes or invalid UTF-8)
    // so switching from production (DPAPI) to development falls back cleanly to .env.
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFD]/.test(decoded)) {
      throw new Error('Ciphertext is not a valid development secret');
    }
    return decoded;
  }
}

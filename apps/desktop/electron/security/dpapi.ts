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

/**
 * Deterministic in-memory protector for unit tests (never use in production).
 */
export class InMemoryTestProtector implements SecretProtector {
  protect(plaintext: string): string {
    return Buffer.from(plaintext, 'utf8').toString('base64');
  }

  unprotect(ciphertext: string): string {
    return Buffer.from(ciphertext, 'base64').toString('utf8');
  }
}

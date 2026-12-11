import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface RawPrinterTransport {
  sendRaw(printerName: string, payload: Buffer): Promise<void>;
}

/**
 * Sends raw ESC/POS bytes directly to a Windows print queue via winspool.drv,
 * bypassing Chromium window.print() and working with vendor or "Generic / Text Only" drivers.
 */
export class WindowsSpoolerTransport implements RawPrinterTransport {
  async sendRaw(printerName: string, payload: Buffer): Promise<void> {
    const id = crypto.randomUUID();
    const binPath = path.join(os.tmpdir(), `woopos-print-${id}.bin`);
    const ps1Path = path.join(os.tmpdir(), `woopos-print-${id}.ps1`);
    const escapedPrinter = printerName.replace(/'/g, "''");
    const escapedBin = binPath.replace(/'/g, "''");

    const psScript = `
$code = @"
using System;
using System.IO;
using System.Runtime.InteropServices;
public class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]
  public class DOCINFOA {
    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
  }
  [DllImport("winspool.Drv", EntryPoint="OpenPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);
  [DllImport("winspool.Drv", SetLastError=true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);
  [DllImport("winspool.Drv", SetLastError=true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", SetLastError=true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", SetLastError=true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", SetLastError=true)]
  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);
  public static void Send(string printerName, string filePath) {
    byte[] bytes = File.ReadAllBytes(filePath);
    IntPtr hPrinter;
    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) throw new Exception("Could not open printer '" + printerName + "' (not installed or offline).");
    try {
      var di = new DOCINFOA { pDocName = "WooPOS Receipt", pDataType = "RAW" };
      if (!StartDocPrinter(hPrinter, 1, di)) throw new Exception("StartDocPrinter failed for '" + printerName + "'.");
      try {
        StartPagePrinter(hPrinter);
        IntPtr unmanaged = Marshal.AllocCoTaskMem(bytes.Length);
        try {
          Marshal.Copy(bytes, 0, unmanaged, bytes.Length);
          int written;
          if (!WritePrinter(hPrinter, unmanaged, bytes.Length, out written)) throw new Exception("WritePrinter failed.");
        } finally { Marshal.FreeCoTaskMem(unmanaged); }
        EndPagePrinter(hPrinter);
      } finally { EndDocPrinter(hPrinter); }
    } finally { ClosePrinter(hPrinter); }
  }
}
"@
Add-Type -TypeDefinition $code
[RawPrinter]::Send('${escapedPrinter}', '${escapedBin}')
`.trim();

    fs.writeFileSync(binPath, payload);
    fs.writeFileSync(ps1Path, psScript, 'utf8');
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1Path]);
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      const firstLine = stderr?.split(/\r?\n/).find((l) => l.trim().length > 0);
      throw new Error(firstLine || `Failed to print to "${printerName}". Check Hardware settings and printer connection.`);
    } finally {
      for (const f of [binPath, ps1Path]) {
        try {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        } catch {
          // ignore cleanup error
        }
      }
    }
  }
}

/**
 * In-memory printer transport for automated tests and hardware-free simulation.
 */
export class MemoryPrinterTransport implements RawPrinterTransport {
  public readonly jobs: Array<{ printerName: string; payload: Buffer }> = [];

  async sendRaw(printerName: string, payload: Buffer): Promise<void> {
    this.jobs.push({ printerName, payload });
  }
}

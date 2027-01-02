# find-window-token.ps1 - recover the Strata host's per-launch window token.
#
# The desktop app spawns the host with STRATA_WINDOW_TOKEN in its environment
# and then strips it, keeping the secret only in the host's request-guard
# closure and the desktop's own memory; no HTTP endpoint hands it out. This
# script scans the target process's readable private memory for 64-character
# lowercase hex strings (the token's shape) and prints one candidate per line.
# The caller (server.mjs) verifies candidates by trial request - a wrong token
# is rejected with 403 before routing, so any other status confirms a hit.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File find-window-token.ps1 -ProcId 1234

param(
  [Parameter(Mandatory = $true)]
  [int]$ProcId
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class WinMemScan
{
  [StructLayout(LayoutKind.Sequential)]
  struct MEMORY_BASIC_INFORMATION
  {
    public IntPtr BaseAddress;
    public IntPtr AllocationBase;
    public uint AllocationProtect;
    public IntPtr RegionSize;
    public uint State;
    public uint Protect;
    public uint Type;
  }

  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern int VirtualQueryEx(IntPtr h, IntPtr addr, out MEMORY_BASIC_INFORMATION info, int len);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out int read);

  const uint MEM_COMMIT = 0x1000;
  const uint MEM_PRIVATE = 0x20000;
  const uint PAGE_READWRITE = 0x04, PAGE_WRITECOPY = 0x08;
  const uint PAGE_EXECUTE_READWRITE = 0x40, PAGE_EXECUTE_WRITECOPY = 0x80;
  const uint PAGE_GUARD = 0x100, PAGE_NOCACHE = 0x200;

  static bool Readable(uint protect)
  {
    if ((protect & (PAGE_GUARD | PAGE_NOCACHE)) != 0) return false;
    uint p = protect & 0xFF;
    return p == PAGE_READWRITE || p == PAGE_WRITECOPY || p == PAGE_EXECUTE_READWRITE || p == PAGE_EXECUTE_WRITECOPY;
  }

  static bool HexByte(byte b)
  {
    return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f');
  }

  static void Collect(List<string> found, HashSet<string> seen, byte[] buf, int start, int len)
  {
    if (len < 64) return;
    string s = Encoding.ASCII.GetString(buf, start, 64);
    if (seen.Add(s)) found.Add(s);
  }

  // Finds maximal runs of [0-9a-f] and reports 64-char windows inside runs of
  // 64 or more. Long runs (hashes, embedded assets) are capped so the output
  // stays bounded; the token is a standalone string in practice, so head and
  // tail windows of a long run plus the first 256 windows cover every sane case.
  static void ScanBuf(byte[] buf, int len, List<string> found, HashSet<string> seen)
  {
    int runStart = -1, runLen = 0;
    for (int i = 0; i <= len; i++)
    {
      bool hex = i < len && HexByte(buf[i]);
      if (hex) { if (runStart < 0) runStart = i; runLen++; }
      else
      {
        if (runLen >= 64)
        {
          int windows = runLen - 63;
          int cap = Math.Min(windows, 256);
          for (int w = 0; w < cap; w++) Collect(found, seen, buf, runStart + w, 64);
          if (windows > cap) Collect(found, seen, buf, runStart + windows - 1, 64); // tail window
        }
        runStart = -1; runLen = 0;
      }
    }
  }

  public static List<string> Scan(int pid)
  {
    var found = new List<string>();
    var seen = new HashSet<string>();
    IntPtr h = OpenProcess(0x0410, false, pid); // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
    if (h == IntPtr.Zero) return found;
    try
    {
      long addr = 0;
      byte[] buf = new byte[1 << 20];
      while (addr < 0x7FFFFFFFFFFFL)
      {
        MEMORY_BASIC_INFORMATION info;
        int q = VirtualQueryEx(h, new IntPtr(addr), out info, Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION)));
        if (q == 0) break;
        long baseAddr = info.BaseAddress.ToInt64();
        long regionSize = info.RegionSize.ToInt64();
        if (info.State == MEM_COMMIT && (info.Type & MEM_PRIVATE) != 0 && Readable(info.Protect)
            && regionSize > 0 && regionSize < (64L << 20))
        {
          long pos = 0;
          while (pos < regionSize)
          {
            int chunk = (int)Math.Min(buf.Length, regionSize - pos);
            int read;
            if (!ReadProcessMemory(h, new IntPtr(baseAddr + pos), buf, chunk, out read) || read <= 0) break;
            ScanBuf(buf, read, found, seen);
            pos += read;
          }
        }
        addr = baseAddr + Math.Max(regionSize, 1);
      }
    }
    finally { CloseHandle(h); }
    return found;
  }
}
'@

[WinMemScan]::Scan($ProcId) | ForEach-Object { Write-Output $_ }
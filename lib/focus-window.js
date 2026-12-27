/* Best-effort foreground restore for the DSH main window, without Electron APIs.
 * The plugin host process is a child of the Electron main process, so its parent
 * PID owns the DSH window. Failure is deliberately silent and non-blocking. */
import { spawn } from 'node:child_process'
import { join } from 'node:path'

export function focusDshWindow(options = {}) {
  if (process.platform !== 'win32') return false
  const parent = Number.isInteger(options.parentPid) ? options.parentPid : process.ppid
  if (!Number.isInteger(parent) || parent <= 0) return false
  const psPath = options.psPath ?? join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class DshApprovalFocus {',
    '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '}',
    "'@",
    `$p = Get-Process -Id ${parent}`,
    'if ($p -and $p.MainWindowHandle -ne 0) {',
    '  [void][DshApprovalFocus]::ShowWindowAsync($p.MainWindowHandle, 9)',
    '  [void][DshApprovalFocus]::SetForegroundWindow($p.MainWindowHandle)',
    '}',
  ].join('\n')
  try {
    const child = (options.spawn ?? spawn)(psPath, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', script,
    ], { windowsHide: true, stdio: 'ignore' })
    child.on?.('error', () => {})
    child.unref?.()
    return true
  } catch {
    return false
  }
}

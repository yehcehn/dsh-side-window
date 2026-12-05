# Bring a process's top-level visible window to the system foreground, and answer
# "who is the foreground window right now".
#
# Why this exists: autoHideOnBlur had only one trigger, the `blur` event, and Windows
# silently refuses SetForegroundWindow from a background process. Electron's win.focus()
# still reports success and emits `focus`, but the OS foreground never changes, so a later
# click elsewhere produces no WM_ACTIVATE(FALSE) and the window can never be dismissed.
# SwitchToThisWindow alone is not enough either: the foreground keeps hopping between
# other processes. Attaching to the current foreground thread and then calling
# SetForegroundWindow is the reliable path.
#
# Started by main.js and driven over stdin, one line per command:
#   force <pid>  -> bring that process's top-level visible window to the foreground
#   fg           -> report the current foreground window: "<hwnd> <pid>"
#
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads a BOM-less script as ANSI,
# and a multi-byte character right before a newline can swallow that newline, which breaks
# the embedded C# source.
$ErrorActionPreference = 'Stop'

$sig = @'
using System;
using System.Runtime.InteropServices;

public class DshFocus
{
    private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumProc cb, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr SetActiveWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    private static IntPtr Find(uint target)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) =>
        {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (pid == target && IsWindowVisible(h))
            {
                found = h;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    private static string Outcome(uint target, IntPtr hwnd)
    {
        uint pid;
        GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        return (pid == target ? "ok " : "failed ") + hwnd.ToInt64();
    }

    public static string Force(uint target)
    {
        IntPtr found = Find(target);
        if (found == IntPtr.Zero) return "no-window";

        SwitchToThisWindow(found, true);
        uint fgPid;
        uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
        if (fgPid == target) return "ok " + found.ToInt64();

        uint ourThread = GetCurrentThreadId();
        bool attached = false;
        if (fgThread != 0 && fgThread != ourThread)
        {
            attached = AttachThreadInput(fgThread, ourThread, true);
        }
        BringWindowToTop(found);
        SetForegroundWindow(found);
        SetActiveWindow(found);
        if (attached) AttachThreadInput(fgThread, ourThread, false);

        return Outcome(target, found);
    }

    public static string Foreground()
    {
        IntPtr h = GetForegroundWindow();
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        return h.ToInt64() + " " + pid;
    }
}
'@

Add-Type -TypeDefinition $sig

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ($line -match '^\s*force\s+(\d+)\s*$') {
        try {
            [Console]::Out.WriteLine('force ' + [DshFocus]::Force([uint32]$Matches[1]))
        } catch {
            [Console]::Out.WriteLine('force error ' + $_.Exception.Message)
        }
        [Console]::Out.Flush()
        continue
    }
    if ($line -match '^\s*fg\s*$') {
        try {
            [Console]::Out.WriteLine('fg ' + [DshFocus]::Foreground())
        } catch {
            [Console]::Out.WriteLine('fg error ' + $_.Exception.Message)
        }
        [Console]::Out.Flush()
    }
}

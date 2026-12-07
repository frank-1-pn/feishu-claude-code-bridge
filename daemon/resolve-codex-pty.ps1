[CmdletBinding(DefaultParameterSetName = 'Single')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Single')]
    [ValidatePattern('^[0-9a-fA-F-]{36}$')]
    [string]$ThreadId,

    [Parameter(Mandatory = $true, ParameterSetName = 'Stdin')]
    [switch]$RequestsFromStdin,

    [Parameter(Mandatory = $true)]
    [string]$CodexHome,

    [Parameter(Mandatory = $true)]
    [string]$RpcScript
)

$ErrorActionPreference = 'Stop'

if (-not ('CodexWriterLockProbe' -as [type])) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;

public static class CodexWriterLockProbe {
    private const int SessionKeyLength = 32;
    private const int MaxAppName = 255;
    private const int MaxServiceName = 63;

    [StructLayout(LayoutKind.Sequential)]
    public struct UniqueProcess {
        public int ProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct ProcessInfo {
        public UniqueProcess Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxAppName + 1)] public string AppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxServiceName + 1)] public string ServiceShortName;
        public uint ApplicationType;
        public uint AppStatus;
        public uint TerminalSessionId;
        [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint handle, int flags, string sessionKey);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(uint handle, uint fileCount, string[] filenames,
        uint applicationCount, UniqueProcess[] applications, uint serviceCount, string[] serviceNames);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(uint handle, out uint needed, ref uint count,
        [In, Out] ProcessInfo[] affectedApps, ref uint rebootReasons);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint handle);

    public static int[] GetLockingProcessIds(string filename) {
        uint handle;
        string key = Guid.NewGuid().ToString("N").Substring(0, SessionKeyLength);
        int result = RmStartSession(out handle, 0, key);
        if (result != 0) throw new InvalidOperationException("RmStartSession=" + result);
        try {
            result = RmRegisterResources(handle, 1, new[] { filename }, 0, null, 0, null);
            if (result != 0) throw new InvalidOperationException("RmRegisterResources=" + result);
            uint needed = 0, count = 0, reasons = 0;
            result = RmGetList(handle, out needed, ref count, null, ref reasons);
            if (result == 0) return new int[0];
            if (result != 234) throw new InvalidOperationException("RmGetList=" + result);
            var data = new ProcessInfo[needed];
            count = needed;
            result = RmGetList(handle, out needed, ref count, data, ref reasons);
            if (result != 0) throw new InvalidOperationException("RmGetList=" + result);
            var ids = new int[count];
            for (int index = 0; index < count; index++) ids[index] = data[index].Process.ProcessId;
            return ids;
        } finally {
            RmEndSession(handle);
        }
    }
}
'@
}

$resolvedHome = [IO.Path]::GetFullPath($CodexHome)
$script:verifiedManaged = $null

function Test-ManagedProcessGeneration {
    param([int]$WriterPid, [string]$WriterStartedAt, [string]$Executable)
    $process = $null
    try {
        $process = [Diagnostics.Process]::GetProcessById($WriterPid)
        return ([string]$process.StartTime.ToFileTimeUtc() -eq $WriterStartedAt -and
            (-not $Executable -or [IO.Path]::GetFullPath($process.MainModule.FileName) -ieq $Executable) -and
            -not $process.HasExited)
    } catch {
        # Native process metadata can be unavailable. Re-run the complete CIM check.
        return $false
    } finally {
        if ($process) { $process.Dispose() }
    }
}

function Resolve-ThreadWriter {
    param([Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-fA-F-]{36}$')][string]$ThreadId)

    $lockDirectory = Join-Path $resolvedHome 'thread-writer-locks'
    $lockPath = [IO.Path]::GetFullPath((Join-Path $lockDirectory "$ThreadId.lock"))
    if (-not $lockPath.StartsWith(([IO.Path]::GetFullPath($lockDirectory) + [IO.Path]::DirectorySeparatorChar), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Resolved writer lock escaped the expected directory.'
    }

    if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
        return @{ ok = $true; active_writer = $false; thread_id = $ThreadId }
    }

    $writerPids = @([CodexWriterLockProbe]::GetLockingProcessIds($lockPath))
    if ($writerPids.Count -eq 0) {
        return @{ ok = $true; active_writer = $false; thread_id = $ThreadId }
    }

    # New Orca versions share an already running managed app-server. It is the
    # writer, not a descendant of a PTY. Verify identity before returning this route;
    # the worker additionally verifies the exact loaded thread and its bound cwd.
    $daemonPidFile = Join-Path $resolvedHome 'app-server-daemon\daemon.pid'
    if ($writerPids.Count -eq 1 -and (Test-Path -LiteralPath $daemonPidFile -PathType Leaf)) {
        $daemonRecord = Get-Content -LiteralPath $daemonPidFile -Raw | ConvertFrom-Json
        $lockPid = [int]$writerPids[0]
        $startedAt = [string]$daemonRecord.processStartTime
        $known = $script:verifiedManaged
        if ($lockPid -eq [int]$daemonRecord.pid) {
            # Only reuse the command-line classification. The writer lock, daemon
            # PID record, native process image, and creation time are checked anew.
            if (-not ($known -and $known.pid -eq $lockPid -and $known.start -eq $startedAt -and
                [Diagnostics.Stopwatch]::GetTimestamp() -lt $known.expires -and
                (Test-ManagedProcessGeneration $lockPid $startedAt $known.exe))) {
                $script:verifiedManaged = $known = $null
                $writer = Get-CimInstance Win32_Process -Filter "ProcessId = $lockPid"
                if ($writer -and [int]$writer.ProcessId -eq $lockPid -and $writer.Name -eq 'codex.exe' -and $writer.ExecutablePath) {
                    $exe = [string]$writer.ExecutablePath
                    if ($exe.StartsWith('\\?\')) { $exe = $exe.Substring(4) }
                    $exe = [IO.Path]::GetFullPath($exe)
                    $packageRoot = [IO.Path]::GetFullPath((Join-Path $resolvedHome 'packages\app-server-daemon')) + [IO.Path]::DirectorySeparatorChar
                    if ($exe.StartsWith($packageRoot, [StringComparison]::OrdinalIgnoreCase) -and
                        $writer.CommandLine -match '(?:^|\s)app-server(?:\s|$)' -and
                        $writer.CommandLine -match '(?:^|\s)--managed-daemon(?:\s|$)' -and
                        (Test-ManagedProcessGeneration $lockPid $startedAt)) {
                        $script:verifiedManaged = $known = @{
                            pid = $lockPid
                            start = $startedAt
                            exe = $exe
                            expires = [Diagnostics.Stopwatch]::GetTimestamp() + 30 * [Diagnostics.Stopwatch]::Frequency
                        }
                    }
                }
            }
            if ($known) {
                return @{ ok = $true; active_writer = $true; transport = 'codex_app_server';
                   thread_id = $ThreadId; writer_pid = $lockPid;
                   writer_started_at = $startedAt; daemon_exe = $known.exe }
            }
        }
    }
    $script:verifiedManaged = $null

    $processes = @(Get-CimInstance Win32_Process)
    $byPid = @{}
    foreach ($process in $processes) { $byPid[[int]$process.ProcessId] = $process }

    $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
    $sessionsResult = & $nodePath $RpcScript --mode list | ConvertFrom-Json
    $sessions = @($sessionsResult.sessions)

    $matches = @()
    foreach ($writerPid in $writerPids) {
        $writer = $byPid[[int]$writerPid]
        if (-not $writer -or $writer.Name -ne 'codex.exe') { continue }
        $ancestors = @{}
        $cursor = $writer
        for ($depth = 0; $depth -lt 24 -and $cursor; $depth++) {
            $ancestors[[int]$cursor.ProcessId] = $true
            $parentPid = [int]$cursor.ParentProcessId
            if ($parentPid -le 0 -or -not $byPid.ContainsKey($parentPid)) { break }
            $cursor = $byPid[$parentPid]
        }
        foreach ($session in $sessions) {
            $ptyPid = [int]$session.pid
            if ($ancestors.ContainsKey($ptyPid)) {
                $matches += [pscustomobject]@{
                    writer_pid = [int]$writerPid
                    pty_pid = $ptyPid
                    pty_session_id = [string]$session.sessionId
                }
            }
        }
    }

    if ($matches.Count -ne 1) {
        return @{
            ok = $false
            error = if ($matches.Count -eq 0) { 'writer_pty_not_found' } else { 'writer_pty_ambiguous' }
            thread_id = $ThreadId
            writer_count = $writerPids.Count
            match_count = $matches.Count
        }
    }

    return @{
        ok = $true
        active_writer = $true
        thread_id = $ThreadId
        writer_pid = $matches[0].writer_pid
        pty_pid = $matches[0].pty_pid
        pty_session_id = $matches[0].pty_session_id
    }
}

if ($RequestsFromStdin) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if ($line -cnotmatch '^[0-9a-fA-F-]{36}$') { exit 2 }
        try { $reply = Resolve-ThreadWriter -ThreadId $line }
        catch { $reply = @{ ok = $false; error = 'writer_probe_failed'; thread_id = $line } }
        [Console]::Out.WriteLine(($reply | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
    }
    exit 0
}

$resolved = Resolve-ThreadWriter -ThreadId $ThreadId
$resolved | ConvertTo-Json -Compress
if (-not $resolved.ok) { exit 2 }

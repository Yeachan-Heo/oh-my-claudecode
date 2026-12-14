import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// One host per drain amortizes PowerShell startup. Join a kill-on-close Job
// before starting Git. Only the host owns the handle, even when a hook
// redirects its pipes. If containment fails, no Git command is started.
const source = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DrainJob {
    // The request loop cannot observe EOF while blocked on a Git hook.
    public static void WatchRuntime(int pid) {
        var runtime = System.Diagnostics.Process.GetProcessById(pid);
        var watcher = new System.Threading.Thread(() => {
            runtime.WaitForExit();
            System.Diagnostics.Process.GetCurrentProcess().Kill();
        });
        watcher.IsBackground = true;
        watcher.Start();
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct Limits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint activeProcesses;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [DllImport("kernel32.dll")] public static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
}
'@
$job = [DrainJob]::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
$limits = New-Object DrainJob+Limits
$limits.flags = 0x2000 # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
$size = [Runtime.InteropServices.Marshal]::SizeOf($limits)
if (![DrainJob]::SetInformationJobObject($job, 9, [ref]$limits, $size)) { throw 'Cannot configure drain job' }
if (![DrainJob]::AssignProcessToJobObject($job, [Diagnostics.Process]::GetCurrentProcess().Handle)) { throw 'Cannot join drain job' }
[DrainJob]::WatchRuntime(${process.pid})

$utf8 = [Text.UTF8Encoding]::new($false)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
$runtimeStart = (Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().Ticks
$hostStart = [Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().Ticks
$git = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
$buffer = New-Object char[] (1MB + 1)
while ($null -ne ($line = $reader.ReadLine())) {
    $request = $line | ConvertFrom-Json
    $info = [Diagnostics.ProcessStartInfo]::new($git, $request.arguments)
    $info.WorkingDirectory = $request.cwd
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $info.RedirectStandardOutput = $true
    $info.StandardOutputEncoding = $utf8
    if ($request.indexDir) {
        $info.EnvironmentVariables['GIT_INDEX_FILE'] = [IO.Path]::Combine($request.indexDir, 'index')
    }
    $child = [Diagnostics.Process]::Start($info)
    $child.StandardInput.Write([string]$request.input)
    $child.StandardInput.Close()
    $count = $child.StandardOutput.ReadBlock($buffer, 0, $buffer.Length)
    if ($count -eq $buffer.Length) { throw 'Git output too large' }
    $child.WaitForExit()
    $reply = @{status = $child.ExitCode; stdout = [string]::new($buffer, 0, $count); runtimeStart = "win32:$runtimeStart"; hostStart = "win32:$hostStart"}
    $child.Dispose()
    $writer.WriteLine(($reply | ConvertTo-Json -Compress))
}
`;

export function startWindowsDrainGit(env: NodeJS.ProcessEnv) {
  if (!process.env.SystemRoot) throw new Error('Cannot locate Windows PowerShell for Git drain');
  const host = spawn(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64'),
  ], { windowsHide: true, env });
  const replies = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  const closed = new Promise<void>(resolve => host.once('close', () => resolve()));
  let failure: Error | undefined;
  host.on('error', err => { failure = err; });
  host.stdin.on('error', err => { failure = err; });
  host.stderr.resume();
  let runtimeStart: string | undefined;
  let hostStart: string | undefined;

  return {
    pid: host.pid,
    get runtimeStart() { return runtimeStart; },
    get hostStart() { return hostStart; },
    async run(cwd: string, args: string[], input?: string, indexDir?: string) {
      // Drain only passes fixed options, validated refs, SHAs and merge messages.
      // Paths and stdin travel separately from the Windows command line.
      if (args.some(arg => /["\\\0]/.test(arg))) throw new Error('Unexpected Git argument');
      const command = args.map(arg => '"' + arg + '"').join(' ');
      host.stdin.write(JSON.stringify({ cwd, arguments: command, input, indexDir }) + '\n');
      const line = await replies.next();
      if (line.done) throw failure ?? new Error('Windows Git drain host exited');
      const reply = JSON.parse(line.value) as { status: number; stdout: string; runtimeStart: string; hostStart: string };
      ({ runtimeStart, hostStart } = reply);
      return reply;
    },
    stop() {
      host.kill();
      return closed;
    },
  };
}

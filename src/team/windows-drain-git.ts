import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { connect } from 'node:net';
import { randomUUID } from 'node:crypto';

// One host per drain amortizes PowerShell startup. Join a kill-on-close Job
// before starting Git. Only the host owns the handle, even when a hook
// redirects its pipes. If containment fails, no Git command is started.
const source = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DrainJob {
    public static IntPtr Job;
    public static string Scratch;
    static int stopping;
    [StructLayout(LayoutKind.Sequential)]
    public struct FileInfo {
        public uint attributes, createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh;
        public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
    }
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int size, IntPtr returned);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32.dll")] static extern bool DuplicateHandle(IntPtr process, IntPtr handle, IntPtr target, out IntPtr copy, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GetFileInformationByHandle(IntPtr handle, out FileInfo info);
    [DllImport("kernel32.dll")] static extern IntPtr ReOpenFile(IntPtr file, uint access, uint share, uint flags);
    [StructLayout(LayoutKind.Sequential)]
    public struct IoStatus { public IntPtr status, information; }
    [DllImport("ntdll.dll")] static extern int NtSetInformationFile(IntPtr file, out IoStatus status, IntPtr info, uint size, int kind);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr data, int size, out int needed);
    [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr handle, int kind, IntPtr data, int size, out int needed);
    static bool Same(FileInfo a, FileInfo b) {
        return a.volume == b.volume && a.indexHigh == b.indexHigh && a.indexLow == b.indexLow && (a.indexHigh != 0 || a.indexLow != 0);
    }
    // Fail closed on inaccessible processes, unsupported handle snapshots, and
    // replacement races. Never infer ownership merely from a pathname or PID.
    static void CaptureShallow() {
        string scratch = Scratch;
        if (scratch == null) return;
        string dir = System.IO.Path.GetDirectoryName(scratch);
        string commonFile = System.IO.Path.Combine(dir, "commondir");
        if (System.IO.File.Exists(commonFile)) dir = System.IO.Path.GetFullPath(System.IO.Path.Combine(dir, System.IO.File.ReadAllText(commonFile).Trim()));
        string path = System.IO.Path.Combine(dir, "shallow.lock");
        string pin = System.IO.Path.Combine(scratch, "shallow.lock");
        using (var file = new System.IO.FileStream(path, System.IO.FileMode.Open, System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite | System.IO.FileShare.Delete)) {
            FileInfo expected;
            if (!GetFileInformationByHandle(file.SafeFileHandle.DangerousGetHandle(), out expected)) return;
            int bytes = 8 + 65536 * IntPtr.Size;
            IntPtr members = Marshal.AllocHGlobal(bytes);
            try {
                if (!QueryInformationJobObject(Job, 3, members, bytes, IntPtr.Zero)) return;
                int count = Marshal.ReadInt32(members, 4);
                if (count < 0 || count > (bytes - 8) / IntPtr.Size) return;
                for (int i = 0; i < count; i++) {
                    IntPtr process = OpenProcess(0x440, false, unchecked((uint)Marshal.ReadIntPtr(members, 8 + i * IntPtr.Size).ToInt64()));
                    if (process == IntPtr.Zero) continue;
                    try {
                        bool member;
                        if (!IsProcessInJob(process, Job, out member) || !member) continue;
                        int needed;
                        int capacity = 65536;
                        IntPtr handles = Marshal.AllocHGlobal(capacity);
                        try {
                            int status = NtQueryInformationProcess(process, 51, handles, capacity, out needed);
                            if (status < 0 && needed > capacity && needed <= 16777216) {
                                capacity = needed;
                                handles = Marshal.ReAllocHGlobal(handles, new IntPtr(capacity));
                                status = NtQueryInformationProcess(process, 51, handles, capacity, out needed);
                            }
                            if (status < 0) continue;
                            long total = Marshal.ReadIntPtr(handles).ToInt64();
                            int stride = 3 * IntPtr.Size + 16;
                            if (total < 0 || total > (capacity - 2 * IntPtr.Size) / stride) continue;
                            for (long h = 0; h < total; h++) {
                                int offset = checked(2 * IntPtr.Size + (int)h * stride);
                                if ((Marshal.ReadInt32(handles, offset + 3 * IntPtr.Size) & 6) == 0) continue; // FILE_WRITE_DATA / FILE_APPEND_DATA
                                IntPtr copy;
                                if (!DuplicateHandle(process, Marshal.ReadIntPtr(handles, offset), System.Diagnostics.Process.GetCurrentProcess().Handle, out copy, 0, false, 2)) continue;
                                try {
                                    IntPtr basic = Marshal.AllocHGlobal(56);
                                    try {
                                        if (NtQueryObject(copy, 0, basic, 56, out needed) < 0 || (Marshal.ReadInt32(basic, 4) & 6) == 0) continue;
                                    } finally { Marshal.FreeHGlobal(basic); }
                                    FileInfo owned;
                                    if (!GetFileInformationByHandle(copy, out owned) || !Same(expected, owned)) continue;
                                    // Link the proven file object, not the pathname: replacement
                                    // between validation and linking must never pin a foreign lock.
                                    // Git's exclusive CRT open need not share DELETE access.
                                    // FileLinkInformation requires no extra access rights.
                                    IntPtr linkHandle = ReOpenFile(copy, 0, 7, 0);
                                    if (linkHandle == new IntPtr(-1)) return;
                                    try {
                                        string nativePin = pin.StartsWith(@"\\") ? @"\??\UNC\" + pin.Substring(2) : @"\??\" + pin;
                                        byte[] name = System.Text.Encoding.Unicode.GetBytes(nativePin);
                                        int nameOffset = 2 * IntPtr.Size + 4;
                                        IntPtr link = Marshal.AllocHGlobal(nameOffset + name.Length);
                                        try {
                                            for (int n = 0; n < nameOffset; n++) Marshal.WriteByte(link, n, 0);
                                            Marshal.WriteInt32(link, 2 * IntPtr.Size, name.Length);
                                            Marshal.Copy(name, 0, IntPtr.Add(link, nameOffset), name.Length);
                                            IoStatus io;
                                            NtSetInformationFile(linkHandle, out io, link, (uint)(nameOffset + name.Length), 11); // FileLinkInformation
                                        } finally { Marshal.FreeHGlobal(link); }
                                    } finally { CloseHandle(linkHandle); }
                                    return;
                                } finally { CloseHandle(copy); }
                            }
                        } finally { Marshal.FreeHGlobal(handles); }
                    } finally { CloseHandle(process); }
                }
            } finally { Marshal.FreeHGlobal(members); }
        }
    }
    static void Stop() {
        // Runtime exit and explicit cancellation can arrive together. Only the
        // capturing watcher may close the Job, while its writers still exist.
        if (System.Threading.Interlocked.Exchange(ref stopping, 1) != 0) return;
        try { CaptureShallow(); } catch { /* Preserve unproven locks. */ }
        System.Diagnostics.Process.GetCurrentProcess().Kill();
    }
    public static void WatchStop(string name) {
        var watcher = new System.Threading.Thread(() => {
            using (var pipe = new System.IO.Pipes.NamedPipeServerStream(name, System.IO.Pipes.PipeDirection.InOut)) {
                pipe.WaitForConnection();
                Stop();
            }
        });
        watcher.IsBackground = true;
        watcher.Start();
    }
    // The request loop cannot observe EOF while blocked on a Git hook.
    public static void WatchRuntime(int pid) {
        var runtime = System.Diagnostics.Process.GetProcessById(pid);
        var watcher = new System.Threading.Thread(() => {
            runtime.WaitForExit();
            Stop();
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
if (![DrainJob]::SetInformationJobObject($job, 9, [ref]$limits, $size)) { [Console]::Error.WriteLine('Cannot configure drain job'); [Console]::Error.Flush(); exit 1 }
if (![DrainJob]::AssignProcessToJobObject($job, [Diagnostics.Process]::GetCurrentProcess().Handle)) { [Console]::Error.WriteLine('Cannot join drain job'); [Console]::Error.Flush(); exit 1 }
[DrainJob]::Job = $job
[DrainJob]::WatchStop('OMC_DRAIN_STOP_PIPE')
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
    if ($request.scratch) { [DrainJob]::Scratch = [string]$request.scratch }
    elseif ($request.indexDir) { [DrainJob]::Scratch = [string]$request.indexDir }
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
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('Cannot locate Windows PowerShell for Git drain');
  const pipe = 'omc-drain-' + randomUUID();
  // The script is passed as a file: its UTF-16 base64 form exceeds the Windows
  // command-line limit (32767), which made PowerShell fail before starting.
  const scriptPath = join(tmpdir(), `omc-drain-${randomUUID()}.ps1`);
  writeFileSync(scriptPath, source.replace('OMC_DRAIN_STOP_PIPE', pipe));
  const spawnHost = () => spawn(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
  ], { windowsHide: true, env });
  let host: ReturnType<typeof spawnHost>;
  try {
    host = spawnHost();
  } catch (error) {
    rmSync(scriptPath, { force: true });
    throw error;
  }
  const replies = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  const closed = new Promise<void>(resolve => host.once('close', () => resolve()));
  void closed.then(() => {
    try { rmSync(scriptPath, { force: true }); } catch { /* Temporary script cleanup is best effort. */ }
  });
  let failure: Error | undefined;
  host.on('error', err => { failure = err; });
  host.stdin.on('error', err => { failure = err; });
  let stderr = '';
  host.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-2048);
  });
  let runtimeStart: string | undefined;
  let hostStart: string | undefined;
  let stopping = false;

  return {
    pid: host.pid,
    get runtimeStart() { return runtimeStart; },
    get hostStart() { return hostStart; },
    async run(cwd: string, args: string[], input?: string, indexDir?: string, scratch?: string) {
      // Drain only passes fixed options, validated refs, SHAs and merge messages.
      // Paths and stdin travel separately from the Windows command line.
      if (args.some(arg => /["\\\0]/.test(arg))) throw new Error('Unexpected Git argument');
      const command = args.map(arg => '"' + arg + '"').join(' ');
      host.stdin.write(JSON.stringify({ cwd, arguments: command, input, indexDir, scratch }) + '\n');
      const line = await replies.next();
      if (line.done) {
        await closed;
        const detail = stderr.trim();
        if (detail) throw new Error(`Windows Git drain host exited: ${detail}`, { cause: failure });
        throw failure ?? new Error('Windows Git drain host exited');
      }
      stderr = '';
      const reply = JSON.parse(line.value) as { status: number; stdout: string; runtimeStart: string; hostStart: string };
      ({ runtimeStart, hostStart } = reply);
      return reply;
    },
    stop() {
      if (stopping) return closed;
      stopping = true;
      // The request loop may be blocked in a hook; signal its independent
      // watcher before closing the Job. Retain a bounded forced-kill fallback.
      const socket = connect('\\\\.\\pipe\\' + pipe);
      socket.on('error', () => { host.kill(); });
      socket.on('connect', () => { socket.end(); });
      const fallback = setTimeout(() => { host.kill(); }, 1000);
      void closed.then(() => { clearTimeout(fallback); socket.destroy(); });
      return closed;
    },
  };
}

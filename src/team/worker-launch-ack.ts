import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { Writable } from 'node:stream';

import { captureOwnedProcessGroup, getProcessStartIdentitySync, isProcessAlive, isProcessIdentityLive, terminateOwnedProcessGroup } from '../platform/process-utils.js';
import type { CliAgentType } from './model-contract.js';
import { paneTreeCaptureRequired } from './pane-tree-switch.js';
import { isProviderName } from './providers.js';
import { isValidTeamInstanceId, type TeamInstanceId } from './types.js';
import { isBootId, readBootId } from './host-boot.js';
import { absPath, TeamPaths } from './state-paths.js';
import { atomicWriteJson } from '../lib/atomic-write.js';
import { lockPathFor, withFileLock } from '../lib/file-lock.js';
import { parseWorkerLaunchBinaryAttestationFailure } from './runtime-record-schemas.generated.js';
import { isHerdrPaneId } from './pane-id.js';
import { assertWorkerBinaryAttested, isWorkerBinaryAttestation, isWorkerBinaryAttestEnabled, type WorkerBinaryAttestation } from './binary-attestation.js';
import { gzipSync } from 'node:zlib';
import { accountSpawnEnv } from '../../scripts/lib/github-account.mjs';
import { workerAlertSpawnEnv } from '../../scripts/lib/worker-alert-env.cjs';
import { containerRuntimeOfBinary, resolveExecutionBackend } from './container-launch.js';
import { getDefaultClaudeConfigDir } from '../utils/config-dir.js';
import { userSettingsEnv } from '../utils/user-settings-env.js';

const WORKER_LAUNCH_SCHEMA_VERSION = 1 as const;

const DEFAULT_ACK_TIMEOUT_MS = 8_000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const DEFAULT_DECISION_TIMEOUT_MS = 15_000;
/** Bounds the GitHub account token call of a worker launch, well inside the start window of DEFAULT_ACK_TIMEOUT_MS. */
const GITHUB_ACCOUNT_TOKEN_TIMEOUT_MS = 3_000;

const WORKER_LAUNCH_TRANSPORT_OWNER_KIND = 'worker_launch_transport_owner' as const;
const WORKER_LAUNCH_TRANSPORT_CLEANUP_KIND = 'worker_launch_transport_cleanup_complete' as const;
const WORKER_LAUNCH_BOOTSTRAP_DESCRIPTOR_FILE = 'bootstrap.json' as const;
/** Internal handoff marker for a recovery gate nested inside this bootstrap. */
export const WORKER_LAUNCH_RECOVERY_GATE_CONTAINED_ENV = 'OMC_WORKER_LAUNCH_RECOVERY_GATE_CONTAINED' as const;
const WORKER_LAUNCH_INTERNAL_ENV_KEYS = new Set([
  'OMC_WORKER_LAUNCH_SPEC',
  'OMC_WORKER_LAUNCH_SPEC_B64',
  'OMC_WORKER_LAUNCH_SPEC_FILE',
  WORKER_LAUNCH_RECOVERY_GATE_CONTAINED_ENV,
]);
const WORKER_LAUNCH_AUTHORITY_PROTOCOL = 'worker-launch-authority-v1';
const WINDOWS_SUPERVISOR_PROTOCOL = 'worker-launch-windows-supervisor-v1';
/** cmd.exe reads at most 8191 characters per command line; keep headroom for the `/c` prefix. */
const WINDOWS_PROVIDER_LINE_MAX = 8000;
/** The supervisor's fixed line variable; its environment block is built from scratch. */
const WINDOWS_PROVIDER_LINE_VAR = '_OMC_PROVIDER_LINE';
/** Set for cmd-hosted providers: cmd.exe then searches only PATH, never the cwd, for a bare command. */
const WINDOWS_NO_CWD_EXE_SEARCH_VAR = 'NoDefaultCurrentDirectoryInExePath';

export function buildWindowsSupervisorSource(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '$payload = [Console]::In.ReadLine() | ConvertFrom-Json',
    '$json = $payload.canonical_json',
    '$hash = ([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($json)) | ForEach-Object { $_.ToString("x2") }) -join ""',
    'if ($hash -ne $payload.authority_digest) { throw "worker_launch_authority_digest_mismatch" }',
    'Add-Type @"',
    'using System; using System.Text; using System.Runtime.InteropServices;',
    String.raw`public static partial class O { [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFO { public int cb; public IntPtr lpReserved; public IntPtr lpDesktop; public IntPtr lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; } [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public uint dwProcessId; public uint dwThreadId; } [StructLayout(LayoutKind.Sequential)] public struct JOBOBJECT_BASIC_LIMIT_INFORMATION { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; } [StructLayout(LayoutKind.Sequential)] public struct IO_COUNTERS { public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount; public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount; } [StructLayout(LayoutKind.Sequential)] public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; } [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr CreateJobObjectW(IntPtr a, string n); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, uint l); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p); [DllImport("kernel32.dll", SetLastError=true)] public static extern uint ResumeThread(IntPtr h); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateJobObject(IntPtr j, uint c); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool TerminateProcess(IntPtr p, uint c); [DllImport("kernel32.dll", SetLastError=true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetExitCodeProcess(IntPtr h, out uint code); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h); public static System.Threading.Tasks.Task<string> ReadLineAsync() { return System.Threading.Tasks.Task.Run(() => Console.In.ReadLine()); } public static string Quote(string value) { var b = new StringBuilder(); b.Append('\"'); int slashes = 0; foreach (var c in value) { if (c == '\\') { slashes++; continue; } if (c == '\"') { b.Append('\\', slashes * 2 + 1); b.Append('\"'); slashes = 0; continue; } b.Append('\\', slashes); slashes = 0; b.Append(c); } b.Append('\\', slashes * 2); b.Append('\"'); return b.ToString(); } public static string BuildCommandLine(string[] argv) { var b = new StringBuilder(); for (var i = 0; i < argv.Length; i++) { if (i != 0) b.Append(' '); b.Append(Quote(argv[i])); } return b.ToString(); } public static string CmdQuote(string value) { var b = new StringBuilder(); b.Append('\"'); int slashes = 0; foreach (var c in value) { if (c < ' ') throw new ArgumentException("worker_launch_provider_argv_invalid"); if (c == '\\') { slashes++; continue; } if (c == '\"') { b.Append('\\', slashes * 2); b.Append('\"'); b.Append('\"'); slashes = 0; continue; } b.Append('\\', slashes); slashes = 0; b.Append(c); } b.Append('\\', slashes * 2); b.Append('\"'); return b.ToString(); } public static string BuildCmdLine(string[] argv) { var b = new StringBuilder(); for (var i = 0; i < argv.Length; i++) { if (i != 0) b.Append(' '); b.Append(CmdQuote(argv[i])); } if (b.Length > ${WINDOWS_PROVIDER_LINE_MAX}) throw new ArgumentException("worker_launch_provider_argv_too_long"); return b.ToString(); } }`.split('\n').map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith('//')).join(' '),
    String.raw`public static partial class O {
  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES attributes, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnedSize);
  [DllImport("kernel32.dll")]
  private static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", EntryPoint="CreateProcessW", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern bool CreateProcessWithConsole(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  private static System.ComponentModel.Win32Exception LaunchError(string operation) {
    int error = Marshal.GetLastWin32Error();
    return new System.ComponentModel.Win32Exception(error, operation + ": Win32=" + error);
  }
  public static void RequireBatchProvider(string app) {
    // cmd.exe runs a batch argv[0] as part of its command line and would
    // search the cwd and PATH for a relative one; hold it to the same rule.
    if (String.IsNullOrWhiteSpace(app)
        || !System.Text.RegularExpressions.Regex.IsMatch(app, @"^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])")
        || !System.IO.File.Exists(app)) {
      throw new ArgumentException("worker_launch_provider_executable_invalid");
    }
  }
  public static void CreateConsoleProcess(string app, string commandLine, IntPtr environment, string cwd, out PROCESS_INFORMATION pi) {
    pi = new PROCESS_INFORMATION();
    // lpApplicationName must never search a provider-controlled cwd or PATH.
    // Accept only an existing executable at a fully qualified Windows path.
    if (String.IsNullOrWhiteSpace(app)
        || !System.Text.RegularExpressions.Regex.IsMatch(app, @"^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])")
        || !String.Equals(System.IO.Path.GetExtension(app), ".exe", StringComparison.OrdinalIgnoreCase)
        || !System.IO.File.Exists(app)) {
      throw new ArgumentException("worker_launch_provider_executable_invalid");
    }
    IntPtr input = new IntPtr(-1), output = new IntPtr(-1);
    IntPtr attributeList = IntPtr.Zero, handles = IntPtr.Zero;
    bool attributeListInitialized = false;
    try {
      var security = new SECURITY_ATTRIBUTES();
      security.nLength = Marshal.SizeOf(security);
      security.bInheritHandle = true;
      // Open the existing pane console; supervisor standard handles remain
      // dedicated to the authenticated JSON control protocol.
      input = CreateFileW("CONIN$", 0xC0000000, 3, ref security, 3, 0, IntPtr.Zero);
      if (input == new IntPtr(-1)) throw LaunchError("worker_launch_console_input_failed");
      output = CreateFileW("CONOUT$", 0xC0000000, 3, ref security, 3, 0, IntPtr.Zero);
      if (output == new IntPtr(-1)) throw LaunchError("worker_launch_console_output_failed");
      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      if (size == IntPtr.Zero) throw LaunchError("worker_launch_attribute_size_failed");
      attributeList = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(attributeList, 1, 0, ref size)) throw LaunchError("worker_launch_attribute_init_failed");
      attributeListInitialized = true;
      handles = Marshal.AllocHGlobal(IntPtr.Size * 2);
      Marshal.WriteIntPtr(handles, 0, input);
      Marshal.WriteIntPtr(handles, IntPtr.Size, output);
      if (!UpdateProcThreadAttribute(attributeList, 0, new IntPtr(0x20002), handles, new IntPtr(IntPtr.Size * 2), IntPtr.Zero, IntPtr.Zero)) throw LaunchError("worker_launch_handle_list_failed");
      var startup = new STARTUPINFOEX();
      startup.StartupInfo.cb = Marshal.SizeOf(startup);
      // STARTF_USESTDHANDLES
      startup.StartupInfo.dwFlags = 0x100;
      startup.StartupInfo.hStdInput = input;
      startup.StartupInfo.hStdOutput = output;
      startup.StartupInfo.hStdError = output;
      startup.lpAttributeList = attributeList;
      // Only console input/output are inherited. In particular, neither
      // the JSON pipes nor any supervisor Job handle enters the child.
      if (!CreateProcessWithConsole(app, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, 0x00000004 | 0x00000400 | 0x00080000, environment, cwd, ref startup, out pi)) throw LaunchError("worker_launch_create_process_failed");
    } finally {
      if (attributeListInitialized) DeleteProcThreadAttributeList(attributeList);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if (attributeList != IntPtr.Zero) Marshal.FreeHGlobal(attributeList);
      if (output != new IntPtr(-1)) CloseHandle(output);
      if (input != new IntPtr(-1)) CloseHandle(input);
    }
  }
}`,
    '"@',
    '$pi = New-Object O+PROCESS_INFORMATION; $job = [IntPtr]::Zero; $jobAssigned = $false; $envPtr = [IntPtr]::Zero; $cmd = $null',
    'try {',
    // A .cmd/.bat argv[0] is never handed to CreateProcessW, which would run
    // it through cmd.exe with the MSVC-quoted line. cmd.exe from the system
    // directory is started instead with a fixed command line; it expands the
    // cmd-quoted provider line once from its environment block and clears
    // the variable before the provider runs. Every launch sets
    // NoDefaultCurrentDirectoryInExePath so neither that cmd (and a shim's
    // bare `node`) nor a provider's bare-name child runs a command planted in
    // the worker cwd.
    '  $argv = [string[]]$payload.provider_argv; $app = [string]$argv[0]; $providerLine = $null',
    `  if ($app -match '\\.(cmd|bat)[. ]*$') { [O]::RequireBatchProvider($app); $providerLine = [O]::BuildCmdLine($argv); $app = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'; $cmd = '"' + $app + '" /d /v:off /s /c "set "${WINDOWS_PROVIDER_LINE_VAR}=" & %${WINDOWS_PROVIDER_LINE_VAR}%"' } else { $cmd = [O]::BuildCommandLine($argv) }`,
    `  $envPairs = @($payload.provider_env.psobject.Properties | Where-Object { $_.Name -ne '${WINDOWS_PROVIDER_LINE_VAR}' -and $_.Name -ne '${WINDOWS_NO_CWD_EXE_SEARCH_VAR}' } | ForEach-Object { [pscustomobject]@{ Name = $_.Name; Value = $_.Value } }); $envPairs += [pscustomobject]@{ Name = '${WINDOWS_NO_CWD_EXE_SEARCH_VAR}'; Value = '1' }; if ($null -ne $providerLine) { $envPairs += [pscustomobject]@{ Name = '${WINDOWS_PROVIDER_LINE_VAR}'; Value = $providerLine } }; $envPairs = @($envPairs | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" }); $envText = (($envPairs -join [char]0) + [char]0 + [char]0); $envBytes = [Text.Encoding]::Unicode.GetBytes($envText); $envPtr = [Runtime.InteropServices.Marshal]::AllocHGlobal($envBytes.Length); [Runtime.InteropServices.Marshal]::Copy($envBytes, 0, $envPtr, $envBytes.Length)`,
    '  [O]::CreateConsoleProcess($app, $cmd, $envPtr, $payload.cwd, [ref]$pi)',
    '  $job = [O]::CreateJobObjectW([IntPtr]::Zero, $null); if ($job -eq [IntPtr]::Zero) { throw "worker_launch_create_job_failed" }; $info = New-Object O+JOBOBJECT_EXTENDED_LIMIT_INFORMATION; $info.BasicLimitInformation.LimitFlags = 0x2000; $ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal([Runtime.InteropServices.Marshal]::SizeOf($info)); try { [Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false); if (-not [O]::SetInformationJobObject($job, 9, $ptr, [Runtime.InteropServices.Marshal]::SizeOf($info))) { throw "worker_launch_job_config_failed" } } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($ptr) }; if (-not [O]::AssignProcessToJobObject($job, $pi.hProcess)) { throw "worker_launch_assign_job_failed" }; $jobAssigned = $true; if ([O]::ResumeThread($pi.hThread) -eq [uint32]::MaxValue) { throw "worker_launch_resume_failed" }',
    '  $ticks = ([DateTime]((Get-Process -Id $pi.dwProcessId).StartTime)).ToUniversalTime().Ticks; $ready = @{ protocol="' + WINDOWS_SUPERVISOR_PROTOCOL + '"; kind="ready"; attempt_id=$payload.identity.attempt_id; instance_id=$payload.identity.instance_id; authority_digest=$payload.authority_digest; containment_nonce=$payload.containment_nonce; pid=$pi.dwProcessId; process_start_identity=("ticks:" + $ticks) } | ConvertTo-Json -Compress; [Console]::Out.WriteLine($ready); [Console]::Out.Flush()',
    '  $readTask = [O]::ReadLineAsync(); while ($true) { if ([O]::WaitForSingleObject($pi.hProcess, 50) -eq 0) { $exitCode = [uint32]0; if (-not [O]::GetExitCodeProcess($pi.hProcess, [ref]$exitCode)) { throw "worker_launch_exit_code_failed" }; if (-not [O]::TerminateJobObject($job, $exitCode)) { throw "worker_launch_job_terminate_failed" }; if ([O]::WaitForSingleObject($job, 5000) -ne 0) { throw "worker_launch_job_cleanup_timeout" }; $terminal = @{ protocol="' + WINDOWS_SUPERVISOR_PROTOCOL + '"; kind="terminal"; attempt_id=$payload.identity.attempt_id; instance_id=$payload.identity.instance_id; authority_digest=$payload.authority_digest; containment_nonce=$payload.containment_nonce; pid=$pi.dwProcessId; outcome="exit"; cleanup_verified=$true; exit_code=$exitCode } | ConvertTo-Json -Compress; [Console]::Out.WriteLine($terminal); [Console]::Out.Flush(); break }; if (-not $readTask.IsCompleted) { continue }; $line = $readTask.Result; if ($null -eq $line) { throw "worker_launch_authority_lost" }; $readTask = [O]::ReadLineAsync(); if ([string]::IsNullOrWhiteSpace($line) -or $line.Length -gt 4096) { continue }; try { $msg = $line | ConvertFrom-Json } catch { continue }; if ($msg.protocol -ne "' + WINDOWS_SUPERVISOR_PROTOCOL + '" -or $msg.attempt_id -ne $payload.identity.attempt_id -or $msg.instance_id -ne $payload.identity.instance_id -or $msg.authority_digest -ne $payload.authority_digest -or $msg.containment_nonce -ne $payload.containment_nonce -or $msg.kind -ne "terminate") { continue }; if (-not [O]::TerminateJobObject($job, 1)) { throw "worker_launch_job_terminate_failed" }; if ([O]::WaitForSingleObject($job, 5000) -ne 0) { throw "worker_launch_job_cleanup_timeout" }; $terminal = @{ protocol="' + WINDOWS_SUPERVISOR_PROTOCOL + '"; kind="terminal"; attempt_id=$payload.identity.attempt_id; instance_id=$payload.identity.instance_id; authority_digest=$payload.authority_digest; containment_nonce=$payload.containment_nonce; pid=$pi.dwProcessId; outcome="terminated"; cleanup_verified=$true; exit_code=1 } | ConvertTo-Json -Compress; [Console]::Out.WriteLine($terminal); [Console]::Out.Flush(); break }',
    '} catch { if ($pi.hProcess -ne [IntPtr]::Zero) { if ($jobAssigned) { [O]::TerminateJobObject($job, 1) | Out-Null } else { [O]::TerminateProcess($pi.hProcess, 1) | Out-Null }; [O]::WaitForSingleObject($pi.hProcess, 5000) | Out-Null }; throw } finally { if ($envPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($envPtr) }; if ($pi.hThread -ne [IntPtr]::Zero) { [O]::CloseHandle($pi.hThread) | Out-Null }; if ($pi.hProcess -ne [IntPtr]::Zero) { [O]::CloseHandle($pi.hProcess) | Out-Null }; if ($job -ne [IntPtr]::Zero) { [O]::CloseHandle($job) | Out-Null } }',
  ].join('\n');
}

function encodePowerShell(source: string): string {
  // Keep the complete, source-bound supervisor below CreateProcessW's command
  // line limit without putting launch payloads or secrets in argv or a file.
  const compressed = gzipSync(Buffer.from(source, 'utf8')).toString('base64');
  const loader = [
    '$ErrorActionPreference = "Stop"',
    `$memory = [IO.MemoryStream]::new([Convert]::FromBase64String('${compressed}'))`,
    '$gzip = [IO.Compression.GZipStream]::new($memory, [IO.Compression.CompressionMode]::Decompress)',
    '$reader = [IO.StreamReader]::new($gzip, [Text.Encoding]::UTF8)',
    'try { & ([ScriptBlock]::Create($reader.ReadToEnd())) } finally { $reader.Dispose(); $gzip.Dispose(); $memory.Dispose() }',
  ].join('\n');
  return Buffer.from(loader, 'utf16le').toString('base64');
}
const WINDOWS_RESERVED_ENV_KEYS = new Set([...WORKER_LAUNCH_INTERNAL_ENV_KEYS, 'SystemRoot'].map(key => key.toUpperCase()));
const SAFE_BASELINE_ENV_KEYS = ['PATH', 'TEMP', 'TMP', 'TERM', 'COLORTERM'] as const;

interface CanonicalAuthorityInput {
  identity: WorkerLaunchIdentity;
  providerArgv: readonly string[];
  providerEnv: Record<string, string>;
  cwd: string;
  containmentNonce?: string;
  supervisorSourceSha256?: string;
  binaryAttestation?: WorkerBinaryAttestation;
  attestationRequired?: boolean;
  envPassthrough?: readonly string[];
}

// The single source of the authority preimage: the digest and the Windows supervisor's
// canonical_json are both built here, so the two cannot disagree on any field.
function canonicalAuthorityJson(input: CanonicalAuthorityInput): string {
  const env = Object.fromEntries(Object.entries(input.providerEnv).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify({ protocol: WORKER_LAUNCH_AUTHORITY_PROTOCOL, nonce: input.containmentNonce ?? '', supervisor_source_sha256: input.supervisorSourceSha256 ?? '', identity: identityOf(input.identity), provider_argv: [...input.providerArgv], provider_env: env, cwd: resolve(input.cwd), ...(input.binaryAttestation ? { binary_attestation: input.binaryAttestation } : {}), ...(input.attestationRequired ? { attestation_required: true } : {}), ...(input.envPassthrough ? { env_passthrough: [...input.envPassthrough] } : {}) });
}

function canonicalAuthorityDigest(input: CanonicalAuthorityInput): string {
  return createHash('sha256').update(canonicalAuthorityJson(input), 'utf8').digest('hex');
}

interface WorkerLaunchIdentity {
  schema_version: typeof WORKER_LAUNCH_SCHEMA_VERSION;
  attempt_id: string;
  nonce: string;
  instance_id: TeamInstanceId;
  team_name: string;
  worker_name: string;
  pane_id: string;
  provider: CliAgentType;
  created_at: string;
}

interface WorkerLaunchTransportOwner extends WorkerLaunchIdentity {
  kind: typeof WORKER_LAUNCH_TRANSPORT_OWNER_KIND;
  authority_digest?: string;
}

interface WorkerLaunchTransportCleanupComplete extends WorkerLaunchIdentity {
  kind: typeof WORKER_LAUNCH_TRANSPORT_CLEANUP_KIND;
  reason: string;
  written_at: string;
}

export type WorkerLaunchContext =
  | { kind: 'initial' }
  | {
    kind: 'recovery';
    recovery_id: string;
    replacement_generation: number;
    pane_attempt_id: string;
  };

interface WorkerLaunchAcknowledgement extends WorkerLaunchIdentity {
  kind: 'worker_launch_ack';
  written_at: string;
}

interface WorkerLaunchDecision extends WorkerLaunchIdentity {
  kind: 'worker_launch_decision';
  decision: 'accepted' | 'revoked';
  reason: string;
  written_at: string;
}

interface WorkerLaunchProviderStarted extends WorkerLaunchIdentity {
  kind: 'worker_launch_provider_started';
  pid: number | null;
  written_at: string;
  process_start_identity: string;
  containment_nonce?: string;

  authority_digest?: string;
  supervisor_completion_path?: string;
  process_group_id?: number;
  /** Boot id of the host the provider started in; absent where the platform has none. */
  boot_id?: string;
}

/** Completion evidence emitted by the launch-owned POSIX supervisor wrapper. */
interface WorkerLaunchProviderCompletion extends WorkerLaunchIdentity {
  kind: 'worker_launch_provider_completion';
  containment_nonce: string;
  authority_digest: string;
  exit_code: number;
}

export interface WorkerLaunchAttempt extends WorkerLaunchIdentity {
  currentPath: string;
  expectedPath: string;
  ackPath: string;
  decisionPath: string;
  startedPath: string;
  transportOwnerPath: string;
  bootstrapDescriptorPath: string;
  wrapperPath: string;
  transportCleanupCompletePath: string;
  runtimeCliPath: string;
  context?: WorkerLaunchContext;
}

export interface WorkerLaunchBootstrapSpec extends WorkerLaunchIdentity {
  current_path: string;
  expected_path: string;
  ack_path: string;
  decision_path: string;
  started_path: string;
  transport_owner_path: string;
  bootstrap_descriptor_path: string;
  wrapper_path: string;
  transport_cleanup_complete_path: string;
  provider_argv: string[];
  provider_env: Record<string, string>;
  /** Names, never values, of the launching process's OMC_TEAM_WORKER_ENV_PASSTHROUGH; the bootstrap reads each value from its own environment. */
  env_passthrough?: string[];
  binary_attestation?: WorkerBinaryAttestation;
  /** Set when the owner had OMC_WORKER_BINARY_ATTEST on at build time: a spawn without binary_attestation is then refused. */
  binary_attestation_required?: true;
  cwd: string;
  decision_timeout_ms: number;
  release_after_spawn: boolean;
  authority_digest: string;
  containment_nonce: string;
  supervisor_source_sha256: string;
}

export type WorkerLaunchAcceptance =
  | { ok: true }
  | { ok: false; reason: 'ack_timeout' | 'ack_malformed' | 'ack_mismatch' | 'decision_conflict' | 'expected_record_invalid' | 'attempt_superseded' };

export type WorkerLaunchBootstrapResult =
  | { outcome: 'ran'; exitCode: number | null; signal: NodeJS.Signals | null }
  | { outcome: 'binary_attestation_failed'; error: string }
  | { outcome: 'invalid_spec' | 'expected_record_invalid' | 'ack_conflict' | 'decision_timeout' | 'revoked' | 'superseded' | 'provider_spawn_failed' | 'provider_cleanup_unverified' };

export interface ProviderSpawnInvocation {
  command: string;
  args: string[];
  batchScript?: string;
  /** Variables the spawn environment must carry on top of the provider environment; merge with buildProviderSpawnEnvironment. */
  env?: Record<string, string>;
  /** A direct win32 launch (no batch wrapper), which only a plain spawn can run. */
  windowsDirect?: true;
}

export interface MaterializedProviderSpawnInvocation {
  command: string;
  args: string[];
  cleanup: () => Promise<void>;
  completionPath?: string;
  completionBinding?: WorkerLaunchCompletionBinding;
  stdinPayload?: string;
  /** Pass through to spawn(): the args are already quoted for cmd.exe. */
  windowsVerbatimArguments?: boolean;
  /** Variables the spawn environment must carry on top of the provider environment; merge with buildProviderSpawnEnvironment. */
  env?: Record<string, string>;
  /** Extra POSIX descriptor used to hold provider execution until ownership is proven. */
  providerGateFd?: number;
}

export interface WorkerLaunchCompletionBinding extends WorkerLaunchIdentity {
  containment_nonce: string;
  authority_digest: string;
}

export interface MaterializedWorkerLaunchTransport {
  wrapperPath: string;
  bootstrapDescriptorPath: string;
  wrapperRelativePath: string;
  /** Digest of the descriptor as the host wrote it; the pane command carries it, out of reach of the state root. */
  authorityDigest: string;
}

/** A record that exists but cannot be read now (an I/O error, a descriptor limit) is not malformed: it may be readable on the next read. */
type JsonReadResult =
  | { kind: 'absent' }
  | { kind: 'malformed' }
  | { kind: 'unreadable' }
  | { kind: 'value'; value: unknown };

/** Thrown by loadWorkerLaunchAttempt when its record is unreadable and the caller asked for the refusal. */
export const WORKER_LAUNCH_RECORD_UNREADABLE = 'worker_launch_record_unreadable' as const;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isExactText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function isValidEnvironmentKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

// Echoes a passthrough entry only when it is a bare name; an entry such as NAME=value may carry a value and is never printed.
function describePassthroughEntry(entry: string): string {
  return /^[\w.-]+$/.test(entry) ? entry : 'an entry that is not a variable name';
}

function deleteCaseInsensitiveKeys(target: Record<string, string>, key: string): void {
  for (const candidate of Object.keys(target)) {
    if (candidate.toUpperCase() === key.toUpperCase()) delete target[candidate];
  }
}

function normalizeProviderEnvironment(value: NodeJS.ProcessEnv | Record<string, string> | undefined, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const normalized: Record<string, string> = {};
  const seen = new Set<string>();
  const windows = platform === 'win32';
  for (const [key, entry] of Object.entries(value ?? {})) {
    const compareKey = windows ? key.toUpperCase() : key;
    if (seen.has(compareKey)) throw new Error('worker_launch_provider_env_key_alias_conflict');
    seen.add(compareKey);
    if (windows && WINDOWS_RESERVED_ENV_KEYS.has(compareKey)) throw new Error('worker_launch_provider_env_reserved');
    if (WORKER_LAUNCH_INTERNAL_ENV_KEYS.has(key)) continue;
    if (!isValidEnvironmentKey(key)) throw new Error('worker_launch_provider_env_key_invalid');
    if (typeof entry !== 'string' || entry.includes('\0')) throw new Error('worker_launch_provider_env_value_invalid');
    normalized[key] = entry;
  }
  return normalized;
}

function isValidProviderEnvironment(value: unknown, platform: NodeJS.Platform = process.platform): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try { normalizeProviderEnvironment(value as Record<string, string>, platform); return true; } catch { return false; }
}

export function parseEnvPassthrough(value: string | undefined): string[] {
  if (!value || value.trim().length === 0) return [];
  // Split by comma and trim each key
  return value.split(',').map(k => k.trim()).filter(k => k.length > 0);
}

/** The account identity keys a worker keeps. claude finds its macOS keychain login through USER; without it the worker starts logged out. */
function identityEnvKeys(platform: NodeJS.Platform): readonly string[] {
  return platform === 'win32' ? ['USERPROFILE'] : ['HOME', 'USER'];
}

/**
 * Whether a worker started on this host receives the variable `name`, whatever its value in the leader: it is a baseline key,
 * an identity key, a key of the worker's provider environment, or named in OMC_TEAM_WORKER_ENV_PASSTHROUGH. Compared without
 * case on Windows, as buildProviderEnvironment does.
 */
export function workerReceivesEnvName(
  name: string,
  providerEnv: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const received = [
    ...SAFE_BASELINE_ENV_KEYS,
    ...identityEnvKeys(platform),
    ...Object.keys(providerEnv),
    ...parseEnvPassthrough(env.OMC_TEAM_WORKER_ENV_PASSTHROUGH),
  ];
  if (platform === 'win32') return received.some(key => key.toUpperCase() === name.toUpperCase());
  return received.includes(name);
}

export function buildProviderEnvironment(
  providerEnv: NodeJS.ProcessEnv | Record<string, string> | undefined,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  envPassthrough?: readonly string[],
): Record<string, string> {
  const normalized = normalizeProviderEnvironment(providerEnv, platform);
  const baseline: Record<string, string> = {};
  for (const key of [...SAFE_BASELINE_ENV_KEYS, ...identityEnvKeys(platform)]) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0) baseline[key] = value;
  }
  if (platform === 'win32') {
    const systemRoot = [sourceEnv.SystemRoot, sourceEnv.SYSTEMROOT]
      .find(value => typeof value === 'string' && /^[A-Za-z]:\\/.test(value));
    if (typeof systemRoot === 'string') baseline.SystemRoot = systemRoot;
  }

  // Resolve passthrough environment variables from the source environment
  const passthroughList = envPassthrough ?? parseEnvPassthrough(sourceEnv.OMC_TEAM_WORKER_ENV_PASSTHROUGH);
  for (const key of passthroughList) {
    if (!isValidEnvironmentKey(key)) throw new Error(`worker_launch_env_passthrough_key_invalid: ${describePassthroughEntry(key)} in OMC_TEAM_WORKER_ENV_PASSTHROUGH`);
    if (WORKER_LAUNCH_INTERNAL_ENV_KEYS.has(key)) throw new Error('worker_launch_env_passthrough_key_reserved');
    if (platform === 'win32' && WINDOWS_RESERVED_ENV_KEYS.has(key.toUpperCase())) throw new Error('worker_launch_env_passthrough_key_reserved');
    const value = sourceEnv[key];
    if (typeof value !== 'string') continue;
    if (value.includes('\0')) throw new Error('worker_launch_env_passthrough_value_invalid');
    if (platform === 'win32') deleteCaseInsensitiveKeys(baseline, key);
    baseline[key] = value;
  }

  for (const value of Object.values(baseline)) {
    if (value.includes('\0')) throw new Error('worker_launch_env_baseline_value_invalid');
  }

  if (platform === 'win32') {
    for (const key of Object.keys(normalized)) deleteCaseInsensitiveKeys(baseline, key);
    // cmd.exe and a bare-name spawn search the cwd (the worktree) before
    // PATH unless this is set; no provider value may clear it.
    const env: Record<string, string> = { ...baseline, ...normalized };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === WINDOWS_NO_CWD_EXE_SEARCH_VAR.toUpperCase()) delete env[key];
    }
    return { ...env, [WINDOWS_NO_CWD_EXE_SEARCH_VAR]: '1' };
  }
  return { ...baseline, ...normalized };
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/** Shape check only, so the bootstrap process accepts a custom provider without loading its config. */
function isProvider(value: unknown): value is CliAgentType {
  return isProviderName(value);
}

function identityMatches(value: unknown, expected: WorkerLaunchIdentity): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<WorkerLaunchIdentity>;
  return record.schema_version === WORKER_LAUNCH_SCHEMA_VERSION
    && record.attempt_id === expected.attempt_id
    && record.nonce === expected.nonce
    && record.instance_id === expected.instance_id
    && record.team_name === expected.team_name
    && record.worker_name === expected.worker_name
    && record.pane_id === expected.pane_id
    && record.provider === expected.provider
    && record.created_at === expected.created_at;
}

function isValidIdentity(value: unknown): value is WorkerLaunchIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<WorkerLaunchIdentity>;
  return record.schema_version === WORKER_LAUNCH_SCHEMA_VERSION
    && isUuid(record.attempt_id)
    && isUuid(record.nonce)
    && isValidTeamInstanceId(record.instance_id)
    && isExactText(record.team_name)
    && isExactText(record.worker_name)
    && isExactText(record.pane_id)
    && isProvider(record.provider)
    && typeof record.created_at === 'string'
    && Number.isFinite(Date.parse(record.created_at));
}

function isValidLaunchContext(value: unknown): value is WorkerLaunchContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<WorkerLaunchContext>;
  if (record.kind === 'initial') return true;
  return record.kind === 'recovery'
    && isExactText(record.recovery_id)
    && Number.isSafeInteger(record.replacement_generation)
    && Number(record.replacement_generation) >= 1
    && isExactText(record.pane_attempt_id);
}

function identityOf(attempt: WorkerLaunchIdentity): WorkerLaunchIdentity {
  return {
    schema_version: attempt.schema_version,
    attempt_id: attempt.attempt_id,
    nonce: attempt.nonce,
    instance_id: attempt.instance_id,
    team_name: attempt.team_name,
    worker_name: attempt.worker_name,
    pane_id: attempt.pane_id,
    provider: attempt.provider,
    created_at: attempt.created_at,
  };
}

function completionBindingOf(spec: WorkerLaunchBootstrapSpec): WorkerLaunchCompletionBinding {
  return {
    ...identityOf(spec),
    containment_nonce: spec.containment_nonce,
    authority_digest: spec.authority_digest,
  };
}

function isValidCompletionBinding(value: unknown): value is WorkerLaunchCompletionBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const identityValid = isValidIdentity(record);
  const containmentNonce = record.containment_nonce;
  const authorityDigest = record.authority_digest;
  return identityValid
    && isExactText(containmentNonce)
    && typeof authorityDigest === 'string'
    && /^[0-9a-f]{64}$/.test(authorityDigest);
}

function completionRecordTemplate(binding: WorkerLaunchCompletionBinding, exitCode: string): string {
  const sentinel = '__WORKER_LAUNCH_EXIT__';
  const serialized = JSON.stringify({
    ...identityOf(binding),
    kind: 'worker_launch_provider_completion',
    containment_nonce: binding.containment_nonce,
    authority_digest: binding.authority_digest,
    exit_code: sentinel,
  });
  return serialized.replace(
    `"exit_code":${JSON.stringify(sentinel)}`,
    `"exit_code":${exitCode}`,
  );
}

function parseProviderCompletionExitCode(
  raw: string,
  binding?: WorkerLaunchCompletionBinding,
): number | undefined {
  if (!binding) {
    const normalized = raw.trim();
    if (!/^\d+$/.test(normalized)) return undefined;
    const exitCode = Number(normalized);
    return Number.isSafeInteger(exitCode) && exitCode >= 0 ? exitCode : undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Partial<WorkerLaunchProviderCompletion>;
  if (!identityMatches(record, binding)
    || record.kind !== 'worker_launch_provider_completion'
    || record.containment_nonce !== binding.containment_nonce
    || record.authority_digest !== binding.authority_digest
    || !Number.isSafeInteger(record.exit_code)
    || Number(record.exit_code) < 0) return undefined;
  return Number(record.exit_code);
}

/** Read one launch-owned completion marker, or an unbound numeric marker for
 * generic process-wrapper callers that have no worker launch identity. */
export async function readProviderCompletionExitCode(
  path: string,
  binding?: WorkerLaunchCompletionBinding,
): Promise<number | undefined> {
  try {
    return parseProviderCompletionExitCode(await readFile(path, 'utf8'), binding);
  } catch {
    return undefined;
  }
}

async function readJson(path: string): Promise<JsonReadResult> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable' };
  }
  try {
    return { kind: 'value', value: JSON.parse(text) as unknown };
  } catch {
    return { kind: 'malformed' };
  }
}

async function isCurrentLaunchIdentity(currentPath: string, identity: WorkerLaunchIdentity): Promise<boolean> {
  const current = await readJson(currentPath);
  return current.kind === 'value' && identityMatches(current.value, identity);
}

async function writeExclusiveAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  const handle = await open(candidate, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(candidate, path);
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
}

async function writeExclusiveTextAtomic(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  const handle = await open(candidate, 'wx', 0o600);
  try {
    await handle.writeFile(value, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(candidate, path);
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
}

/**
 * Persists the pane process tree capture of a launch attempt next to its retirement record (see retireAndCleanupCurrentWorkerLaunchAttempt),
 * replacing an earlier one in one step. A caller that reads the tree before it asks the worker to exit calls this too, so the capture is on
 * disk before the worker can exit and leave it as the only copy. false when it could not be written.
 */
export async function persistWorkerLaunchFencedCapture(attempt: WorkerLaunchAttempt, capture: unknown): Promise<boolean> {
  const path = `${attempt.decisionPath}.retired.fenced-capture`;
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  try {
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(candidate, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({
        ...identityOf(attempt), kind: 'worker_launch_fenced_capture', capture, written_at: new Date().toISOString(),
      }), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(candidate, path);
    return true;
  } catch {
    await unlink(candidate).catch(() => undefined);
    return false;
  }
}

/**
 * Adds to the persisted capture of a launch attempt (a list) what it does not hold yet, keeping what it holds: a caller that reads the tree
 * before it asks the worker to exit adds it here, and a retry of a shutdown must not drop what an earlier run persisted. false when the
 * persisted capture is not a list or the write failed.
 */
export async function addToWorkerLaunchFencedCapture(attempt: WorkerLaunchAttempt, items: unknown[]): Promise<boolean> {
  const earlier = await readJson(`${attempt.decisionPath}.retired.fenced-capture`);
  let held: unknown[] = [];
  if (earlier.kind === 'malformed' || earlier.kind === 'unreadable') return false;
  if (earlier.kind === 'value') {
    const record = earlier.value as { kind?: unknown; capture?: unknown };
    if (!identityMatches(earlier.value, attempt) || record.kind !== 'worker_launch_fenced_capture' || !Array.isArray(record.capture)) return false;
    held = record.capture;
  }
  const known = new Set(held.map((item) => JSON.stringify(item)));
  const added = items.filter((item) => !known.has(JSON.stringify(item)));
  return added.length === 0 || await persistWorkerLaunchFencedCapture(attempt, [...held, ...added]);
}

/**
 * Removes the capture a caller persisted for an attempt that was not retired: the operation that wrote it ended without the provider being
 * terminated (a rejected shutdown, a scale down that stopped before its effects), so a later run must not signal what it names. Once the
 * attempt is retired the capture is what a retry needs and stays.
 */
export async function discardWorkerLaunchFencedCapture(attempt: WorkerLaunchAttempt): Promise<void> {
  if (existsSync(`${attempt.decisionPath}.retired`)) return;
  await unlink(`${attempt.decisionPath}.retired.fenced-capture`).catch(() => undefined);
}

const DECIMAL_INTEGER_TEXT = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

function parseExactInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const negative = trimmed.startsWith('-');
  const magnitude = negative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  const match = DECIMAL_INTEGER_TEXT.exec(magnitude);
  if (!match) return null;
  const integerDigits = match[1] ?? '';
  const fractionDigits = match[2] ?? match[3] ?? '';
  const exponent = match[4] === undefined ? 0 : Number(match[4]);
  const shift = fractionDigits.length - exponent;
  if (shift > 0) {
    const significand = integerDigits + fractionDigits;
    if (/[1-9]/.test(significand)) {
      const trailingZeros = significand.length - significand.replace(/0+$/, '').length;
      if (trailingZeros < shift) return null;
    }
  }
  const parsed = (negative ? -1 : 1) * Number(magnitude);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function resolvePositiveInteger(value: string | undefined, fallback: number): number {
  if (value == null || value.trim() === '') return fallback;
  const parsed = parseExactInteger(value);
  return parsed !== null && parsed > 0 ? parsed : fallback;
}

export async function prepareWorkerLaunchAttempt(input: {
  cwd: string;
  teamName: string;
  workerName: string;
  instanceId: string;
  paneId: string;
  provider: CliAgentType;
  runtimeCliPath: string;
  context?: WorkerLaunchContext;
}): Promise<WorkerLaunchAttempt> {
  const instanceId = input.instanceId;
  if (!isValidTeamInstanceId(instanceId)) throw new Error('worker_launch_instance_id_invalid');
  const attemptId = randomUUID();
  const identity: WorkerLaunchIdentity = {
    schema_version: WORKER_LAUNCH_SCHEMA_VERSION,
    attempt_id: attemptId,
    nonce: randomUUID(),
    instance_id: instanceId,
    team_name: input.teamName,
    worker_name: input.workerName,
    pane_id: input.paneId,
    provider: input.provider,
    created_at: new Date().toISOString(),
  };
  const attempt: WorkerLaunchAttempt = {
    ...identity,
    currentPath: absPath(input.cwd, TeamPaths.workerLaunchCurrent(input.teamName, input.workerName)),
    expectedPath: absPath(input.cwd, TeamPaths.workerLaunchExpected(input.teamName, input.workerName, attemptId)),
    ackPath: absPath(input.cwd, TeamPaths.workerLaunchAck(input.teamName, input.workerName, attemptId)),
    decisionPath: absPath(input.cwd, TeamPaths.workerLaunchDecision(input.teamName, input.workerName, attemptId)),
    startedPath: absPath(input.cwd, TeamPaths.workerLaunchStarted(input.teamName, input.workerName, attemptId)),
    transportOwnerPath: absPath(input.cwd, TeamPaths.workerLaunchTransportOwner(input.teamName, input.workerName, attemptId)),
    bootstrapDescriptorPath: absPath(input.cwd, TeamPaths.workerLaunchBootstrapDescriptor(input.teamName, input.workerName, attemptId)),
    wrapperPath: absPath(input.cwd, TeamPaths.workerLaunchWrapper(input.teamName, input.workerName, attemptId)),
    transportCleanupCompletePath: absPath(input.cwd, TeamPaths.workerLaunchTransportCleanupComplete(input.teamName, input.workerName, attemptId)),
    runtimeCliPath: input.runtimeCliPath,
    ...(input.context ? { context: input.context } : {}),
  };
  if (existsSync(attempt.expectedPath) || existsSync(attempt.ackPath)
    || existsSync(attempt.decisionPath) || existsSync(attempt.startedPath)
    || existsSync(attempt.transportOwnerPath) || existsSync(attempt.bootstrapDescriptorPath)
    || existsSync(attempt.wrapperPath) || existsSync(attempt.transportCleanupCompletePath)) {
    throw new Error('worker_launch_attempt_path_conflict');
  }
  await writeExclusiveAtomic(attempt.expectedPath, identity);
  try {
    await withFileLock(lockPathFor(attempt.currentPath), async () => {
      await atomicWriteJson(
        attempt.currentPath,
        {
          ...identity,
          runtime_cli_path: input.runtimeCliPath,
          ...(input.context ? { context: input.context } : {}),
        },
      );
    });
  } catch (error) {
    await unlink(attempt.expectedPath).catch(() => undefined);
    throw error;
  }
  return attempt;
}

/**
 * The launch attempt a record names. A missing or malformed record is null. An unreadable one is null too, unless `throwIfUnreadable` is set:
 * then it throws WORKER_LAUNCH_RECORD_UNREADABLE, so a caller that must not treat the attempt as absent can refuse.
 */
export async function loadWorkerLaunchAttempt(
  input: {
    cwd: string;
    teamName: string;
    workerName: string;
    instanceId: string;
    paneId: string;
    provider: CliAgentType;
    attemptId: string;
    runtimeCliPath: string;
  },
  options: { throwIfUnreadable?: boolean } = {},
): Promise<WorkerLaunchAttempt | null> {
  if (!isValidTeamInstanceId(input.instanceId)) return null;
  const expectedPath = absPath(input.cwd, TeamPaths.workerLaunchExpected(input.teamName, input.workerName, input.attemptId));
  const expected = await readJson(expectedPath);
  if (expected.kind === 'unreadable' && options.throwIfUnreadable) throw new Error(WORKER_LAUNCH_RECORD_UNREADABLE);
  if (expected.kind !== 'value' || !isValidIdentity(expected.value)) return null;
  const identity = expected.value;
  if (identity.attempt_id !== input.attemptId || identity.team_name !== input.teamName
    || identity.instance_id !== input.instanceId || identity.worker_name !== input.workerName || identity.pane_id !== input.paneId
    || identity.provider !== input.provider) return null;
  return {
    ...identity,
    currentPath: absPath(input.cwd, TeamPaths.workerLaunchCurrent(input.teamName, input.workerName)),
    expectedPath,
    ackPath: absPath(input.cwd, TeamPaths.workerLaunchAck(input.teamName, input.workerName, input.attemptId)),
    decisionPath: absPath(input.cwd, TeamPaths.workerLaunchDecision(input.teamName, input.workerName, input.attemptId)),
    startedPath: absPath(input.cwd, TeamPaths.workerLaunchStarted(input.teamName, input.workerName, input.attemptId)),
    transportOwnerPath: absPath(input.cwd, TeamPaths.workerLaunchTransportOwner(input.teamName, input.workerName, input.attemptId)),
    bootstrapDescriptorPath: absPath(input.cwd, TeamPaths.workerLaunchBootstrapDescriptor(input.teamName, input.workerName, input.attemptId)),
    wrapperPath: absPath(input.cwd, TeamPaths.workerLaunchWrapper(input.teamName, input.workerName, input.attemptId)),
    transportCleanupCompletePath: absPath(input.cwd, TeamPaths.workerLaunchTransportCleanupComplete(input.teamName, input.workerName, input.attemptId)),
    runtimeCliPath: input.runtimeCliPath,
  };
}

export function isValidCurrentWorkerLaunchRecord(
  value: unknown,
): value is WorkerLaunchIdentity & { runtime_cli_path: string; context?: WorkerLaunchContext } {
  if (!isValidIdentity(value)) return false;
  const record = value as WorkerLaunchIdentity & { runtime_cli_path?: unknown; context?: unknown };
  return isExactText(record.runtime_cli_path)
    && (record.context === undefined || isValidLaunchContext(record.context));
}

interface CurrentWorkerLaunchInput {
  cwd: string;
  teamName: string;
  workerName: string;
  instanceId: string;
  provider: CliAgentType;
}

/** Reads the attempt the shared pointer names, under the pointer lock, without requiring an acceptance or a provider record. */
async function readPendingWorkerLaunchAttemptUnlocked(
  input: CurrentWorkerLaunchInput,
  currentPath: string,
): Promise<WorkerLaunchAttempt | 'absent' | 'invalid'> {
  const current = await readJson(currentPath);
  if (current.kind === 'absent') return 'absent';
  if (current.kind !== 'value' || !isValidCurrentWorkerLaunchRecord(current.value)) return 'invalid';
  const record = current.value;
  if (record.team_name !== input.teamName || record.instance_id !== input.instanceId || record.worker_name !== input.workerName
    || record.provider !== input.provider) return 'invalid';
  const attempt = await loadWorkerLaunchAttempt({
    cwd: input.cwd,
    teamName: input.teamName,
    workerName: input.workerName,
    instanceId: input.instanceId,
    paneId: record.pane_id,
    provider: input.provider,
    attemptId: record.attempt_id,
    runtimeCliPath: record.runtime_cli_path,
  });
  if (!attempt || !await isCurrentLaunchIdentity(currentPath, attempt)) return 'invalid';
  return {
    ...attempt,
    ...(record.context ? { context: record.context } : {}),
  };
}

/**
 * The pending attempt of a worker's shared pointer: any start the pointer names, accepted or not, with or without a provider record.
 * 'absent' when there is no pointer; 'invalid' for a malformed, foreign, or unreadable pointer. Use it to end an earlier start.
 */
export async function loadPendingWorkerLaunchAttempt(
  input: CurrentWorkerLaunchInput,
): Promise<WorkerLaunchAttempt | 'absent' | 'invalid'> {
  if (!isValidTeamInstanceId(input.instanceId)) return 'invalid';
  const currentPath = absPath(input.cwd, TeamPaths.workerLaunchCurrent(input.teamName, input.workerName));
  try {
    return await withFileLock(lockPathFor(currentPath), () => readPendingWorkerLaunchAttemptUnlocked(input, currentPath));
  } catch {
    return 'invalid';
  }
}

export async function loadCurrentWorkerLaunchAttempt(input: CurrentWorkerLaunchInput): Promise<WorkerLaunchAttempt | null> {
  if (!isValidTeamInstanceId(input.instanceId)) return null;
  const currentPath = absPath(input.cwd, TeamPaths.workerLaunchCurrent(input.teamName, input.workerName));
  try {
    return await withFileLock(lockPathFor(currentPath), async () => {
      const attempt = await readPendingWorkerLaunchAttemptUnlocked(input, currentPath);
      if (attempt === 'absent' || attempt === 'invalid') return null;
      if (!await isWorkerLaunchAttemptAccepted(attempt)
        || !await isWorkerLaunchProviderStarted(attempt)) return null;
      return attempt;
    });
  } catch {
    return null;
  }
}

export function buildWorkerLaunchBootstrapSpec(
  attempt: WorkerLaunchAttempt,
  providerArgv: string[],
  cwd: string,
  options: { releaseAfterSpawn?: boolean; providerEnv?: NodeJS.ProcessEnv | Record<string, string>; platform?: NodeJS.Platform; binaryAttestation?: WorkerBinaryAttestation; envPassthrough?: readonly string[] } = {},
): WorkerLaunchBootstrapSpec {
  if (!isValidIdentity(attempt)) throw new Error('worker_launch_attempt_identity_invalid');
  if (options.binaryAttestation !== undefined && !isWorkerBinaryAttestation(options.binaryAttestation)) {
    throw new Error('worker_launch_binary_attestation_invalid');
  }
  const attestationRequired = isWorkerBinaryAttestEnabled();
  // The Windows supervisor runs a batch provider through cmd.exe; refuse an
  // argv that cmd could not carry intact before anything is launched.
  if ((options.platform ?? process.platform) === 'win32' && providerArgv[0] && isWindowsBatchProvider(providerArgv[0])) {
    buildWindowsBatchProviderLine(providerArgv);
  }
  const providerEnv = normalizeProviderEnvironment(options.providerEnv, options.platform ?? process.platform);
  const names = options.envPassthrough ?? parseEnvPassthrough(process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH);
  // Refuses an invalid or reserved name before anything is launched; no value is read here.
  buildProviderEnvironment({}, {}, options.platform ?? process.platform, names);
  const envPassthrough = names.length > 0 ? [...names] : undefined;
  const absoluteCwd = resolve(cwd);
  const containmentNonce = randomUUID();
  const supervisorSourceSha256 = createHash('sha256').update(buildWindowsSupervisorSource(), 'utf8').digest('hex');
  return {
    ...identityOf(attempt),
    current_path: attempt.currentPath,
    expected_path: attempt.expectedPath,
    ack_path: attempt.ackPath,
    decision_path: attempt.decisionPath,
    started_path: attempt.startedPath,
    transport_owner_path: attempt.transportOwnerPath,
    bootstrap_descriptor_path: attempt.bootstrapDescriptorPath,
    wrapper_path: attempt.wrapperPath,
    transport_cleanup_complete_path: attempt.transportCleanupCompletePath,
    provider_argv: [...providerArgv],
    provider_env: providerEnv,
    ...(envPassthrough ? { env_passthrough: envPassthrough } : {}),
    ...(options.binaryAttestation ? { binary_attestation: options.binaryAttestation } : {}),
    ...(attestationRequired ? { binary_attestation_required: true as const } : {}),
    cwd: absoluteCwd,
    decision_timeout_ms: resolvePositiveInteger(process.env.OMC_TEAM_START_ACK_DECISION_TIMEOUT_MS, DEFAULT_DECISION_TIMEOUT_MS),
    release_after_spawn: options.releaseAfterSpawn === true,
    containment_nonce: containmentNonce,
    authority_digest: canonicalAuthorityDigest({ identity: attempt, providerArgv, providerEnv, cwd: absoluteCwd, containmentNonce, supervisorSourceSha256, binaryAttestation: options.binaryAttestation, attestationRequired, envPassthrough }),
    supervisor_source_sha256: supervisorSourceSha256,
  };
}

function attemptTransportPathsAreDeterministic(attempt: WorkerLaunchAttempt): boolean {
  const expectedRoot = dirname(attempt.expectedPath);
  return isDeterministicTransportPath(attempt.expectedPath, attempt.transportOwnerPath, 'transport-owner.json')
    && isDeterministicTransportPath(attempt.expectedPath, attempt.bootstrapDescriptorPath, WORKER_LAUNCH_BOOTSTRAP_DESCRIPTOR_FILE)
    && isDeterministicTransportPath(attempt.expectedPath, attempt.wrapperPath, 'launch.cmd')
    && isDeterministicTransportPath(attempt.expectedPath, attempt.transportCleanupCompletePath, 'transport-cleanup-complete.json')
    && resolve(attempt.expectedPath) === resolve(join(expectedRoot, 'expected.json'));
}

function transportOwnerMatches(value: unknown, attempt: WorkerLaunchIdentity, authorityDigest?: string): value is WorkerLaunchTransportOwner {
  if (!identityMatches(value, attempt)
    || typeof value !== 'object' || value === null
    || (value as { kind?: unknown }).kind !== WORKER_LAUNCH_TRANSPORT_OWNER_KIND) return false;
  return authorityDigest === undefined || (value as { authority_digest?: unknown }).authority_digest === authorityDigest;
}

function cleanupProofMatches(value: unknown, attempt: WorkerLaunchIdentity): value is WorkerLaunchTransportCleanupComplete {
  return identityMatches(value, attempt)
    && typeof value === 'object' && value !== null
    && (value as { kind?: unknown }).kind === WORKER_LAUNCH_TRANSPORT_CLEANUP_KIND
    && isExactText((value as { reason?: unknown }).reason)
    && typeof (value as { written_at?: unknown }).written_at === 'string'
    && Number.isFinite(Date.parse((value as { written_at: string }).written_at));
}

function windowsWrapperRelativePath(cwd: string, wrapperPath: string): string {
  const relativePath = relative(resolve(cwd), resolve(wrapperPath)).replace(/\//g, '\\');
  if (!relativePath || relativePath.startsWith('\\') || /^[A-Za-z]:/.test(relativePath)
    || !/^[A-Za-z0-9._\\-]+$/.test(relativePath)) {
    throw new Error('worker_launch_transport_relative_path_invalid');
  }
  return relativePath;
}

export function buildWorkerLaunchWrapper(attempt: WorkerLaunchAttempt, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const runtimeCli = quoteWindowsBatchFileArgument(attempt.runtimeCliPath);
    const nodeExecutable = quoteWindowsBatchFileArgument(process.execPath);
    return [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'set "OMC_WORKER_LAUNCH_SPEC_FILE=%~dp0bootstrap.json"',
      `${nodeExecutable} ${runtimeCli} --worker-launch`,
      'set "_OMC_WORKER_LAUNCH_EXIT=%ERRORLEVEL%"',
      'del /f /q "%~f0" >nul 2>&1',
      'endlocal & exit /b %_OMC_WORKER_LAUNCH_EXIT%',
      '',
    ].join('\r\n');
  }
  const runtimeCli = quotePosixShellArgument(attempt.runtimeCliPath);
  const nodeExecutable = quotePosixShellArgument(process.execPath);
  return [
    '#!/bin/sh',
    'set -u',
    'omc_wrapper_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'export OMC_WORKER_LAUNCH_SPEC_FILE="$omc_wrapper_dir/bootstrap.json"',
    `${nodeExecutable} ${runtimeCli} --worker-launch`,
    '_omc_exit=$?',
    'rm -f -- "$0"',
    'exit $_omc_exit',
    '',
  ].join('\n');
}

export function quotePosixShellArgument(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('worker_launch_provider_argv_invalid');
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export async function materializeWorkerLaunchTransport(input: {
  attempt: WorkerLaunchAttempt;
  providerArgv: string[];
  cwd: string;
  providerEnv?: NodeJS.ProcessEnv | Record<string, string>;
  releaseAfterSpawn?: boolean;
  platform?: NodeJS.Platform;
  binaryAttestation?: WorkerBinaryAttestation;
  envPassthrough?: readonly string[];
  /** Native-Windows delivery resolves a cwd-relative wrapper command. POSIX
   *  delivery launches the runtime CLI with OMC_WORKER_LAUNCH_SPEC_FILE, so
   *  the wrapper relative path is neither computed nor returned. */
  windowsDelivery?: boolean;
}): Promise<MaterializedWorkerLaunchTransport> {
  const { attempt } = input;
  if (!attemptTransportPathsAreDeterministic(attempt)) throw new Error('worker_launch_transport_paths_invalid');
  const spec = buildWorkerLaunchBootstrapSpec(attempt, input.providerArgv, input.cwd, {
    providerEnv: input.providerEnv,
    releaseAfterSpawn: input.releaseAfterSpawn,
    platform: input.platform,
    binaryAttestation: input.binaryAttestation,
    envPassthrough: input.envPassthrough,
  });
  const windowsDelivery = input.windowsDelivery !== false;
  const owner: WorkerLaunchTransportOwner = {
    ...identityOf(attempt),
    kind: WORKER_LAUNCH_TRANSPORT_OWNER_KIND,
    authority_digest: spec.authority_digest,
  };
  const wrapperRelativePath = windowsDelivery
    ? windowsWrapperRelativePath(input.cwd, attempt.wrapperPath)
    : '';
  const wrapper = buildWorkerLaunchWrapper(attempt, windowsDelivery ? 'win32' : input.platform ?? process.platform);
  let ownerCreated = false;
  let descriptorCreated = false;
  let wrapperCreated = false;
  try {
    await withFileLock(lockPathFor(attempt.currentPath), async () => {
      if (!await isCurrentLaunchIdentity(attempt.currentPath, attempt)
        || (await readJson(`${attempt.decisionPath}.retired`)).kind !== 'absent') {
        throw new Error('worker_launch_attempt_inactive');
      }
      const existingOwner = await readJson(attempt.transportOwnerPath);
      if (existingOwner.kind === 'malformed' || existingOwner.kind === 'unreadable'
        || (existingOwner.kind === 'value' && !transportOwnerMatches(existingOwner.value, attempt, spec.authority_digest))) {

        throw new Error('worker_launch_transport_owner_conflict');
      }
      if (existingOwner.kind === 'absent') {
        await writeExclusiveAtomic(attempt.transportOwnerPath, owner);
        ownerCreated = true;
      }
      if (existsSync(attempt.bootstrapDescriptorPath) || existsSync(attempt.wrapperPath)) {
        throw new Error('worker_launch_transport_path_conflict');
      }
      await writeExclusiveAtomic(attempt.bootstrapDescriptorPath, spec);
      descriptorCreated = true;
      await writeExclusiveTextAtomic(attempt.wrapperPath, wrapper);
      wrapperCreated = true;
    });
  } catch (error) {
    let cleanupVerified = true;
    if (wrapperCreated) {
      await unlink(attempt.wrapperPath).catch(() => { cleanupVerified = false; });
      cleanupVerified &&= !existsSync(attempt.wrapperPath);
    }
    if (descriptorCreated) {
      await unlink(attempt.bootstrapDescriptorPath).catch(() => { cleanupVerified = false; });
      cleanupVerified &&= !existsSync(attempt.bootstrapDescriptorPath);
    }
    if (ownerCreated) {
      await unlink(attempt.transportOwnerPath).catch(() => { cleanupVerified = false; });
      cleanupVerified &&= !existsSync(attempt.transportOwnerPath);
    }
    if (!cleanupVerified) {
      const cleanupError = new Error('worker_launch_transport_partial_cleanup_unverified');
      (cleanupError as { cause?: unknown }).cause = error;
      throw cleanupError;
    }
    throw error;
  }
  return {
    wrapperPath: attempt.wrapperPath,
    bootstrapDescriptorPath: attempt.bootstrapDescriptorPath,
    wrapperRelativePath,
    authorityDigest: spec.authority_digest,
  };
}

async function cleanupWorkerLaunchTransportUnlocked(
  attempt: WorkerLaunchAttempt,
  reason: string,
): Promise<boolean> {
  const owner = await readJson(attempt.transportOwnerPath);
  const proof = await readJson(attempt.transportCleanupCompletePath);
  if (owner.kind === 'malformed' || owner.kind === 'unreadable'
    || proof.kind === 'malformed' || proof.kind === 'unreadable') return false;
  if (owner.kind === 'value' && !transportOwnerMatches(owner.value, attempt)) return false;
  if (proof.kind === 'value' && !cleanupProofMatches(proof.value, attempt)) return false;
  const hasTransportFiles = existsSync(attempt.bootstrapDescriptorPath) || existsSync(attempt.wrapperPath);
  if (owner.kind === 'absent') {
    return !hasTransportFiles && (proof.kind === 'absent' || cleanupProofMatches(proof.value, attempt));
  }
  await unlink(attempt.bootstrapDescriptorPath).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  await unlink(attempt.wrapperPath).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  if (existsSync(attempt.bootstrapDescriptorPath) || existsSync(attempt.wrapperPath)) return false;
  if (proof.kind === 'absent') {
    await writeExclusiveAtomic(attempt.transportCleanupCompletePath, {
      ...identityOf(attempt),
      kind: WORKER_LAUNCH_TRANSPORT_CLEANUP_KIND,
      reason,
      written_at: new Date().toISOString(),
    });
  }
  const completed = await readJson(attempt.transportCleanupCompletePath);
  return completed.kind === 'value' && cleanupProofMatches(completed.value, attempt)
    && !existsSync(attempt.bootstrapDescriptorPath) && !existsSync(attempt.wrapperPath);
}

export async function cleanupWorkerLaunchTransport(attempt: WorkerLaunchAttempt, reason = 'transport_cleanup'): Promise<boolean> {
  if (!attemptTransportPathsAreDeterministic(attempt)) return false;
  try {
    return await withFileLock(
      lockPathFor(attempt.currentPath),
      () => cleanupWorkerLaunchTransportUnlocked(attempt, reason),
      { timeoutMs: 5_000, retryDelayMs: 10 },
    );
  } catch {
    return false;
  }
}

export async function readAndConsumeWorkerLaunchDescriptor(
  descriptorPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<unknown> {
  let parsed: unknown;
  let handle;
  try {
    handle = await open(descriptorPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('worker_launch_descriptor_invalid');
    parsed = JSON.parse(await handle.readFile('utf8')) as unknown;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('worker_launch_descriptor_')) throw error;
    throw new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'worker_launch_descriptor_missing' : 'worker_launch_descriptor_invalid');
  } finally {
    await handle?.close().catch(() => undefined);
  }
  if (!isValidBootstrapSpec(parsed, platform)) throw new Error('worker_launch_descriptor_invalid');
  const spec = parsed;
  if (resolve(descriptorPath) !== resolve(spec.bootstrap_descriptor_path)) throw new Error('worker_launch_descriptor_path_mismatch');
  const owner = await readJson(spec.transport_owner_path);
  if (owner.kind !== 'value' || !transportOwnerMatches(owner.value, spec, spec.authority_digest) || !existsSync(spec.wrapper_path)) throw new Error('worker_launch_descriptor_owner_invalid');

  try {
    await withFileLock(lockPathFor(spec.current_path), async () => {
      const currentOwner = await readJson(spec.transport_owner_path);
      if (currentOwner.kind !== 'value' || !transportOwnerMatches(currentOwner.value, spec, spec.authority_digest)
        || !await isCurrentLaunchIdentity(spec.current_path, spec)
        || (await readJson(`${spec.decision_path}.retired`)).kind !== 'absent') throw new Error('worker_launch_descriptor_owner_invalid');

      await unlink(descriptorPath);
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('worker_launch_descriptor_')) throw error;
    throw new Error('worker_launch_descriptor_remove_failed');
  }
  return spec;
}

async function publishDecision(
  attempt: WorkerLaunchAttempt,
  decision: WorkerLaunchDecision['decision'],
  reason: string,
): Promise<boolean> {
  const record: WorkerLaunchDecision = {
    ...identityOf(attempt),
    kind: 'worker_launch_decision',
    decision,
    reason,
    written_at: new Date().toISOString(),
  };
  try {
    await writeExclusiveAtomic(attempt.decisionPath, record);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = await readJson(attempt.decisionPath);
    return existing.kind === 'value'
      && identityMatches(existing.value, attempt)
      && (existing.value as Partial<WorkerLaunchDecision>).kind === 'worker_launch_decision'
      && (existing.value as Partial<WorkerLaunchDecision>).decision === decision;
  }
}

export async function revokeWorkerLaunchAttempt(attempt: WorkerLaunchAttempt, reason: string): Promise<boolean> {
  return publishDecision(attempt, 'revoked', reason).catch(() => false);
}

async function rejectWorkerLaunchAttempt(
  attempt: WorkerLaunchAttempt,
  reason: Exclude<WorkerLaunchAcceptance, { ok: true }>['reason'],
): Promise<WorkerLaunchAcceptance> {
  return await revokeWorkerLaunchAttempt(attempt, reason)
    ? { ok: false, reason }
    : { ok: false, reason: 'decision_conflict' };
}

function acknowledgementResult(value: unknown, attempt: WorkerLaunchAttempt): WorkerLaunchAcceptance | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'ack_malformed' };
  const record = value as Partial<WorkerLaunchAcknowledgement>;
  if (record.kind !== 'worker_launch_ack' || typeof record.written_at !== 'string'
    || !Number.isFinite(Date.parse(record.written_at))) return { ok: false, reason: 'ack_malformed' };
  return identityMatches(record, attempt) ? null : { ok: false, reason: 'ack_mismatch' };
}

function isValidWorkerLaunchAcknowledgement(
  read: JsonReadResult,
  attempt: WorkerLaunchAttempt,
): boolean {
  return read.kind === 'value' && acknowledgementResult(read.value, attempt) === null;
}

async function acceptObservedAcknowledgement(
  attempt: WorkerLaunchAttempt,
  read: JsonReadResult,
): Promise<WorkerLaunchAcceptance | null> {
  // An unreadable acknowledgement is not yet one: the wait goes on, and a final read that still fails times out.
  if (read.kind === 'absent' || read.kind === 'unreadable') return null;
  if (read.kind === 'malformed') return { ok: false, reason: 'ack_malformed' };
  const invalid = acknowledgementResult(read.value, attempt);
  if (invalid) return invalid;
  try {
    return await withFileLock(lockPathFor(attempt.currentPath), async () => {
      if (!await isCurrentLaunchIdentity(attempt.currentPath, attempt)) {
        return { ok: false, reason: 'attempt_superseded' } as WorkerLaunchAcceptance;
      }
      return await publishDecision(attempt, 'accepted', 'ack_valid')
        ? { ok: true } as WorkerLaunchAcceptance
        : { ok: false, reason: 'decision_conflict' } as WorkerLaunchAcceptance;
    });
  } catch {
    return { ok: false, reason: 'decision_conflict' };
  }
}

export async function awaitWorkerLaunchAcknowledgement(
  attempt: WorkerLaunchAttempt,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {},
): Promise<WorkerLaunchAcceptance> {
  const expected = await readJson(attempt.expectedPath);
  if (expected.kind !== 'value' || !identityMatches(expected.value, attempt)) {
    return rejectWorkerLaunchAttempt(attempt, 'expected_record_invalid');
  }
  const timeoutMs = options.timeoutMs ?? resolvePositiveInteger(process.env.OMC_TEAM_START_ACK_TIMEOUT_MS, DEFAULT_ACK_TIMEOUT_MS);
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await acceptObservedAcknowledgement(attempt, await readJson(attempt.ackPath));
    if (result) {
      return result.ok ? result : rejectWorkerLaunchAttempt(attempt, result.reason);
    }
    await sleep(pollIntervalMs);
  }
  const finalResult = await acceptObservedAcknowledgement(attempt, await readJson(attempt.ackPath));
  if (finalResult) {
    return finalResult.ok ? finalResult : rejectWorkerLaunchAttempt(attempt, finalResult.reason);
  }
  return rejectWorkerLaunchAttempt(attempt, 'ack_timeout');
}

export async function isWorkerLaunchAttemptAccepted(attempt: WorkerLaunchAttempt): Promise<boolean> {
  const decision = await readJson(attempt.decisionPath);
  return decision.kind === 'value'
    && identityMatches(decision.value, attempt)
    && (decision.value as Partial<WorkerLaunchDecision>).kind === 'worker_launch_decision'
    && (decision.value as Partial<WorkerLaunchDecision>).decision === 'accepted';
}

export async function isWorkerLaunchAttemptCurrent(attempt: WorkerLaunchAttempt): Promise<boolean> {
  try {
    return await withFileLock(lockPathFor(attempt.currentPath), () => isCurrentLaunchIdentity(attempt.currentPath, attempt));
  } catch {
    return false;
  }
}

export async function withWorkerLaunchAttemptFence<T>(
  attempt: WorkerLaunchAttempt,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return await withFileLock(lockPathFor(attempt.currentPath), async () => {
      if (!await isCurrentLaunchIdentity(attempt.currentPath, attempt)
        || !await isWorkerLaunchAttemptAccepted(attempt)) return { ok: false as const };
      return { ok: true as const, value: await fn() };
    });
  } catch {
    return { ok: false };
  }
}

export async function retireWorkerLaunchAttempt(
  attempt: WorkerLaunchAttempt,
  reason: string,
): Promise<boolean> {
  const retiredPath = `${attempt.decisionPath}.retired`;
  try {
    return await withFileLock(lockPathFor(attempt.currentPath), async () => {
      const existing = await readJson(retiredPath);
      if (existing.kind === 'value') {
        if (!identityMatches(existing.value as Partial<WorkerLaunchIdentity>, attempt)) return false;
      } else if (existing.kind === 'malformed' || existing.kind === 'unreadable') {
        return false;
      } else {
        await writeExclusiveAtomic(retiredPath, {
          ...identityOf(attempt),
          kind: 'worker_launch_retired',
          reason,
          written_at: new Date().toISOString(),
        });
      }
      if (!await cleanupWorkerLaunchTransportUnlocked(attempt, reason)) return false;
      if (await isCurrentLaunchIdentity(attempt.currentPath, attempt)) {
        await unlink(attempt.currentPath).catch(() => {});
      }
      return true;
    }, { timeoutMs: 5_000, retryDelayMs: 10 });
  } catch {
    return false;
  }
}

/**
 * `beforeProviderTermination` runs under the launch lock once the attempt is current and accepted and its retirement is recorded, right
 * before the provider is terminated, and only on the path that reaches the termination: the boundary a caller reads the process tree of the
 * worker's pane at, because a descendant that left the provider's process group is no longer below the pane's root once the provider is
 * gone, and one the worker started while the caller waited for this lock is in no read taken before it. It is awaited, and an error it
 * throws changes nothing: a failed read must not keep the provider alive or fail the retirement.
 * What it returns (JSON data, undefined or null for nothing) is the capture to persist: it is written next to the retirement record before the
 * provider is terminated, so a leader interrupted after the termination and before `cleanup` has used the capture does not lose it. A capture
 * a caller persisted earlier (persistWorkerLaunchFencedCapture, before it asked the worker to exit) or a run before this one left is passed
 * back to the hook as its argument: the provider may be gone by then, so a read taken now can miss the descendants that left its process
 * group, and it may still be live (the termination failed), so the hook reads again and returns what is to replace the file, the old
 * identities included. A capture that cannot be written stops the retirement before the provider is terminated when
 * paneTreeCaptureRequired() (OMC_TEAM_KILL_PANE_TREE=1); otherwise a warning is written and the termination goes on with the trees in memory.
 * The file goes once `cleanup` has succeeded.
 */
export async function retireAndCleanupCurrentWorkerLaunchAttempt(
  attempt: WorkerLaunchAttempt,
  reason: string,
  cleanup: () => Promise<boolean>,
  beforeProviderTermination?: (persisted?: unknown) => Promise<unknown>,
): Promise<boolean> {
  const retiredPath = `${attempt.decisionPath}.retired`;
  const fencedCapturePath = `${retiredPath}.fenced-capture`;
  const cleanupCompletePath = `${retiredPath}.cleanup-complete`;
  const finalizeCleanupUnlocked = (): Promise<WorkerLaunchRetirementFinalizeState> =>
    finishWorkerLaunchRetirementCleanupUnlocked(attempt);
  const finalizeCleanup = async (): Promise<WorkerLaunchRetirementFinalizeState> => {
    try {
      return await withFileLock(
        lockPathFor(attempt.currentPath),
        finalizeCleanupUnlocked,
        { timeoutMs: 10_000, retryDelayMs: 10 },
      );
    } catch {
      return 'failed';
    }
  };
  const existingCleanup = await readWorkerLaunchRetirementCleanupState(attempt);
  if (existingCleanup === 'valid') {
    return await finalizeCleanup() === 'complete';
  }
  if (existingCleanup === 'invalid') return false;
  try {
    return await withFileLock(lockPathFor(attempt.currentPath), async () => {
      if (!await isCurrentLaunchIdentity(attempt.currentPath, attempt)) {
        return await finalizeCleanupUnlocked() === 'complete';
      }
      if (!await isWorkerLaunchAttemptAccepted(attempt)) return false;
      const existing = await readJson(retiredPath);
      if (existing.kind === 'value') {
        if (!identityMatches(existing.value as Partial<WorkerLaunchIdentity>, attempt)) return false;
      } else if (existing.kind === 'malformed' || existing.kind === 'unreadable') {
        return false;
      } else {
        await writeExclusiveAtomic(retiredPath, {
          ...identityOf(attempt), kind: 'worker_launch_retired', reason, written_at: new Date().toISOString(),
        });
      }
      if (beforeProviderTermination) {
        const earlier = await readJson(fencedCapturePath);
        const persisted = earlier.kind === 'value'
          && identityMatches(earlier.value, attempt)
          && (earlier.value as { kind?: unknown }).kind === 'worker_launch_fenced_capture'
          ? (earlier.value as { capture?: unknown }).capture
          : undefined;
        let capture: unknown;
        try { capture = await beforeProviderTermination(persisted); } catch { /* a failed read does not hold up the termination */ }
        if (capture !== undefined && capture !== null && !await persistWorkerLaunchFencedCapture(attempt, capture)) {
          // a capture that could be lost is not taken into the termination of the provider when the switch requires it
          if (paneTreeCaptureRequired()) return false;
          console.warn(`[OMC] The process list of ${attempt.worker_name} could not be saved; closing continues.`);
        }
      }
      if (!await terminateWorkerLaunchProvider(attempt)) return false;
      if (!await cleanup()) return false;
      await unlink(fencedCapturePath).catch(() => undefined);
      if (!await cleanupWorkerLaunchTransportUnlocked(attempt, reason)) return false;
      const completed = await readJson(cleanupCompletePath);
      if (completed.kind === 'absent') {
        await writeExclusiveAtomic(cleanupCompletePath, {
          ...identityOf(attempt), kind: 'worker_launch_cleanup_complete', reason, written_at: new Date().toISOString(),
        });
      } else if (completed.kind !== 'value'
        || !identityMatches(completed.value as Partial<WorkerLaunchIdentity>, attempt)
        || (completed.value as { kind?: unknown }).kind !== 'worker_launch_cleanup_complete') return false;
      return await finalizeCleanupUnlocked() === 'complete';
    }, { timeoutMs: 10_000, retryDelayMs: 10 });
  } catch {
    return false;
  }
}

export async function isWorkerLaunchRetirementPending(
  attempt: WorkerLaunchAttempt,
): Promise<boolean> {
  if (!isValidIdentity(attempt)) return false;
  try {
    return await readWorkerLaunchRetirementState(attempt) === 'valid'
      && await readWorkerLaunchRetirementCleanupState(attempt) !== 'invalid';
  } catch {
    return false;
  }
}

type WorkerLaunchRetirementCleanupState = 'absent' | 'valid' | 'invalid';

type WorkerLaunchRetirementState = 'absent' | 'valid' | 'invalid';

type WorkerLaunchRetirementFinalizeState = 'complete' | 'pending' | 'failed';

async function readWorkerLaunchRetirementState(
  attempt: WorkerLaunchAttempt,
): Promise<WorkerLaunchRetirementState> {
  const retired = await readJson(`${attempt.decisionPath}.retired`);
  if (retired.kind === 'absent') return 'absent';
  if (retired.kind !== 'value'
    || !identityMatches(retired.value as Partial<WorkerLaunchIdentity>, attempt)
    || (retired.value as { kind?: unknown }).kind !== 'worker_launch_retired'
    || !isExactText((retired.value as { reason?: unknown }).reason)
    || typeof (retired.value as { written_at?: unknown }).written_at !== 'string'
    || !Number.isFinite(Date.parse((retired.value as { written_at: string }).written_at))) return 'invalid';
  return 'valid';
}

async function readWorkerLaunchRetirementCleanupState(
  attempt: WorkerLaunchAttempt,
): Promise<WorkerLaunchRetirementCleanupState> {
  const completed = await readJson(`${attempt.decisionPath}.retired.cleanup-complete`);
  if (completed.kind === 'absent') return 'absent';
  if (completed.kind !== 'value'
    || !identityMatches(completed.value as Partial<WorkerLaunchIdentity>, attempt)
    || (completed.value as { kind?: unknown }).kind !== 'worker_launch_cleanup_complete') return 'invalid';
  return 'valid';
}

async function finishWorkerLaunchRetirementCleanupUnlocked(
  attempt: WorkerLaunchAttempt,
): Promise<WorkerLaunchRetirementFinalizeState> {
  const cleanupState = await readWorkerLaunchRetirementCleanupState(attempt);
  if (cleanupState === 'absent') return 'pending';
  if (cleanupState === 'invalid') return 'failed';
  const current = await readJson(attempt.currentPath);
  if (current.kind === 'absent') return 'complete';
  if (current.kind !== 'value') return 'failed';
  // A successor owns the shared pointer now; never remove it as part of the
  // older attempt's retry. A failed unlink remains failed so the caller can
  // retry only this finalization without repeating provider or pane cleanup.
  if (!identityMatches(current.value, attempt)) return 'complete';
  try {
    await unlink(attempt.currentPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'failed';
  }
  const remaining = await readJson(attempt.currentPath);
  if (remaining.kind === 'absent') return 'complete';
  return remaining.kind === 'value' && !identityMatches(remaining.value, attempt)
    ? 'complete'
    : 'failed';
}

function isValidProcessStartIdentity(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 1024) return false;
  if (/^\d+$/.test(value) || /^ticks:\d+$/.test(value)
    || /^dmtf:\d{14}\.\d{6}[+-]\d{3}$/.test(value)) return true;
  if (/^linux:[1-9]\d*$/.test(value) || /^win32:[1-9]\d*$/.test(value)) return true;
  const darwin = /^darwin:([1-9]\d*):(\d+)$/.exec(value);
  return darwin !== null && Number(darwin[2]) < 1_000_000;
}

function isPositiveProcessId(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

async function readWorkerLaunchCleanupProof(
  attempt: WorkerLaunchAttempt | WorkerLaunchBootstrapSpec,
  started?: Partial<WorkerLaunchProviderStarted>,
): Promise<boolean> {
  const startedPath = 'startedPath' in attempt ? attempt.startedPath : attempt.started_path;
  const matchesProcessGroup = (value: Record<string, unknown>): boolean => {
    if (process.platform === 'win32') return true;
    if (!Number.isSafeInteger(value.process_group_id) || Number(value.process_group_id) <= 0) return false;
    return started === undefined
      || (Number.isSafeInteger(started.process_group_id)
        && Number(started.process_group_id) > 0
        && value.process_group_id === started.process_group_id);
  };
  const terminal = await readJson(`${startedPath}.terminal`);
  if (terminal.kind === 'value'
    && terminal.value
    && typeof terminal.value === 'object'
    && !Array.isArray(terminal.value)) {
    const value = terminal.value as Partial<WorkerLaunchIdentity> & Record<string, unknown>;
    const matchesStarted = !started || (value.pid === started.pid
      && value.process_start_identity === started.process_start_identity);
    if (matchesStarted && identityMatches(value, attempt) && value.kind === 'worker_launch_provider_terminal'
      && value.outcome === 'exit' && value.cleanup_verified === true
      && Number.isSafeInteger(value.pid) && Number(value.pid) > 0
      && isValidProcessStartIdentity(value.process_start_identity)
      && (process.platform === 'win32'
        || value.child_reaped === undefined
        || value.child_reaped === true)
      && matchesProcessGroup(value)) return true;
  }
  const completed = await readJson(`${startedPath}.termination-complete`);
  if (completed.kind === 'value'
    && completed.value
    && typeof completed.value === 'object'
    && !Array.isArray(completed.value)) {
    const value = completed.value as Partial<WorkerLaunchIdentity> & Record<string, unknown>;
    const matchesStarted = !started || (value.pid === started.pid
      && value.process_start_identity === started.process_start_identity);
    if (matchesStarted && identityMatches(value, attempt) && value.kind === 'worker_launch_termination_complete'
      && value.cleanup_verified === true && Number.isSafeInteger(value.pid) && Number(value.pid) > 0
      && isValidProcessStartIdentity(value.process_start_identity)
      && matchesProcessGroup(value)) return true;
  }
  return false;
}

type WorkerLaunchTerminalState = 'absent' | 'live-unreaped' | 'reaped' | 'invalid';

type WorkerLaunchProviderCompletionState = 'absent' | 'valid' | 'invalid';

async function readWorkerLaunchProviderCompletionState(
  attempt: WorkerLaunchAttempt,
  started: WorkerLaunchProviderStarted,
): Promise<WorkerLaunchProviderCompletionState> {
  if (started.supervisor_completion_path === undefined) return 'absent';
  if (!isExactText(started.supervisor_completion_path)
    || !isAbsolute(started.supervisor_completion_path)) return 'invalid';
  // The path and marker are both producer-bound. A caller cannot make an
  // arbitrary numeric file authoritative by substituting this optional field.
  const bindingReceipt = await readJson(`${attempt.startedPath}.completion-binding`);
  if (bindingReceipt.kind !== 'value'
    || !bindingReceipt.value
    || typeof bindingReceipt.value !== 'object'
    || Array.isArray(bindingReceipt.value)) return 'invalid';
  const bindingValue = bindingReceipt.value as Partial<WorkerLaunchCompletionBinding> & {
    kind?: unknown;
    completion_path?: unknown;
    written_at?: unknown;
  };
  if (bindingValue.kind !== 'worker_launch_completion_binding'
    || bindingValue.completion_path !== started.supervisor_completion_path
    || !identityMatches(bindingValue, attempt)
    || bindingValue.containment_nonce !== started.containment_nonce
    || bindingValue.authority_digest !== started.authority_digest
    || !isExactText(bindingValue.containment_nonce)
    || !/^[0-9a-f]{64}$/.test(bindingValue.authority_digest ?? '')
    || typeof bindingValue.written_at !== 'string'
    || !Number.isFinite(Date.parse(bindingValue.written_at))) return 'invalid';
  const completionBinding: WorkerLaunchCompletionBinding = {
    ...identityOf(attempt),
    containment_nonce: bindingValue.containment_nonce as string,
    authority_digest: bindingValue.authority_digest as string,
  };
  if (!isValidCompletionBinding(completionBinding)) return 'invalid';
  const absoluteCompletionPath = resolve(started.supervisor_completion_path);
  const trustedTempRoot = resolve(tmpdir());
  const pathParts: string[] = [];
  let pathPart = dirname(absoluteCompletionPath);
  if (absoluteCompletionPath === trustedTempRoot
    || absoluteCompletionPath.startsWith(`${trustedTempRoot}${sep}`)) {
    while (pathPart !== trustedTempRoot && pathPart !== dirname(pathPart)) {
      pathParts.push(pathPart);
      pathPart = dirname(pathPart);
    }
  } else {
    // Actual supervised writers place markers below the OS temp root. For
    // manually supplied paths, still reject a directly symlinked parent
    // without imposing assumptions on trusted system path components.
    pathParts.push(pathPart);
  }
  for (const parentPath of pathParts) {
    try {
      if ((await lstat(parentPath)).isSymbolicLink()) return 'invalid';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
      return 'invalid';
    }
  }
  let raw: string;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      started.supervisor_completion_path,
      constants.O_RDONLY
        | (constants.O_NOFOLLOW ?? 0)
        | (process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0)),
    );
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) return 'invalid';
    raw = await handle.readFile('utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid';
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return parseProviderCompletionExitCode(raw, completionBinding) === undefined ? 'invalid' : 'valid';
}

async function readWorkerLaunchTerminalState(
  attempt: WorkerLaunchAttempt,
  started: Partial<WorkerLaunchProviderStarted>,
): Promise<WorkerLaunchTerminalState> {
  const terminal = await readJson(`${attempt.startedPath}.terminal`);
  if (terminal.kind === 'absent') return 'absent';
  if (terminal.kind !== 'value') return 'invalid';
  if (!terminal.value || typeof terminal.value !== 'object' || Array.isArray(terminal.value)) return 'invalid';
  const value = terminal.value as Partial<WorkerLaunchIdentity> & Record<string, unknown>;
  if (!identityMatches(value, attempt)
    || value.kind !== 'worker_launch_provider_terminal'
    || value.pid !== started.pid
    || value.process_start_identity !== started.process_start_identity
    || !Number.isSafeInteger(value.pid)
    || Number(value.pid) <= 0
    || !isValidProcessStartIdentity(value.process_start_identity)) return 'invalid';
  if (process.platform === 'win32') {
    if (typeof value.cleanup_verified !== 'boolean') return 'invalid';
    if (value.outcome === 'exit' && value.cleanup_verified === true) return 'reaped';
    if (value.outcome === 'cleanup_unverified' && value.cleanup_verified === false) return 'live-unreaped';
    return 'invalid';
  }
  const matchesProcessGroup = Number.isSafeInteger(started.process_group_id)
    && Number(started.process_group_id) > 0
    && value.process_group_id === started.process_group_id;
  if (!matchesProcessGroup || typeof value.cleanup_verified !== 'boolean') return 'invalid';
  if (value.child_reaped === undefined) {
    return value.outcome === 'exit' && value.cleanup_verified === true ? 'reaped' : 'invalid';
  }
  if (typeof value.child_reaped !== 'boolean') return 'invalid';
  if (value.child_reaped === true
    && (value.outcome === 'exit' || value.outcome === 'cleanup_unverified')) return 'reaped';
  if (value.child_reaped === false
    && value.outcome === 'cleanup_unverified'
    && value.cleanup_verified === false) return 'live-unreaped';
  return 'invalid';
}

type WorkerLaunchTerminationProofState = 'absent' | 'valid' | 'invalid';

async function readWorkerLaunchTerminationProofState(
  attempt: WorkerLaunchAttempt,
  started: Partial<WorkerLaunchProviderStarted>,
): Promise<WorkerLaunchTerminationProofState> {
  const completed = await readJson(`${attempt.startedPath}.termination-complete`);
  if (completed.kind === 'absent') return 'absent';
  if (completed.kind !== 'value') return 'invalid';
  if (!completed.value || typeof completed.value !== 'object' || Array.isArray(completed.value)) return 'invalid';
  const value = completed.value as Partial<WorkerLaunchIdentity> & Record<string, unknown>;
  const processGroupMatches = process.platform === 'win32'
    || (Number.isSafeInteger(started.process_group_id)
      && Number(started.process_group_id) > 0
      && value.process_group_id === started.process_group_id);
  return identityMatches(value, attempt)
    && value.kind === 'worker_launch_termination_complete'
    && value.cleanup_verified === true
    && value.pid === started.pid
    && Number.isSafeInteger(value.pid)
    && Number(value.pid) > 0
    && value.process_start_identity === started.process_start_identity
    && isValidProcessStartIdentity(value.process_start_identity)
    && processGroupMatches
    ? 'valid'
    : 'invalid';
}

/**
 * Read the exact launch evidence and provider process identity without
 * changing launch receipts or attempting cleanup. `dead` describes provider
 * execution only; supervised completion is accepted only when the producer's
 * exact completion-binding receipt matches the started record. It never grants
 * authority to delete the provider tree or pane resources. Callers must retain
 * `terminateWorkerLaunchProvider` for creation-bound cleanup.
 */
export async function observeWorkerLaunchProvider(
  attempt: WorkerLaunchAttempt,
  // Past it, the process probes answer 'unknown' instead of running on after the caller stopped waiting.
  deadlineAt?: number,
): Promise<'alive' | 'dead' | 'unknown'> {
  try {
    if (!isValidIdentity(attempt)) return 'unknown';
    const expected = await readJson(attempt.expectedPath);
    if (expected.kind !== 'value' || !identityMatches(expected.value, attempt)) return 'unknown';

    const acknowledgement = await readJson(attempt.ackPath);
    if (!isValidWorkerLaunchAcknowledgement(acknowledgement, attempt)) return 'unknown';

    const current = await readJson(attempt.currentPath);
    if (current.kind === 'malformed' || current.kind === 'unreadable'
      || (current.kind === 'value' && !identityMatches(current.value, attempt))) return 'unknown';

    const decision = await readJson(attempt.decisionPath);
    if (decision.kind === 'malformed' || decision.kind === 'unreadable'
      || (decision.kind === 'value'
        && (!identityMatches(decision.value, attempt)
          || (decision.value as Partial<WorkerLaunchDecision>).kind !== 'worker_launch_decision'))) {
      return 'unknown';
    }

    const retirement = await readWorkerLaunchRetirementState(attempt);
    if (retirement === 'invalid') return 'unknown';
    const retirementCleanup = await readWorkerLaunchRetirementCleanupState(attempt);
    if (retirementCleanup === 'invalid') return 'unknown';
    if (retirementCleanup === 'valid') {
      // A completed retirement removes the current pointer. An extant pointer
      // is contradictory evidence, not proof that the provider is alive.
      if (current.kind !== 'absent'
        || decision.kind !== 'value'
        || !identityMatches(decision.value, attempt)
        || (decision.value as Partial<WorkerLaunchDecision>).kind !== 'worker_launch_decision'
        || (decision.value as Partial<WorkerLaunchDecision>).decision !== 'accepted'
        || !await isWorkerLaunchAttemptAccepted(attempt)) return 'unknown';
      return 'dead';
    }
    const failure = await readWorkerLaunchBinaryAttestationFailureRecord(attempt);
    if (failure && binaryAttestationFailureProvesCleanup(failure)) {
      if (decision.kind !== 'value'
        || (decision.value as Partial<WorkerLaunchDecision>).decision !== 'accepted') return 'unknown';
      return (await readJson(attempt.startedPath)).kind === 'absent' ? 'dead' : 'unknown';
    }
    if (retirement === 'valid') return 'unknown';

    if (current.kind !== 'value' || decision.kind !== 'value'
      || (decision.value as Partial<WorkerLaunchDecision>).decision !== 'accepted'
      || !await isWorkerLaunchAttemptAccepted(attempt)) return 'unknown';

    const started = await readValidProviderStarted(attempt, {
      allowSupervisorCompletion: true,
      allowTerminal: true,
    });
    const startedPid = started?.pid;
    if (!started
      || !isPositiveProcessId(startedPid)
      || !isValidProcessStartIdentity(started.process_start_identity)) return 'unknown';
    const completionState = await readWorkerLaunchProviderCompletionState(attempt, started);
    if (completionState === 'invalid') return 'unknown';

    const terminalState = await readWorkerLaunchTerminalState(attempt, started);
    if (terminalState === 'invalid') return 'unknown';
    const terminationProof = await readWorkerLaunchTerminationProofState(attempt, started);
    if (terminationProof === 'invalid') return 'unknown';
    if (terminalState === 'reaped' || terminationProof === 'valid') return 'dead';

    const liveness = await isProcessIdentityLive(startedPid, started.process_start_identity, deadlineAt);

    const finalExpected = await readJson(attempt.expectedPath);
    if (finalExpected.kind !== 'value' || !identityMatches(finalExpected.value, attempt)) return 'unknown';
    const finalAcknowledgement = await readJson(attempt.ackPath);
    if (!isValidWorkerLaunchAcknowledgement(finalAcknowledgement, attempt)) return 'unknown';

    const finalRetirement = await readWorkerLaunchRetirementState(attempt);
    if (finalRetirement === 'invalid') return 'unknown';
    const finalRetirementCleanup = await readWorkerLaunchRetirementCleanupState(attempt);
    if (finalRetirementCleanup === 'invalid') return 'unknown';
    if (finalRetirementCleanup === 'valid') {
      const finalCurrent = await readJson(attempt.currentPath);
      if (finalCurrent.kind !== 'absent') return 'unknown';
      const finalDecision = await readJson(attempt.decisionPath);
      if (finalDecision.kind !== 'value'
        || !identityMatches(finalDecision.value, attempt)
        || (finalDecision.value as Partial<WorkerLaunchDecision>).kind !== 'worker_launch_decision'
        || (finalDecision.value as Partial<WorkerLaunchDecision>).decision !== 'accepted'
        || !await isWorkerLaunchAttemptAccepted(attempt)) return 'unknown';
      return 'dead';
    }
    if (finalRetirement === 'valid') return 'unknown';

    const finalCurrent = await readJson(attempt.currentPath);
    if (finalCurrent.kind !== 'value' || !identityMatches(finalCurrent.value, attempt)) return 'unknown';
    const finalDecision = await readJson(attempt.decisionPath);
    if (finalDecision.kind !== 'value'
      || !identityMatches(finalDecision.value, attempt)
      || (finalDecision.value as Partial<WorkerLaunchDecision>).kind !== 'worker_launch_decision'
      || (finalDecision.value as Partial<WorkerLaunchDecision>).decision !== 'accepted'
      || !await isWorkerLaunchAttemptAccepted(attempt)) return 'unknown';

    const finalStarted = await readValidProviderStarted(attempt, {
      allowSupervisorCompletion: true,
      allowTerminal: true,
    });
    const finalStartedPid = finalStarted?.pid;
    if (!finalStarted
      || !isPositiveProcessId(finalStartedPid)
      || finalStartedPid !== startedPid
      || finalStarted.process_start_identity !== started.process_start_identity) return 'unknown';
    const finalTerminalState = await readWorkerLaunchTerminalState(attempt, finalStarted);
    if (finalTerminalState === 'invalid') return 'unknown';
    const finalTerminationProof = await readWorkerLaunchTerminationProofState(attempt, finalStarted);
    if (finalTerminationProof === 'invalid') return 'unknown';
    if (finalTerminalState === 'reaped' || finalTerminationProof === 'valid') return 'dead';
    const finalCompletionState = await readWorkerLaunchProviderCompletionState(attempt, finalStarted);
    if (finalCompletionState === 'invalid') return 'unknown';
    if (completionState === 'valid' || finalCompletionState === 'valid') return 'dead';

    let finalLiveness = liveness;
    if (liveness === 'live') {
      const recheck = await isProcessIdentityLive(finalStartedPid, finalStarted.process_start_identity, deadlineAt);
      finalLiveness = recheck === 'live' || recheck === 'dead' ? recheck : 'unknown';
    }
    return finalLiveness === 'live' ? 'alive' : finalLiveness === 'dead' ? 'dead' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function terminateWorkerLaunchProvider(
  attempt: WorkerLaunchAttempt,
  timeoutMs: number = 2_000,
): Promise<boolean> {
  const started = await readJson(attempt.startedPath);
  const terminalCleanupVerified = await readWorkerLaunchCleanupProof(
    attempt,
    started.kind === 'value' ? started.value as Partial<WorkerLaunchProviderStarted> : undefined,
  );
  if (started.kind === 'absent') {
    if (terminalCleanupVerified) return true;
    const failure = await readWorkerLaunchBinaryAttestationFailureRecord(attempt);
    return failure !== null && binaryAttestationFailureProvesCleanup(failure);
  }
  if (started.kind !== 'value') return false;
  const record = started.value as Partial<WorkerLaunchProviderStarted>;
  if (!identityMatches(record, attempt)
    || record.kind !== 'worker_launch_provider_started'
    || !Number.isSafeInteger(record.pid)
    || Number(record.pid) <= 0
    || !isValidProcessStartIdentity(record.process_start_identity)) return false;
  if (terminalCleanupVerified) return true;
  // A reaped terminal written by the launch wrapper before it finishes checking its process group is provisional. Wait for the wrapper to
  // publish the cleanup proof instead of failing the shutdown while the process group is still being verified.
  const waitForCleanupProof = async (): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await readWorkerLaunchCleanupProof(attempt, record)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(20);
    }
  };
  if (process.platform !== 'win32') {
    const terminalState = await readWorkerLaunchTerminalState(attempt, record);
    if (terminalState === 'invalid') return await readWorkerLaunchCleanupProof(attempt, record);
    if (terminalState === 'reaped') return await waitForCleanupProof();
  }
  if (process.platform !== 'win32' && (!Number.isSafeInteger(record.process_group_id) || Number(record.process_group_id) <= 0)) return false;
  const terminationRequestPath = `${attempt.startedPath}.termination-request`;
  const terminationCompletePath = `${attempt.startedPath}.termination-complete`;
  const existingRequest = await readJson(terminationRequestPath);
  if (process.platform === 'win32') {
    if (existingRequest.kind === 'absent') {
      try {
        await writeExclusiveAtomic(terminationRequestPath, {
          ...identityOf(attempt), kind: 'worker_launch_termination_request', operation: 'terminate',
          pid: record.pid, process_start_identity: record.process_start_identity,
          authority_digest: record.authority_digest ?? '', containment_nonce: record.containment_nonce ?? attempt.nonce,
          written_at: new Date().toISOString(),
        });
      } catch { return false; }
    } else if (existingRequest.kind !== 'value') return false;
    else {
      const request = existingRequest.value as Record<string, unknown>;
      if (!identityMatches(request, attempt)
        || request.kind !== 'worker_launch_termination_request'
        || request.operation !== 'terminate'
        || request.pid !== record.pid
        || request.process_start_identity !== record.process_start_identity
        || request.authority_digest !== (record.authority_digest ?? '')
        || request.containment_nonce !== (record.containment_nonce ?? attempt.nonce)) return false;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const complete = await readJson(terminationCompletePath);
      if (complete.kind === 'value') {
        const proof = complete.value as Record<string, unknown>;
        if (identityMatches(proof, attempt)
          && proof.kind === 'worker_launch_termination_complete'
          && proof.cleanup_verified === true
          && proof.pid === record.pid
          && proof.process_start_identity === record.process_start_identity
          && proof.authority_digest === record.authority_digest
          && proof.containment_nonce === record.containment_nonce) return true;
      }
      await sleep(20);
    }
    return false;
  }
  if (existingRequest.kind === 'absent') {
    try {
      await writeExclusiveAtomic(terminationRequestPath, {
        ...identityOf(attempt), kind: 'worker_launch_termination_request', pid: record.pid,
        process_start_identity: record.process_start_identity, containment_nonce: record.containment_nonce ?? attempt.nonce, written_at: new Date().toISOString(),

      });
    } catch {
      return false;
    }
  } else {
    const value = existingRequest.kind === 'value'
      ? existingRequest.value as Partial<WorkerLaunchIdentity> & Record<string, unknown>
      : null;
    if (!value || !identityMatches(value, attempt) || value.kind !== 'worker_launch_termination_request'
      || value.pid !== record.pid || value.process_start_identity !== record.process_start_identity) return false;
  }
  // Recheck as close as possible to the signal. This narrows the asynchronous
  // pre-signal window, but cannot make a cross-process file read and signal
  // atomic; a terminal can still arrive after this observation.
  const terminalState = await readWorkerLaunchTerminalState(attempt, record);
  if (terminalState === 'invalid') return await readWorkerLaunchCleanupProof(attempt, record);
  if (terminalState === 'reaped') return await waitForCleanupProof();
  const deadlineAt = new Date(Date.now() + timeoutMs).toISOString();
  const result = await terminateOwnedProcessGroup({
    pid: record.pid!, expectedStartIdentity: record.process_start_identity,
    processGroupId: record.process_group_id!, deadlineAt, force: true,
  });
  if (result === 'already-dead') return await waitForCleanupProof();
  if (result === 'identity-mismatch') return await readWorkerLaunchCleanupProof(attempt, record);
  if (result !== 'terminated') return false;
  const deadline = Date.parse(deadlineAt);
  while (Date.now() < deadline) {
    const liveness = await isProcessIdentityLive(record.pid!, record.process_start_identity, deadline);
    if ((liveness === 'dead' || liveness === 'mismatch')
      && isProcessGroupAbsent(record.process_group_id)) {
      return publishWorkerLaunchTerminationComplete(terminationCompletePath, attempt, record);
    }
    if (liveness === 'unknown') return false;
    await sleep(20);
  }
  return false;
}

/** The boot id the provider start was recorded in; a value no boot id source can have written counts as absent, so it proves no restart. */
function recordedBootIdOf(record: Partial<WorkerLaunchProviderStarted>): string | undefined {
  return isBootId(record.boot_id) ? record.boot_id : undefined;
}

/**
 * Records that the provider of this attempt ended with an earlier boot of the machine: its termination proof is written without any signal,
 * because the process of the record is gone or its pid may belong to another process now. Call it only after isTeamFromEarlierBoot has
 * judged the team's host, or for a helper with parked.cleanup_pending. Safe to repeat.
 * Only a valid boot id stored with the provider start and a different valid boot id of this boot prove the restart: a clock reading is
 * not boot evidence (it can be corrected, and a detached descendant outlives a recorded process group that appears absent). Equal ids,
 * a missing or malformed id on either side, ids of different kinds (a kernel UUID and a Windows counter), and a platform without boot ids
 * write nothing. The identity decides the rest: a live or inconclusive identity writes nothing, only a dead or reused pid ended.
 * Returns false when there is no start record or no process group in it, the boot ids do not prove a restart, the identity is live or
 * inconclusive, or the proof cannot be written.
 */
export async function recordWorkerLaunchEndedByReboot(
  attempt: WorkerLaunchAttempt,
): Promise<boolean> {
  const currentBootId = readBootId();
  try {
    return await withFileLock(lockPathFor(attempt.currentPath), async () => {
      const started = await readJson(attempt.startedPath);
      if (started.kind !== 'value' || !started.value || typeof started.value !== 'object' || Array.isArray(started.value)) return false;
      const record = started.value as Partial<WorkerLaunchProviderStarted>;
      if (!identityMatches(record, attempt)
        || record.kind !== 'worker_launch_provider_started'
        || !isPositiveProcessId(record.pid)
        || !isValidProcessStartIdentity(record.process_start_identity)) return false;
      if (process.platform !== 'win32' && !isPositiveProcessId(record.process_group_id)) return false;
      const recordedBootId = recordedBootIdOf(record);
      if (recordedBootId === undefined || currentBootId === null || !isBootId(currentBootId)
        || recordedBootId === currentBootId
        || recordedBootId.startsWith('winboot:') !== currentBootId.startsWith('winboot:')) return false;
      // A live process with the recorded identity is still the provider, whatever the boot ids say; only a dead or reused pid ended.
      const liveness = await isProcessIdentityLive(record.pid, record.process_start_identity, Date.now() + 1_000);
      if (liveness !== 'dead' && liveness !== 'mismatch') return false;
      return await publishWorkerLaunchTerminationComplete(
        `${attempt.startedPath}.termination-complete`,
        attempt,
        record,
        'previous_boot',
      );
    }, { timeoutMs: 10_000, retryDelayMs: 10 });
  } catch {
    return false;
  }
}

/**
 * Ends the pending start of a worker that an earlier boot of the machine left behind. Callers judge the boot first (isTeamFromEarlierBoot, or
 * parked.cleanup_pending). A start with a provider record is ended only after recordWorkerLaunchEndedByReboot proves the provider dead, so no
 * pid is signalled here. A malformed provider record refuses. Safe to repeat.
 * Returns false when a provider record has no proof of an earlier boot; nothing is written in that case.
 */
export async function endWorkerLaunchOfEarlierBoot(attempt: WorkerLaunchAttempt): Promise<boolean> {
  const started = await readJson(attempt.startedPath);
  if (started.kind === 'malformed' || started.kind === 'unreadable') return false;
  const accepted = await isWorkerLaunchAttemptAccepted(attempt);
  if (started.kind === 'value') {
    if (!await recordWorkerLaunchEndedByReboot(attempt)) return false;
    if (accepted) return retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'previous_boot', async () => true);
  }
  if (!accepted) {
    return await revokeWorkerLaunchAttempt(attempt, 'previous_boot')
      && await retireWorkerLaunchAttempt(attempt, 'previous_boot');
  }
  return retireWorkerLaunchAttempt(attempt, 'previous_boot');
}

function isProcessGroupAbsent(processGroupId: unknown): boolean {
  if (process.platform === 'win32' || !Number.isSafeInteger(processGroupId) || Number(processGroupId) <= 0) return false;
  try {
    process.kill(-Number(processGroupId), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function waitForProcessGroupAbsence(processGroupId: unknown, deadlineAt: number): Promise<boolean> {
  while (Date.now() < deadlineAt) {
    if (isProcessGroupAbsent(processGroupId)) return true;
    await sleep(20);
  }
  return isProcessGroupAbsent(processGroupId);
}

async function publishWorkerLaunchTerminationComplete(
  terminationCompletePath: string,
  attempt: WorkerLaunchAttempt,
  record: Partial<WorkerLaunchProviderStarted>,
  reason?: string,
): Promise<boolean> {
  const existingComplete = await readJson(terminationCompletePath);
  if (existingComplete.kind === 'absent') {
    try {
      await writeExclusiveAtomic(terminationCompletePath, {
        ...identityOf(attempt), kind: 'worker_launch_termination_complete', cleanup_verified: true,
        pid: record.pid, process_start_identity: record.process_start_identity,
        ...(process.platform !== 'win32' ? { process_group_id: record.process_group_id } : {}),
        ...(reason !== undefined ? { reason } : {}),
        written_at: new Date().toISOString(),
      });
      return true;
    } catch {
      return false;
    }
  }
  const value = existingComplete.kind === 'value'
    ? existingComplete.value as Partial<WorkerLaunchIdentity> & Record<string, unknown>
    : null;
  return !!value && identityMatches(value, attempt) && value.kind === 'worker_launch_termination_complete'
    && value.cleanup_verified === true && value.pid === record.pid
    && value.process_start_identity === record.process_start_identity
    && (process.platform === 'win32' || value.process_group_id === record.process_group_id);
}

async function readValidProviderStarted(
  attempt: WorkerLaunchAttempt,
  options: { allowSupervisorCompletion?: boolean; allowTerminal?: boolean } = {},
): Promise<WorkerLaunchProviderStarted | null> {
  const started = await readJson(attempt.startedPath);
  if (!options.allowTerminal && (await readJson(`${attempt.startedPath}.terminal`)).kind !== 'absent') return null;
  if (started.kind !== 'value') return null;
  if (!started.value || typeof started.value !== 'object' || Array.isArray(started.value)) return null;
  const record = started.value as Partial<WorkerLaunchProviderStarted>;
  if (!options.allowSupervisorCompletion && record.supervisor_completion_path !== undefined
    && (typeof record.supervisor_completion_path !== 'string'
      || record.supervisor_completion_path.trim().length === 0
      || existsSync(record.supervisor_completion_path))) return null;
  if (options.allowSupervisorCompletion && record.supervisor_completion_path !== undefined
    && (typeof record.supervisor_completion_path !== 'string'
      || record.supervisor_completion_path.trim().length === 0)) return null;
  return identityMatches(record, attempt)
    && record.kind === 'worker_launch_provider_started'
    && Number.isSafeInteger(record.pid)
    && record.pid! > 0
    && typeof record.process_start_identity === 'string'
    && record.process_start_identity.trim().length > 0
    && (record.containment_nonce === undefined || isExactText(record.containment_nonce))
    && typeof record.written_at === 'string'
    && Number.isFinite(Date.parse(record.written_at))
    ? record as WorkerLaunchProviderStarted
    : null;
}

export async function awaitWorkerLaunchProviderStarted(
  attempt: WorkerLaunchAttempt,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? resolvePositiveInteger(process.env.OMC_TEAM_START_ACK_TIMEOUT_MS, DEFAULT_ACK_TIMEOUT_MS);
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await readWorkerLaunchBinaryAttestationFailure(attempt)) return false;
    const published = await readValidProviderStarted(attempt);
    if (published) try {
      const handedOff = await withFileLock(lockPathFor(attempt.currentPath), async () => {
        if (!await isCurrentLaunchIdentity(attempt.currentPath, attempt)
          || !await isWorkerLaunchAttemptAccepted(attempt)) return false;
        const started = await readValidProviderStarted(attempt);
        if (!started) return false;
        return await isProcessIdentityLive(
          started.pid!,
          started.process_start_identity,
          deadline,
        ) === 'live';
      });
      if (handedOff) return true;
    } catch {
      // Bootstrap still owns the launch fence; retry within the bounded window.
    }
    if ((await readJson(`${attempt.decisionPath}.retired`)).kind !== 'absent') return false;
    await sleep(pollIntervalMs);
  }
  return false;
}

export async function isWorkerLaunchProviderStarted(attempt: WorkerLaunchAttempt): Promise<boolean> {
  return (await readValidProviderStarted(attempt)) !== null;
}

/** The provider process a launch attempt recorded, or null when none is recorded or the record is not valid. */
export async function readWorkerLaunchProviderProcess(
  attempt: WorkerLaunchAttempt,
): Promise<{ pid: number; process_start_identity: string } | null> {
  const started = await readValidProviderStarted(attempt);
  if (started?.pid === undefined || started.pid === null || started.process_start_identity === undefined) return null;
  return { pid: started.pid, process_start_identity: started.process_start_identity };
}

async function readWorkerLaunchBinaryAttestationFailureRecord(attempt: WorkerLaunchAttempt): Promise<ReturnType<typeof parseWorkerLaunchBinaryAttestationFailure>> {
  const failure = await readJson(`${attempt.startedPath}.binary-attestation-failed`);
  if (failure.kind !== 'value') return null;
  const parsed = parseWorkerLaunchBinaryAttestationFailure(failure.value);
  return parsed && identityMatches(parsed, attempt) ? parsed : null;
}

function binaryAttestationFailureProvesCleanup(record: NonNullable<ReturnType<typeof parseWorkerLaunchBinaryAttestationFailure>>): boolean {
  return record.provider_spawned !== true || record.cleanup_verified === true;
}

export async function readWorkerLaunchBinaryAttestationFailure(attempt: WorkerLaunchAttempt): Promise<string | null> {
  return (await readWorkerLaunchBinaryAttestationFailureRecord(attempt))?.error ?? null;
}

function isDeterministicTransportPath(expectedPath: string, candidate: unknown, fileName: string): candidate is string {
  return isExactText(candidate)
    && resolve(candidate) === resolve(join(dirname(expectedPath), fileName));
}

function isValidBootstrapSpec(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): value is WorkerLaunchBootstrapSpec {
  if (!isValidIdentity(value)) return false;
  const spec = value as Partial<WorkerLaunchBootstrapSpec>;
  return isExactText(spec.current_path)
    && isExactText(spec.expected_path)
    && isExactText(spec.ack_path)
    && isExactText(spec.decision_path)
    && isExactText(spec.started_path)
    && isDeterministicTransportPath(spec.expected_path, spec.transport_owner_path, 'transport-owner.json')
    && isDeterministicTransportPath(spec.expected_path, spec.bootstrap_descriptor_path, WORKER_LAUNCH_BOOTSTRAP_DESCRIPTOR_FILE)
    && isDeterministicTransportPath(spec.expected_path, spec.wrapper_path, 'launch.cmd')
    && isDeterministicTransportPath(spec.expected_path, spec.transport_cleanup_complete_path, 'transport-cleanup-complete.json')
    && Array.isArray(spec.provider_argv)
    && spec.provider_argv.length > 0
    && isExactText(spec.provider_argv[0])
    && spec.provider_argv.slice(1).every(argument => typeof argument === 'string')
    && isValidProviderEnvironment(spec.provider_env, platform)
    && (spec.env_passthrough === undefined || (Array.isArray(spec.env_passthrough)
      && spec.env_passthrough.every(name => typeof name === 'string' && isValidEnvironmentKey(name))))
    && (spec.binary_attestation === undefined || isWorkerBinaryAttestation(spec.binary_attestation))
    && (spec.binary_attestation_required === undefined || spec.binary_attestation_required === true)
    && typeof spec.cwd === 'string'
    && spec.cwd.length > 0
    && Number.isSafeInteger(spec.decision_timeout_ms)
    && typeof spec.release_after_spawn === 'boolean'
    && Number(spec.decision_timeout_ms) > 0
    && typeof spec.containment_nonce === 'string'
    && spec.containment_nonce.length > 0
    && typeof spec.supervisor_source_sha256 === 'string'
    && /^[0-9a-f]{64}$/.test(spec.supervisor_source_sha256)
    && spec.supervisor_source_sha256 === createHash('sha256').update(buildWindowsSupervisorSource(), 'utf8').digest('hex')
    && typeof spec.authority_digest === 'string'
    && /^[0-9a-f]{64}$/.test(spec.authority_digest)
    && spec.authority_digest === canonicalAuthorityDigest({ identity: spec as WorkerLaunchIdentity, providerArgv: spec.provider_argv, providerEnv: spec.provider_env, cwd: spec.cwd, containmentNonce: spec.containment_nonce, supervisorSourceSha256: spec.supervisor_source_sha256, binaryAttestation: spec.binary_attestation, attestationRequired: spec.binary_attestation_required === true, envPassthrough: spec.env_passthrough });
}

async function publishAcknowledgement(spec: WorkerLaunchBootstrapSpec): Promise<boolean> {
  const acknowledgement: WorkerLaunchAcknowledgement = {
    schema_version: spec.schema_version,
    attempt_id: spec.attempt_id,
    nonce: spec.nonce,
    instance_id: spec.instance_id,
    team_name: spec.team_name,
    worker_name: spec.worker_name,
    pane_id: spec.pane_id,
    provider: spec.provider,
    created_at: spec.created_at,
    kind: 'worker_launch_ack',
    written_at: new Date().toISOString(),
  };
  try {
    await writeExclusiveAtomic(spec.ack_path, acknowledgement);
    return true;
  } catch {
    return false;
  }
}

async function waitForBootstrapDecision(spec: WorkerLaunchBootstrapSpec): Promise<'accepted' | 'revoked' | 'timeout'> {
  const deadline = Date.now() + spec.decision_timeout_ms;
  while (Date.now() < deadline) {
    const read = await readJson(spec.decision_path);
    if (read.kind === 'value' && identityMatches(read.value, spec)
      && (read.value as Partial<WorkerLaunchDecision>).kind === 'worker_launch_decision') {
      const decision = (read.value as Partial<WorkerLaunchDecision>).decision;
      if (decision === 'accepted' || decision === 'revoked') return decision;
    }
    await sleep(DEFAULT_POLL_INTERVAL_MS);
  }
  return 'timeout';
}

/** The string values of a settings env block; the alert reader takes strings only. */
function stringEnv(env: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function buildBootstrapProviderEnvironment(
  spec: WorkerLaunchBootstrapSpec,
  sourceEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  return {
    ...buildProviderEnvironment(spec.provider_env, sourceEnv, platform, spec.env_passthrough),
    ...(typeof spec.provider_env.OMC_RECOVERY_GATE_SPEC === 'string'
      || typeof spec.provider_env.OMC_RECOVERY_GATE_SPEC_B64 === 'string'
      ? { [WORKER_LAUNCH_RECOVERY_GATE_CONTAINED_ENV]: '1' }
      : {}),
  };
}

/**
 * `extraEnv` joins the provider environment only in the supervisor's payload, after the authority digest is computed from
 * `spec.provider_env`. It carries values that must not reach the spec, such as a GitHub account token or the alert's chat tokens.
 */
export function buildWindowsSupervisorInvocation(
  spec: WorkerLaunchBootstrapSpec,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  extraEnv: Readonly<Record<string, string>> = {},
): MaterializedProviderSpawnInvocation {
  const env = Object.fromEntries(Object.entries({
    ...buildBootstrapProviderEnvironment(spec, sourceEnv, 'win32'),
    ...extraEnv,
  }).sort(([a], [b]) => a.localeCompare(b)));
  const canonical_json = canonicalAuthorityJson({
    identity: spec as WorkerLaunchIdentity,
    providerArgv: spec.provider_argv,
    providerEnv: spec.provider_env,
    cwd: spec.cwd,
    containmentNonce: spec.containment_nonce,
    supervisorSourceSha256: spec.supervisor_source_sha256,
    binaryAttestation: spec.binary_attestation,
    attestationRequired: spec.binary_attestation_required === true,
    envPassthrough: spec.env_passthrough,
  });
  const payload = Buffer.from(JSON.stringify({
    canonical_json,
    authority_digest: spec.authority_digest,
    containment_nonce: spec.containment_nonce,
    supervisor_source_sha256: spec.supervisor_source_sha256,
    identity: identityOf(spec),
    provider_argv: [...spec.provider_argv],
    provider_env: env,
    cwd: resolve(spec.cwd),
  }), 'utf8').toString('base64');
  const systemRoot = env.SystemRoot;
  if (!systemRoot || !/^[A-Za-z]:\\/.test(systemRoot)) throw new Error('worker_launch_powershell_authority_missing');
  return {
    command: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(buildWindowsSupervisorSource())],
    stdinPayload: Buffer.from(payload, 'base64').toString('utf8'),
    cleanup: async () => {},
  };
}

/**
 * Quote one argument for a provider line that cmd.exe expands from an
 * environment variable and hands, through a `.cmd`/`.bat` provider's `%*`,
 * to the provider's C runtime argv parser.
 *
 * - Every argument is wrapped in double quotes and an embedded `"` becomes
 *   `""`. cmd.exe toggles its quote state on each `"`, so a doubled quote
 *   keeps the state balanced: `& | < > ( ) ^` and spaces always sit inside a
 *   quoted region and are never parsed as operators, escapes or separators.
 *   The MSVC runtime reads `""` inside quotes as one literal quote.
 * - Backslashes that precede a quote (embedded or the closing one) are
 *   doubled, the MSVC rule that keeps a trailing `\` from escaping the
 *   closing quote. cmd.exe gives backslashes no meaning.
 * - `%` needs nothing: the line reaches cmd through an environment variable,
 *   and percent expansion never rescans its own result.
 * - `!` needs nothing: every cmd layer runs with `/v:off`.
 * - Control characters are rejected: CR/LF end a cmd line and Ctrl-Z ends
 *   one in a batch file.
 */
function quoteWindowsCmdArgument(value: string): string {
  if (/[\x00-\x1f]/.test(value)) throw new Error('worker_launch_provider_argv_invalid');
  const escaped = value
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/** The same quoting for a value written into a batch file, whose reader expands `%`. */
function quoteWindowsBatchFileArgument(value: string): string {
  return quoteWindowsCmdArgument(value).replace(/%/g, '%%');
}

/** Whether Windows runs this provider through cmd.exe (a trailing `.` or space is ignored). */
export function isWindowsBatchProvider(command: string): boolean {
  return /\.(cmd|bat)[. ]*$/i.test(command);
}

/** The quoted line for a cmd-hosted provider; throws when cmd could not carry it intact. */
export function buildWindowsBatchProviderLine(providerArgv: readonly string[]): string {
  const line = providerArgv.map(quoteWindowsCmdArgument).join(' ');
  if (line.length > WINDOWS_PROVIDER_LINE_MAX) throw new Error('worker_launch_provider_argv_too_long');
  return line;
}

/**
 * On a win32 host SystemRoot is read from the host process and `env` is
 * ignored; other hosts (tests of the pure builder) take it from `env`.
 */
export function buildProviderSpawnInvocation(
  providerArgv: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = {},
): ProviderSpawnInvocation {
  const [command, ...args] = providerArgv;
  if (!command) throw new Error('worker_launch_provider_argv_missing');
  // An .exe/.com provider is spawned directly, so cmd.exe never parses its argv.
  if (platform === 'win32' && !/\.(exe|com)$/i.test(command)) {
    // ComSpec is caller-controlled and a bare `cmd.exe` may be searched in the
    // cwd first, so cmd is pinned under SystemRoot. Without an absolute
    // SystemRoot the launch fails closed.
    const systemRootKey = Object.keys(env).find(key => key.toUpperCase() === 'SYSTEMROOT');
    const systemRoot = process.platform === 'win32'
      ? (process.env.SystemRoot ?? process.env.SYSTEMROOT)
      : systemRootKey === undefined ? undefined : env[systemRootKey];
    if (!systemRoot || !/^[A-Za-z]:\\[^"%\x00-\x1f]*$/.test(systemRoot)) throw new Error('worker_launch_cmd_authority_missing');
    const comSpec = `${systemRoot.replace(/\\+$/, '')}\\System32\\cmd.exe`;
    // A fresh name per launch: an inherited variable can never stand in for
    // the line, and the wrapper refuses to run when the spawn env lacks it.
    const lineVar = `_OMC_PL_${randomBytes(8).toString('hex').toUpperCase()}`;
    // The quoted line travels in the spawn environment, never in the batch
    // file (whose reader splits long lines and stops at Ctrl-Z), and a child
    // cmd expands it exactly once: percent expansion never rescans its own
    // result, and the balanced quoting keeps every metacharacter inert. The
    // child clears the variable before the provider runs. A bare name keeps
    // this route so cmd's PATHEXT search still finds a batch shim;
    // NoDefaultCurrentDirectoryInExePath limits that search, and a shim's
    // own bare `node`, to PATH so a command planted in the cwd never runs.
    const batchScript = [
      '@echo off',
      `if not defined ${lineVar} exit /b 87`,
      `${quoteWindowsBatchFileArgument(comSpec)} /d /v:off /s /c "set "${lineVar}=" & %%${lineVar}%%"`,
      '',
    ].join('\r\n');
    return {
      command: comSpec,
      args: ['/d', '/v:off', '/s', '/c'],
      batchScript,
      env: { [lineVar]: buildWindowsBatchProviderLine(providerArgv), [WINDOWS_NO_CWD_EXE_SEARCH_VAR]: '1' },
    };
  }
  // A provider's bare-name children must not run a command planted in the cwd either.
  if (platform === 'win32') return { command, args, env: { [WINDOWS_NO_CWD_EXE_SEARCH_VAR]: '1' }, windowsDirect: true };
  return { command, args };
}


/**
 * The spawn environment for an invocation: the provider environment with its
 * overlay on top. Windows keeps one entry per case-insensitive name, so every
 * case alias of an overlay key is dropped rather than left to win the sort.
 */
export function buildProviderSpawnEnvironment(
  providerEnv: NodeJS.ProcessEnv,
  invocation: { env?: Record<string, string> },
): NodeJS.ProcessEnv {
  const overlaid = new Set(Object.keys(invocation.env ?? {}).map(key => key.toUpperCase()));
  const env = Object.fromEntries(Object.entries(providerEnv).filter(([key]) => !overlaid.has(key.toUpperCase())));
  return { ...env, ...invocation.env };
}

async function awaitExternalTerminationCompletion(
  spec: WorkerLaunchBootstrapSpec,
  timeoutMs: number = 2_000,
): Promise<boolean> {
  const request = await readJson(`${spec.started_path}.termination-request`);
  if (request.kind !== 'value' || !identityMatches(request.value as Partial<WorkerLaunchIdentity>, spec)
    || (request.value as Record<string, unknown>).containment_nonce !== spec.containment_nonce
    || (request.value as Record<string, unknown>).authority_digest !== spec.authority_digest) return false;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const completed = await readJson(`${spec.started_path}.termination-complete`);
    if (completed.kind === 'value'
      && identityMatches(completed.value as Partial<WorkerLaunchIdentity>, spec)
      && (completed.value as { cleanup_verified?: unknown }).cleanup_verified === true
      && (completed.value as Record<string, unknown>).authority_digest === spec.authority_digest
      && (completed.value as Record<string, unknown>).containment_nonce === spec.containment_nonce) return true;
    if (completed.kind === 'malformed') return false;
    // An absent or unreadable completion record is waited for until the deadline: a read that fails now may succeed on the next poll.
    await sleep(10);
  }
  return false;
}
export async function materializeProviderSpawnInvocation(
  invocation: ProviderSpawnInvocation,
  options: {
    superviseWindowsTree?: boolean;
    superviseProcessTree?: boolean;
    gateProviderExecution?: boolean;
    /** Bind the supervisor's completion marker to this validated launch spec. */
    completionIdentity?: WorkerLaunchBootstrapSpec;
  } = {},
): Promise<MaterializedProviderSpawnInvocation> {
  const superviseProcessTree = options.superviseProcessTree ?? options.superviseWindowsTree ?? false;
  const gateProviderExecution = options.gateProviderExecution === true && !invocation.batchScript;
  const completionBinding = options.completionIdentity === undefined
    ? undefined
    : completionBindingOf(options.completionIdentity);
  if (options.completionIdentity !== undefined && !isValidBootstrapSpec(options.completionIdentity)) {
    throw new Error('worker_launch_completion_identity_invalid');
  }
  if (completionBinding && !isValidCompletionBinding(completionBinding)) {
    throw new Error('worker_launch_completion_identity_invalid');
  }
  if (completionBinding && !superviseProcessTree) {
    throw new Error('worker_launch_completion_supervision_required');
  }
  if (!invocation.batchScript && !superviseProcessTree) {
    return { command: invocation.command, args: invocation.args, ...(invocation.env ? { env: invocation.env } : {}), cleanup: async () => {} };
  }
  // Only the batch wrapper can hold and report a supervised Windows provider;
  // a direct win32 invocation (marked windowsDirect) never falls
  // through to the POSIX wrapper.
  if (invocation.windowsDirect) {
    throw new Error('worker_launch_windows_supervision_unsupported');
  }
  const wrapperDir = await mkdtemp(join(tmpdir(), 'omc-provider-'));
  try {
    const completionPath = superviseProcessTree ? join(wrapperDir, 'provider-exit.txt') : undefined;
    if (invocation.batchScript) {
      const wrapperPath = join(wrapperDir, 'launch.cmd');
      // cmd runs `/s /c ""<wrapper>""` verbatim: /s strips the outer pair and
      // the inner pair keeps spaces and parentheses in the path literal. A
      // path cmd.exe could still expand is refused.
      if (/[%"]/.test(wrapperPath)) throw new Error('worker_launch_wrapper_path_invalid');
      const completionPayload = completionBinding
        ? completionRecordTemplate(completionBinding, '%_OMC_EXIT%')
        : '%_OMC_EXIT%';
      const completionScript = completionPath
        ? `set "_OMC_EXIT=%ERRORLEVEL%"\r\n> ${quoteWindowsBatchFileArgument(completionPath)} echo ${completionPayload}\r\n:omc_hold\r\nping -n 3600 127.0.0.1 >nul\r\ngoto omc_hold\r\n`
        : '';
      await writeFile(wrapperPath, `${invocation.batchScript}${completionScript}`, { encoding: 'utf8', mode: 0o600 });
      return {
        command: invocation.command,
        args: [...invocation.args, `""${wrapperPath}""`],
        windowsVerbatimArguments: true,
        ...(invocation.env ? { env: invocation.env } : {}),
        ...(completionPath ? { completionPath } : {}),
        ...(completionBinding ? { completionBinding } : {}),
        cleanup: async () => { await rm(wrapperDir, { recursive: true, force: true }); },
      };
    }
    const wrapperPath = join(wrapperDir, 'launch.sh');
    const quotedCompletion = `'${completionPath!.replace(/'/g, `'"'"'`)}'`;
    const providerGate = gateProviderExecution
      ? 'if ! IFS= read -r _omc_provider_release <&3; then exit 125; fi\nexec 3<&-\n'
      : '';
    const completionScript = completionBinding
      ? `printf '%s%s}\\n' ${quotePosixShellArgument(completionRecordTemplate(completionBinding, '').slice(0, -1))} "$_omc_exit" > ${quotedCompletion}\n`
      : `printf '%s\\n' "$_omc_exit" > ${quotedCompletion}\n`;
    await writeFile(wrapperPath, `#!/bin/sh\n${providerGate}"$@"\n_omc_exit=$?\n${completionScript}while :; do sleep 3600; done\n`, { encoding: 'utf8', mode: 0o700 });
    return {
      command: '/bin/sh',
      args: [wrapperPath, invocation.command, ...invocation.args],
      completionPath,
      ...(completionBinding ? { completionBinding } : {}),
      ...(gateProviderExecution ? { providerGateFd: 3 } : {}),
      cleanup: async () => { await rm(wrapperDir, { recursive: true, force: true }); },
    };
  } catch (error) {
    await rm(wrapperDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
async function publishProviderStarted(
  spec: WorkerLaunchBootstrapSpec,
  pid: number | undefined,
  processStartIdentity: string,
  supervisorCompletionPath?: string,
  processGroupId?: number,
): Promise<boolean> {
  const bootId = readBootId();
  const record: WorkerLaunchProviderStarted = {
    schema_version: spec.schema_version,
    attempt_id: spec.attempt_id,
    nonce: spec.nonce,
    instance_id: spec.instance_id,
    team_name: spec.team_name,
    worker_name: spec.worker_name,
    pane_id: spec.pane_id,
    provider: spec.provider,
    created_at: spec.created_at,
    kind: 'worker_launch_provider_started',
    pid: Number.isSafeInteger(pid) ? pid! : null,
    process_start_identity: processStartIdentity,
    containment_nonce: spec.containment_nonce,
    ...(supervisorCompletionPath ? { supervisor_completion_path: supervisorCompletionPath } : {}),
    written_at: new Date().toISOString(),
    authority_digest: spec.authority_digest,
    ...(processGroupId !== undefined ? { process_group_id: processGroupId } : {}),
    ...(bootId !== null ? { boot_id: bootId } : {}),
  };
  try {
    await writeExclusiveAtomic(spec.started_path, record);
    return true;
  } catch {
    return false;
  }
}

export function workerSupervisorCommand(
  command: string, args: string[], paneId: string | undefined, platform: NodeJS.Platform, tty: boolean,
): { command: string; args: string[]; detached: boolean } {
  if (platform !== 'win32' && tty && isHerdrPaneId(paneId)) {
    // Bash monitor mode takes the foreground in a new group within the
    // pane session. Disable job splitting before running the gated wrapper
    // so it and the provider stay in that group. Keep Bash as its leader.
    return {
      command: '/bin/bash',
      args: ['--noprofile', '--norc', '-mc', 'set +m; "$0" "$@"; exit $?', command, ...args],
      detached: false,
    };
  }
  return { command, args, detached: platform !== 'win32' };
}

/**
 * The provider a launch ends up running. A recovery launch runs the activation gate, whose spec names the real provider and its
 * environment (see tmux-session and runtime-v2); that provider is the one the account token and the container check apply to.
 */
function launchedProvider(spec: WorkerLaunchBootstrapSpec): { argv: readonly string[]; env: Record<string, string> } {
  const raw = spec.provider_env.OMC_RECOVERY_GATE_SPEC;
  if (typeof raw !== 'string') return { argv: spec.provider_argv, env: {} };
  const gate = JSON.parse(raw) as { providerArgv: string[]; env?: Record<string, string> };
  return { argv: gate.providerArgv, env: gate.env ?? {} };
}

/**
 * Whether this launch runs its provider inside a container: the provider binary is a container runtime, or the execution backend is not
 * host. An unreadable backend counts as a container, so no account token is fetched for it.
 */
function launchRunsInContainer(providerArgv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (containerRuntimeOfBinary(providerArgv[0]) !== undefined) return true;
  try {
    return resolveExecutionBackend(env) !== 'host';
  } catch {
    return true;
  }
}

export async function runWorkerLaunchBootstrap(value: unknown): Promise<WorkerLaunchBootstrapResult> {
  if (!isValidBootstrapSpec(value)) return { outcome: 'invalid_spec' };
  const spec = value;
  const expected = await readJson(spec.expected_path);
  if (expected.kind !== 'value' || !identityMatches(expected.value, spec)) return { outcome: 'expected_record_invalid' };
  if (!await publishAcknowledgement(spec)) return { outcome: 'ack_conflict' };
  const decision = await waitForBootstrapDecision(spec);
  if (decision === 'timeout') return { outcome: 'decision_timeout' };
  if (decision === 'revoked') return { outcome: 'revoked' };
  // Recovery gates launch one more provider process after this durable
  // bootstrap starts. Mark that handoff so the gate keeps its provider in the
  // process group already captured and proven by this bootstrap. The marker
  // is injected after authority validation and is stripped by the gate before
  // the actual provider receives its environment.
  const baseProviderEnv = buildBootstrapProviderEnvironment(spec, process.env, process.platform);
  // The project's GitHub account token and the worker's chat tokens go only to a host provider process: never into
  // spec.provider_env, which is written to the launch files and sets the authority digest. Both are empty for a container launch.
  // The provider's own environment (a recovery gate's env holds the keyring addresses gh needs, and the lead's alert switches)
  // is what gh reads the token with and what the alert env is built from.
  const provider = launchedProvider(spec);
  const launchEnv = { ...baseProviderEnv, ...provider.env };
  const inContainer = launchRunsInContainer(provider.argv, process.env);
  const accountEnv: Record<string, string> = inContainer
    ? {}
    : await accountSpawnEnv(spec.cwd, launchEnv, GITHUB_ACCOUNT_TOKEN_TIMEOUT_MS);
  // The settings.json env is read only when the lead has an alert switch; the worker's Claude reads the same file.
  const alertEnv: Record<string, string> = inContainer
    ? {}
    : workerAlertSpawnEnv(launchEnv, process.env, () => stringEnv(userSettingsEnv(launchEnv.CLAUDE_CONFIG_DIR || getDefaultClaudeConfigDir()).env));
  const hostOnlyEnv: Record<string, string> = { ...accountEnv, ...alertEnv };
  const providerEnv = { ...baseProviderEnv, ...hostOnlyEnv };
  const publishBinaryAttestationFailure = async (
    message: string,
    options: { providerSpawned?: boolean; cleanupVerified?: boolean } = {},
  ): Promise<void> => {
    const record = {
      ...identityOf(spec),
      kind: 'worker_launch_binary_attestation_failed',
      error: message,
      authority_digest: spec.authority_digest,
      ...(options.providerSpawned ? { provider_spawned: true } : {}),
      ...(options.cleanupVerified ? { cleanup_verified: true } : {}),
      written_at: new Date().toISOString(),
    };
    // The bootstrap must not exit without proof that no provider was created;
    // a transient write failure here would otherwise wedge launch retirement.
    for (;;) {
      try {
        await atomicWriteJson(`${spec.started_path}.binary-attestation-failed`, record);
        return;
      } catch {
        await sleep(25);
      }
    }
  };
  try {
    const launched = await withFileLock(lockPathFor(spec.current_path), async () => {
      if (!await isCurrentLaunchIdentity(spec.current_path, spec)
        || (await readJson(`${spec.decision_path}.retired`)).kind !== 'absent') {
        return { outcome: 'superseded' as const };
      }
      const invocation = process.platform === 'win32'
        ? buildWindowsSupervisorInvocation(spec, process.env, hostOnlyEnv)
        : await materializeProviderSpawnInvocation(buildProviderSpawnInvocation(spec.provider_argv, process.platform, providerEnv), {
          superviseProcessTree: true,
          completionIdentity: spec,
          // Keep the detached shell alive without running the provider until
          // this bootstrap has captured and revalidated its native ownership.
          gateProviderExecution: true,
        });
      // Revalidate before spawning the supervisor; the owner's check ran before the asynchronous acknowledgement handshake.
      if (spec.binary_attestation || spec.binary_attestation_required === true) {
        try {
          assertWorkerBinaryAttested(spec.provider, spec.binary_attestation, true);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await invocation.cleanup().catch(() => undefined);
          await publishBinaryAttestationFailure(message);
          return { outcome: 'binary_attestation_failed' as const, error: message };
        }
      }
      if (process.platform !== 'win32') {
        if (!invocation.completionPath || !invocation.completionBinding) {
          await invocation.cleanup().catch(() => undefined);
          return { outcome: 'provider_spawn_failed' as const };
        }
        try {
          await writeExclusiveAtomic(`${spec.started_path}.completion-binding`, {
            ...identityOf(spec),
            kind: 'worker_launch_completion_binding',
            completion_path: invocation.completionPath,
            containment_nonce: invocation.completionBinding.containment_nonce,
            authority_digest: invocation.completionBinding.authority_digest,
            written_at: new Date().toISOString(),
          });
        } catch {
          await invocation.cleanup().catch(() => undefined);
          return { outcome: 'provider_spawn_failed' as const };
        }
      }
      const supervisor = workerSupervisorCommand(
        invocation.command, invocation.args, spec.pane_id, process.platform, Boolean(process.stdin.isTTY),
      );
      const child = spawn(supervisor.command, supervisor.args, {
        cwd: spec.cwd,
        env: providerEnv,
        stdio: process.platform === 'win32'
          ? ['pipe', 'pipe', 'pipe']
          : invocation.providerGateFd === undefined
            ? 'inherit'
            : ['inherit', 'inherit', 'inherit', 'pipe'],
        detached: supervisor.detached,
      });
      let settled = false;
      let providerPid: number | null = null;
      let providerStartIdentity: string | null = null;
      let supervisedExitCode: number | null = null;
      let launchGroup: ReturnType<typeof captureOwnedProcessGroup> = null;
      const providerGate: Writable | null = invocation.providerGateFd === undefined
        ? null
        : (child.stdio[invocation.providerGateFd] as Writable | null | undefined) ?? null;
      let providerGateReleased = invocation.providerGateFd === undefined;
      let providerGateClosed = false;
      let providerGateReleaseAttempted = false;
      let providerGateError: Error | null = null;
      let providerGateClosePromise: Promise<boolean> | null = null;
      let providerGateOperationPromise: Promise<boolean> | null = null;
      let providerGateOperationResolve: ((value: boolean) => void) | null = null;
      let childExitObserved = false;
      let terminateProviderOnGateError: (() => void) | null = null;
      let supervisorTimer: NodeJS.Timeout | undefined;
      let terminationResult: Promise<Awaited<ReturnType<typeof terminateOwnedProcessGroup>>> | null = null;
      let terminalWritePromise: Promise<void> = Promise.resolve();
      const writeTerminal = (record: Record<string, unknown>): Promise<void> => {
        if (process.platform === 'win32') return atomicWriteJson(`${spec.started_path}.terminal`, record);
        const write = terminalWritePromise.then(async () => {
          const existing = await readJson(`${spec.started_path}.terminal`);
          if (existing.kind === 'value'
            && existing.value
            && typeof existing.value === 'object'
            && !Array.isArray(existing.value)
            && (existing.value as Record<string, unknown>).child_reaped === true
            && (record.child_reaped !== true
              || ((existing.value as Record<string, unknown>).cleanup_verified === true
                && record.cleanup_verified !== true))) return;
          await atomicWriteJson(`${spec.started_path}.terminal`, record);
        });
        terminalWritePromise = write.catch(() => undefined);
        return write;
      };
      let resolveCompletion!: (result: WorkerLaunchBootstrapResult) => void;
      let resolveWindowsReady!: (ready: boolean) => void;
      let resolveWindowsTerminal!: (verified: boolean) => void;
      const windowsReady = new Promise<boolean>(resolve => { resolveWindowsReady = resolve; });
      const windowsTerminal = new Promise<boolean>(resolve => { resolveWindowsTerminal = resolve; });
      if (process.platform === 'win32') {
        // Own control-pipe errors for the entire child lifetime. An EPIPE
        // cannot establish readiness or cleanup; the existing proof paths do.
        child.stdin?.on('error', () => {
          resolveWindowsReady(false);
          resolveWindowsTerminal(false);
        });
        child.stderr?.resume();
        if (invocation.stdinPayload && child.stdin?.writable) {
          child.stdin.write(`${invocation.stdinPayload}\n`);
        }
      }
      if (providerGate) {
        // Own the extra stream's error for its entire lifetime. ChildProcess
        // does not forward errors from additional stdio sockets, so leaving
        // this listener until the supervisor is reaped is part of the
        // launch-ownership protocol.
        providerGate.on('error', error => {
          const gateError = error instanceof Error ? error : new Error(String(error));
          // Once the release callback has succeeded, the provider has taken
          // ownership of the descriptor. Any later stream error is only a
          // diagnostic from that handoff; keep owning the event without
          // converting it into a startup failure or cleanup signal.
          if (providerGateReleased) return;
          providerGateError ??= gateError;
          // A failed stream cannot safely be treated as an EOF/no-execution
          // close. Wake a pending end operation so the caller can switch to
          // creation-bound process-group cleanup.
          providerGateOperationResolve?.(false);
          providerGateOperationResolve = null;
          // Node records exitCode/signalCode before emitting `exit`; include
          // those fields so a listener-order race cannot signal a reaped PID
          // before this bootstrap's own exit callback runs.
          if (!childExitObserved && child.exitCode === null && child.signalCode === null) {
            terminateProviderOnGateError?.();
          }
        });
      }
      if (process.platform === 'win32' && child.stdout) {
        let buffered = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
          buffered += String(chunk);
          if (buffered.length > 16_384) {
            buffered = '';
            resolveWindowsReady(false);
            resolveWindowsTerminal(false);
            return;
          }
          for (;;) {
            const newline = buffered.indexOf('\n');
            if (newline < 0) break;
            const line = buffered.slice(0, newline).trim();
            buffered = buffered.slice(newline + 1);
            if (!line) continue;
            let message: Record<string, unknown>;
            try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
            const matches = message.protocol === WINDOWS_SUPERVISOR_PROTOCOL
              && message.attempt_id === spec.attempt_id
              && message.instance_id === spec.instance_id
              && message.authority_digest === spec.authority_digest
              && message.containment_nonce === spec.containment_nonce;
            if (!matches) continue;
            if (message.kind === 'ready' && Number.isSafeInteger(message.pid) && Number(message.pid) > 0
              && isValidProcessStartIdentity(message.process_start_identity)) {
              providerPid = Number(message.pid);
              providerStartIdentity = String(message.process_start_identity);
              resolveWindowsReady(true);
            } else if (message.kind === 'terminal' && message.pid === providerPid
              && (message.outcome === 'terminated' || message.outcome === 'exit')
              && Number.isSafeInteger(message.exit_code) && Number(message.exit_code) >= 0
              && Number(message.exit_code) <= 0xffffffff
              && message.cleanup_verified === true) {
              supervisedExitCode = Number(message.exit_code);
              void writeExclusiveAtomic(`${spec.started_path}.termination-complete`, {
                ...identityOf(spec), kind: 'worker_launch_termination_complete', cleanup_verified: true,
                pid: providerPid, process_start_identity: providerStartIdentity,
                authority_digest: spec.authority_digest, containment_nonce: spec.containment_nonce,
                outcome: message.outcome,
                ...(Number.isSafeInteger(message.exit_code) ? { exit_code: message.exit_code } : {}),
                written_at: new Date().toISOString(),
              }).catch(() => undefined);
              resolveWindowsTerminal(true);
            }
          }
        });
      }
      const completion = new Promise<WorkerLaunchBootstrapResult>(resolve => {
        resolveCompletion = resolve;
        // On Windows, drain the bound terminal frame before interpreting the
        // supervisor's exit code as the provider's result.
        child.once(process.platform === 'win32' ? 'close' : 'exit', async (exitCode, signal) => {
          if ((settled && process.platform === 'win32') || childExitObserved) return;
          childExitObserved = true;
          settled = true;
          // The child has been reaped. No later gate error may start a
          // process-group signal; cleanup proof below is observation only.
          terminateProviderOnGateError = null;
          if (supervisorTimer) clearInterval(supervisorTimer);
          if (process.platform === 'win32') {
            resolveWindowsReady(false);
            resolveWindowsTerminal(false);
          }
          const effectiveExitCode = supervisedExitCode ?? exitCode;
          const effectiveSignal = supervisedExitCode === null ? signal : null;
          const gateAborted = invocation.providerGateFd !== undefined
            && providerGateClosed
            && !providerGateReleased
            && !providerGateReleaseAttempted;
          const terminalExitCode = gateAborted ? null : effectiveExitCode;
          const terminalSignal = gateAborted ? null : effectiveSignal;
          const terminalPid = providerPid ?? child.pid ?? null;
          const terminalProcessStartIdentity = providerStartIdentity;
          const terminalProcessGroupId = launchGroup?.processGroupId;
          if (process.platform !== 'win32') {
            await writeTerminal({
              ...identityOf(spec), kind: 'worker_launch_provider_terminal',
              outcome: 'cleanup_unverified', cleanup_verified: false, child_reaped: true,
              pid: terminalPid, process_start_identity: terminalProcessStartIdentity,
              ...(terminalProcessGroupId !== undefined ? { process_group_id: terminalProcessGroupId } : {}),
              exit_code: terminalExitCode, signal: terminalSignal, written_at: new Date().toISOString(),
            }).catch(() => undefined);
          }
          const gateOperationResult = providerGateOperationPromise
            ? await Promise.race([
              providerGateOperationPromise,
              sleep(2_000).then(() => false),
            ])
            : true;
          const gateReleaseFailed = invocation.providerGateFd !== undefined
            && providerGateReleaseAttempted
            && (!providerGateReleased || providerGateError !== null || !gateOperationResult);
          const gateTransportFailed = invocation.providerGateFd !== undefined
            && providerGateError !== null;
          const gateCleanupRequired = gateAborted || gateReleaseFailed || gateTransportFailed;
          const groupAbsent = launchGroup !== null
            && await waitForProcessGroupAbsence(launchGroup.processGroupId, Date.now() + 2_000);
          // Windows cleanup remains bound to the supervisor/Job completion
          // proof. POSIX cleanup is proven by this reaped child and its
          // creation-bound process group being absent; an aborted gate with
          // no captured group is safe only when no release was attempted.
          const cleanupVerified = process.platform === 'win32'
            ? await awaitExternalTerminationCompletion(spec) || await readWorkerLaunchCleanupProof(spec)
            : (launchGroup !== null && groupAbsent) || (gateAborted && launchGroup === null);
          await writeTerminal({
            ...identityOf(spec), kind: 'worker_launch_provider_terminal',
            outcome: cleanupVerified ? 'exit' : 'cleanup_unverified', cleanup_verified: cleanupVerified,
            pid: terminalPid, process_start_identity: terminalProcessStartIdentity,
            ...(process.platform !== 'win32' ? { child_reaped: true } : {}),
            ...(process.platform !== 'win32' && terminalProcessGroupId !== undefined
              ? { process_group_id: terminalProcessGroupId } : {}),
            exit_code: terminalExitCode, signal: terminalSignal, written_at: new Date().toISOString(),
          }).catch(() => undefined);
          await invocation.cleanup().catch(() => undefined);
          resolve(gateCleanupRequired
            ? cleanupVerified
              ? { outcome: 'provider_spawn_failed' }
              : { outcome: 'provider_cleanup_unverified' }
            : cleanupVerified
            ? { outcome: 'ran', exitCode: effectiveExitCode, signal: effectiveSignal }
            : { outcome: 'provider_cleanup_unverified' });
        });
        child.once('error', async () => {
          if (settled) return;
          settled = true;
          if (supervisorTimer) clearInterval(supervisorTimer);
          resolveWindowsReady(false);
          resolveWindowsTerminal(false);
          await writeTerminal({
            ...identityOf(spec), kind: 'worker_launch_provider_terminal', outcome: 'error', cleanup_verified: false,
            pid: providerPid ?? child.pid ?? null, process_start_identity: providerStartIdentity, written_at: new Date().toISOString(),
          }).catch(() => undefined);
          await invocation.cleanup().catch(() => undefined);
          resolve({ outcome: 'provider_spawn_failed' });
        });
      });
      const terminateProvider = async (): Promise<boolean> => {
        if (settled) {
          // A failed timer cleanup publishes a live-unreaped terminal but
          // deliberately leaves this observer pending. A later signal is an
          // explicit retry opportunity while the wrapper is still live; once
          // the child exit has been observed, only the reap callback may
          // settle completion.
          if (process.platform !== 'win32' && !childExitObserved
            && child.exitCode === null && child.signalCode === null && launchGroup !== null) {
            const retryResult = await terminateOwnedProcessGroup({
              pid: launchGroup.pid, expectedStartIdentity: launchGroup.processStartIdentity,
              processGroupId: launchGroup.processGroupId,
              deadlineAt: new Date(Date.now() + 2_000).toISOString(), force: true,
            });
            if (retryResult !== 'terminated' && retryResult !== 'already-dead') return false;
            return await waitForProcessGroupAbsence(launchGroup.processGroupId, Date.now() + 2_000);
          }
          return process.platform !== 'win32'
            && launchGroup !== null
            && await waitForProcessGroupAbsence(launchGroup.processGroupId, Date.now() + 2_000);
        }
        if (process.platform === 'win32') {
          if (!providerPid || !providerStartIdentity || !child.stdin?.writable) return false;
          const frame = JSON.stringify({
            protocol: WINDOWS_SUPERVISOR_PROTOCOL, kind: 'terminate', attempt_id: spec.attempt_id,
            instance_id: spec.instance_id,
            authority_digest: spec.authority_digest, containment_nonce: spec.containment_nonce,
          });
          child.stdin.write(`${frame}\n`);
          return await Promise.race([
            windowsTerminal,
            new Promise<false>(resolve => setTimeout(() => resolve(false), 5_000)),
          ]);
        }
        if (child.pid && providerStartIdentity && launchGroup) {
          terminationResult ??= terminateOwnedProcessGroup({
            pid: launchGroup.pid, expectedStartIdentity: launchGroup.processStartIdentity,
            processGroupId: launchGroup.processGroupId,
            deadlineAt: new Date(Date.now() + 2_000).toISOString(), force: true,
          });
          await terminationResult;
          const completed = await new Promise<boolean>(resolve => {
            const timer = setTimeout(() => resolve(false), 2_000);
            void completion.then(result => {
              clearTimeout(timer);
              resolve(result.outcome !== 'provider_cleanup_unverified');
            });
          });
          return completed;
        }
        return false;
      };
      terminateProviderOnGateError = () => {
        if (childExitObserved) return;
        void terminateProvider();
      };
      const closeProviderGate = async (): Promise<boolean> => {
        if (providerGateClosePromise) return providerGateClosePromise;
        if (invocation.providerGateFd === undefined || providerGateReleased) return false;
        providerGateClosed = true;
        const closePromise = (async () => {
          if (!providerGate || providerGate.destroyed) return false;
          let callbackCalled = false;
          let callbackError = false;
          const closeResultPromise = new Promise<boolean>(resolve => {
            providerGateOperationResolve = resolve;
            const finish = (error?: Error | null) => {
              providerGateError ??= error ?? null;
              providerGateOperationResolve = null;
              callbackCalled = true;
              callbackError = providerGateError !== null;
              resolve(!callbackError);
            };
            try {
              providerGate.end(finish);
            } catch {
              providerGateOperationResolve = null;
              resolve(false);
            }
          });
          providerGateOperationPromise = closeResultPromise;
          const closeResult = await Promise.race([
            closeResultPromise,
            sleep(2_000).then(() => false),
          ]);
          if (!callbackCalled && providerGateError !== null) return false;
          if (!closeResult || providerGateError !== null) return false;
          const completed = await Promise.race([
            completion,
            sleep(2_000).then(() => null),
          ]);
          return completed !== null && completed.outcome === 'provider_spawn_failed';
        })();
        providerGateClosePromise = closePromise;
        return closePromise;
      };
      const releaseProviderGate = async (): Promise<boolean> => {
        if (invocation.providerGateFd === undefined) return true;
        if (providerGateReleased) return providerGateError === null;
        if (providerGateReleaseAttempted || providerGateClosed || !providerGate || providerGate.destroyed) return false;
        providerGateReleaseAttempted = true;
        const releasePromise = new Promise<boolean>(resolve => {
          providerGateOperationResolve = resolve;
          try {
            providerGate.end('release\n', (error?: Error | null) => {
              providerGateError ??= error ?? null;
              providerGateOperationResolve = null;
              const released = providerGateError === null;
              if (released) {
                providerGateReleased = true;
                // Do not let a late peer-close event terminate a provider
                // whose release has already completed successfully.
                terminateProviderOnGateError = null;
              }
              resolve(released);
            });
          } catch {
            providerGateOperationResolve = null;
            resolve(false);
          }
        });
        providerGateOperationPromise = releasePromise;
        return await Promise.race([
          releasePromise,
          sleep(2_000).then(() => false),
        ]);
      };
      const cleanupProvider = async (
        outcome: 'provider_spawn_failed' | 'superseded',
      ): Promise<{ outcome: 'provider_spawn_failed' | 'provider_cleanup_unverified' | 'superseded' }> => {
        if (invocation.providerGateFd !== undefined && !providerGateReleaseAttempted) {
          if (await closeProviderGate()) return { outcome };
          return await terminateProvider()
            ? { outcome }
            : { outcome: 'provider_cleanup_unverified' };
        }
        return await terminateProvider()
          ? { outcome }
          : { outcome: 'provider_cleanup_unverified' };
      };
      const cleanupSignals: NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGTERM'];
      const onBootstrapSignal = () => {
        void (invocation.providerGateFd !== undefined && !providerGateReleaseAttempted
          ? closeProviderGate()
          : terminateProvider());
      };
      const ownsSignalLifecycle = Boolean(
        process.env.OMC_WORKER_LAUNCH_SPEC
        || process.env.OMC_WORKER_LAUNCH_SPEC_B64
        || process.env.OMC_WORKER_LAUNCH_SPEC_FILE,
      );
      if (ownsSignalLifecycle) {
        for (const signal of cleanupSignals) process.once(signal, onBootstrapSignal);
        void completion.finally(() => {
          for (const signal of cleanupSignals) process.removeListener(signal, onBootstrapSignal);
        });
      }
      const spawned = await new Promise<boolean>(resolve => {
        child.once('spawn', () => resolve(true));
        child.once('error', () => resolve(false));
      });
      if (!spawned) {
        await completion;
        return { outcome: 'provider_spawn_failed' as const };
      }
      if (process.platform === 'win32') {
        const ready = await Promise.race([
          windowsReady,
          new Promise<false>(resolve => setTimeout(() => resolve(false), 10_000)),
        ]);
        if (!ready || !providerPid || !providerStartIdentity || settled) {
          return cleanupProvider('provider_spawn_failed');
        }
      } else {
        // Bind identity immediately after spawn, before an async handoff can race PID reuse.
        providerPid = child.pid ?? null;
        try {
          providerStartIdentity = child.pid ? getProcessStartIdentitySync(child.pid) : null;
        } catch {
          providerStartIdentity = null;
        }
        if (!child.pid || !providerStartIdentity || settled || !isProcessAlive(child.pid)) {
          return cleanupProvider('provider_spawn_failed');
        }
        try {
          // spawn can fire before Bash has left the bootstrap's group.
          // Never retain or signal that shared PGID, even on gate failure.
          const deadline = Date.now() + 1_000;
          do {
            const group = captureOwnedProcessGroup(child.pid);
            if (group?.processGroupId === child.pid && group.processStartIdentity === providerStartIdentity) {
              launchGroup = group;
              break;
            }
            if (supervisor.detached || !group || group.processStartIdentity !== providerStartIdentity) break;
            await sleep(10);
          } while (!settled && Date.now() < deadline);
        } catch {
          launchGroup = null;
        }
        if (!launchGroup || launchGroup.processStartIdentity !== providerStartIdentity) {
          return cleanupProvider('provider_spawn_failed');
        }
        let reboundIdentity: string | null = null;
        try {
          reboundIdentity = getProcessStartIdentitySync(child.pid);
        } catch {
          reboundIdentity = null;
        }
        if (!reboundIdentity || reboundIdentity !== providerStartIdentity || !isProcessAlive(child.pid)) {
          return cleanupProvider('provider_spawn_failed');
        }
        // Revalidate again after ownership proof, immediately before the provider gate hands execution to the CLI.
        if (spec.binary_attestation || spec.binary_attestation_required === true) {
          try {
            assertWorkerBinaryAttested(spec.provider, spec.binary_attestation, true);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await publishBinaryAttestationFailure(message, { providerSpawned: true });
            const cleaned = await cleanupProvider('provider_spawn_failed');
            if (cleaned.outcome !== 'provider_spawn_failed') return cleaned;
            await publishBinaryAttestationFailure(message, {
              providerSpawned: true,
              cleanupVerified: true,
            });
            return { outcome: 'binary_attestation_failed' as const, error: message };
          }
        }
        if (!await releaseProviderGate() || providerGateError !== null) {
          return cleanupProvider('provider_spawn_failed');
        }
        // Preserve the original settling window, but only after ownership
        // proof has released the provider. This lets quick provider exits be
        // observed before durable start publication/currentness checks.
        if (!spec.release_after_spawn) await new Promise(resolve => setTimeout(resolve, 75));
        if (settled) return { completion };
      }
      if (invocation.completionPath && existsSync(invocation.completionPath)) {
        const exitCode = await readProviderCompletionExitCode(
          invocation.completionPath,
          invocation.completionBinding,
        );
        if (exitCode !== undefined) supervisedExitCode = exitCode;
        return cleanupProvider('provider_spawn_failed');
      }
      if (providerGateError !== null) {
        return cleanupProvider('provider_spawn_failed');
      }
      if (!await isCurrentLaunchIdentity(spec.current_path, spec)
        || (await readJson(`${spec.decision_path}.retired`)).kind !== 'absent') {
        return cleanupProvider('superseded');
      }
      try {
        if (providerGateError !== null) return cleanupProvider('provider_spawn_failed');
        if (!await publishProviderStarted(spec, providerPid ?? child.pid, providerStartIdentity, invocation.completionPath,
          launchGroup?.processGroupId)) {
          return cleanupProvider('provider_spawn_failed');
        }
      } catch {
        return cleanupProvider('provider_spawn_failed');
      }
      if (invocation.completionPath && existsSync(invocation.completionPath)) {
        const exitCode = await readProviderCompletionExitCode(
          invocation.completionPath,
          invocation.completionBinding,
        );
        if (exitCode !== undefined) supervisedExitCode = exitCode;
        const cleaned = await terminateProvider();
        if (!cleaned) return { outcome: 'provider_cleanup_unverified' as const };
        await unlink(spec.started_path).catch(() => {});
        return { outcome: 'provider_spawn_failed' as const };
      }
      if (!await isCurrentLaunchIdentity(spec.current_path, spec)
        || (await readJson(`${spec.decision_path}.retired`)).kind !== 'absent') {
        const cleaned = await terminateProvider();
        if (!cleaned) return { outcome: 'provider_cleanup_unverified' as const };
        await unlink(spec.started_path).catch(() => {});
        return { outcome: 'superseded' as const };
      }
      if (invocation.completionPath) {
        let pollingCompletion = false;
        supervisorTimer = setInterval(() => {
          if (pollingCompletion || settled || !providerStartIdentity || !child.pid) return;
          pollingCompletion = true;
          void readFile(invocation.completionPath!, 'utf8').then(async raw => {
            const exitCode = parseProviderCompletionExitCode(raw, invocation.completionBinding);
            if (exitCode === undefined) return;
            supervisedExitCode = exitCode;
            const cleaned = await terminateProvider();
            if (!cleaned && !settled) {
              settled = true;
              if (supervisorTimer) clearInterval(supervisorTimer);
              await writeTerminal({
                ...identityOf(spec), kind: 'worker_launch_provider_terminal', outcome: 'cleanup_unverified', cleanup_verified: false,
                pid: child.pid ?? null, process_start_identity: providerStartIdentity, exit_code: exitCode, signal: null, written_at: new Date().toISOString(),
                ...(process.platform !== 'win32' && launchGroup ? { child_reaped: false, process_group_id: launchGroup.processGroupId } : {}),
              }).catch(() => undefined);
              // Keep the child handle, transport, and completion observer
              // alive until the wrapper actually exits. The runtime CLI exits
              // immediately on a resolved failure, which would otherwise
              // discard the only reap callback and leave this terminal live.
              if (process.platform === 'win32') {
                await invocation.cleanup().catch(() => undefined);
                resolveCompletion({ outcome: 'provider_cleanup_unverified' });
              }
            }
          }).catch(() => undefined).finally(() => { pollingCompletion = false; });
        }, DEFAULT_POLL_INTERVAL_MS);
        supervisorTimer.unref();
      }
      if (process.platform === 'win32') {
        let pollingTermination = false;
        supervisorTimer = setInterval(() => {
          if (pollingTermination || settled || !providerPid || !providerStartIdentity) return;
          pollingTermination = true;
          void readJson(`${spec.started_path}.termination-request`).then(async request => {
            if (request.kind !== 'value') return;
            const record = request.value as Record<string, unknown>;
            if (!identityMatches(record, spec) || record.kind !== 'worker_launch_termination_request'
              || record.operation !== 'terminate' || record.pid !== providerPid
              || record.process_start_identity !== providerStartIdentity
              || record.authority_digest !== spec.authority_digest
              || record.containment_nonce !== spec.containment_nonce) return;
            const cleaned = await terminateProvider();
            if (!cleaned && !settled) {
              await writeTerminal({
                ...identityOf(spec), kind: 'worker_launch_provider_terminal', outcome: 'cleanup_unverified', cleanup_verified: false,
                pid: providerPid, process_start_identity: providerStartIdentity, exit_code: null, signal: null, written_at: new Date().toISOString(),
              }).catch(() => undefined);
            }
          }).catch(() => undefined).finally(() => { pollingTermination = false; });
        }, DEFAULT_POLL_INTERVAL_MS);
        supervisorTimer.unref();
      }
      return { completion };
    });
    if ('completion' in launched) {
      if (!launched.completion) return { outcome: 'provider_spawn_failed' };
      return await launched.completion;
    }
    return launched;
  } catch {
    return { outcome: 'provider_spawn_failed' };
  }
}

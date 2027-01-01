import { createHash, randomUUID } from 'crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { execFileSync } from 'node:child_process';

import { getNativeContainedFs } from '../graph/runtime/native-contained-fs.js';
import type { TeamRuntimeOwnerEpoch } from './types.js';
import { absPath, TeamPaths } from './state-paths.js';

export interface OwnerFence {
  epoch: number;
  nonce: string;
}

export interface OwnerEpochRecord extends TeamRuntimeOwnerEpoch {
  schema_version: 1;
  service_owner_started_at?: string;
  /** The owner reads shutdown requests from its mailbox. Owners of older versions lack this field and never answer. */
  shutdown_mailbox?: true;
  heartbeat?: { observed_at: string; detail?: string };
  payload_hash: string;
}

export interface OwnerEpochInput {
  pid?: number;
  serviceOwnerStartedAt?: string;
  processStartedAt?: string;
  nonce?: string;
  heartbeat?: OwnerEpochRecord['heartbeat'];
}

export type OwnerFenceCheck = { ok: true; record: OwnerEpochRecord } | { ok: false; reason: 'missing' | 'malformed' | 'superseded' | 'mismatch' };

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  // Same rules as JSON.stringify: an undefined array element becomes null and an undefined property is omitted.
  if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item ?? null)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`;
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

function recordBytes(record: Omit<OwnerEpochRecord, 'payload_hash'>): string {
  const payloadHash = digest(record);
  return canonicalize({ ...record, payload_hash: payloadHash });
}

function parseRecord(path: string, expectedEpoch?: number): OwnerEpochRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as OwnerEpochRecord;
    if (parsed.schema_version !== 1 || !Number.isSafeInteger(parsed.epoch) || parsed.epoch < 1
      || (expectedEpoch !== undefined && parsed.epoch !== expectedEpoch)
      || typeof parsed.nonce !== 'string' || parsed.nonce.length === 0
      || !Number.isSafeInteger(parsed.pid) || parsed.pid < 1
      || !isValidProcessStartIdentity(parsed.process_started_at) || typeof parsed.payload_hash !== 'string') return null;
    const { payload_hash, ...unsigned } = parsed;
    return digest(unsigned) === payload_hash ? parsed : null;
  } catch {
    return null;
  }
}

function darwinProcessStartFromKinfo(raw: Buffer, nowSeconds = Math.floor(Date.now() / 1000)): string | null {
  // `kern.proc.pid` returns `struct kinfo_proc`; its first member is `extern_proc`,
  // whose documented leading union is `timeval p_starttime` on supported 64-bit Darwin.
  if (raw.length < 16) return null;
  const seconds = raw.readBigUInt64LE(0);
  const micros = raw.readBigUInt64LE(8);
  if (seconds < 946684800n || seconds > BigInt(nowSeconds + 86400) || micros >= 1_000_000n) return null;
  return `${seconds}:${micros}`;
}

/**
 * `timeoutMs` bounds every exec-based probe (PowerShell, sysctl, ps) when a caller passes it; without it each probe runs
 * unbounded. The Linux /proc read is a synchronous file read and is not bounded.
 */
export function processStartIdentityForPlatform(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  exec: typeof execFileSync = execFileSync,
  timeoutMs?: number,
): string | null {
  return probeProcessStartIdentityForPlatform(pid, platform, exec, readFileSync, false, timeoutMs).identity;
}

interface ProcessStartIdentityProbe {
  identity: string | null;
  precise: boolean;
  terminal?: boolean;
}

function darwinProcessStartIdentityFromNative(pid: number): string | null {
  try {
    const native = getNativeContainedFs();
    if (typeof native.processStartTime !== 'function') return null;
    const started = native.processStartTime(pid);
    if (!started || typeof started !== 'object' || Array.isArray(started)
      || !Number.isSafeInteger(started.seconds) || started.seconds < 946684800
      || started.seconds > Math.floor(Date.now() / 1000) + 86400
      || !Number.isSafeInteger(started.microseconds) || started.microseconds < 1
      || started.microseconds >= 1_000_000) return null;
    return `darwin:${started.seconds}:${started.microseconds}`;
  } catch {
    // A missing addon, old addon, or failed kernel probe is unknown.
    return null;
  }
}

/**
 * Shared process-creation probes used by both the historical owner-election
 * format and the strict resource-ownership format.  The owner-election
 * format intentionally retains its Darwin `ps` fallback for compatibility;
 * destructive resource matching calls this same probe in strict mode, where
 * that fallback is reported as unavailable instead.
 */
function probeProcessStartIdentityForPlatform(
  pid: number,
  platform: NodeJS.Platform,
  exec: typeof execFileSync,
  read: typeof readFileSync,
  strict: boolean,
  timeoutMs?: number,
): ProcessStartIdentityProbe {
  if (!Number.isSafeInteger(pid) || pid < 1) return { identity: null, precise: false };
  const bound = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  try {
    if (platform === 'linux') {
      const stat = read(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      const ticks = fields[19];
      if (!ticks) return { identity: null, precise: false };
      if (!strict) {
        // Zombies retain their PID and start ticks until the parent reaps them.
        return { identity: `linux:${ticks}`, precise: false, terminal: fields[0] === 'Z' || fields[0] === 'X' };
      }
      if (!/^[1-9]\d*$/.test(ticks)) return { identity: null, precise: false };
      const bootId = String(read('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bootId)) {
        return { identity: null, precise: false };
      }
      return { identity: `linux:${bootId}:${ticks}`, precise: true };
    }
    if (platform === 'win32') {
      // .NET StartTime.Ticks is an absolute UTC creation timestamp, not an
      // uptime-relative value, so pairing it with the PID remains unique
      // across reboots without a separate boot identifier.
      const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`;
      // A bounded probe that does not answer in time is an unknown identity, not a hang of the hook.
      const ticks = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
        { encoding: 'utf8', windowsHide: true, ...bound }).trim();
      return /^[1-9]\d*$/.test(ticks)
        ? { identity: `win32:${ticks}`, precise: true }
        : { identity: null, precise: false };
    }
    if (platform === 'darwin') {
      if (strict) {
        const identity = darwinProcessStartIdentityFromNative(pid);
        return identity ? { identity, precise: true } : { identity: null, precise: false };
      }
      try {
        const raw = exec('/usr/sbin/sysctl', ['-b', `kern.proc.pid.${pid}`], {
          encoding: null, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], ...bound,
        });
        const birth = darwinProcessStartFromKinfo(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
        if (birth) return { identity: `darwin:${birth}`, precise: true };
      } catch (error: unknown) {
        // A sysctl cut short by the caller's bound is unknown. The portable listing would answer with a coarser token
        // that the marker and hand-over comparisons do not match, so it is not consulted.
        if ((error as NodeJS.ErrnoException).code === 'ETIMEDOUT') return { identity: null, precise: false };
        // Any other sysctl failure falls through to the historical portable process listing.
      }
      const started = exec('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, ...bound,
      }).trim();
      const startedAtMs = Date.parse(started);
      return started && Number.isFinite(startedAtMs)
        ? { identity: `darwin:${Math.floor(startedAtMs / 1000)}:0`, precise: false }
        : { identity: null, precise: false };
    }
    if (strict) return { identity: null, precise: false };
    const started = exec('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', ...bound }).trim();
    return started
      ? { identity: `${platform}:${started}`, precise: false }
      : { identity: null, precise: false };
  } catch {
    return { identity: null, precise: false };
  }
}

export function isValidProcessStartIdentity(value: unknown, platform: NodeJS.Platform = process.platform): value is string {
  if (typeof value !== 'string' || value.length > 1024) return false;
  if (platform === 'linux') return /^linux:[1-9]\d*$/.test(value);
  if (platform === 'win32') return /^win32:[1-9]\d*$/.test(value);
  if (platform === 'darwin') {
    const match = /^darwin:([1-9]\d*):(\d+)$/.exec(value);
    return match !== null && Number(match[2]) < 1_000_000;
  }
  const separator = value.indexOf(':');
  return separator > 0 && value.slice(0, separator) === platform
    && value.slice(separator + 1).length > 0 && !/[\u0000-\u001f\u007f]/.test(value.slice(separator + 1));
}

/**
 * Return a process creation token suitable for destructive resource
 * ownership.  Unlike `processStartIdentityForPlatform`, this never uses the
 * Darwin second-resolution `ps` fallback and includes Linux boot identity so
 * PID/start-tick reuse after reboot cannot match.
 */
export function strictProcessStartIdentityForPlatform(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  exec: typeof execFileSync = execFileSync,
  read: typeof readFileSync = readFileSync,
): string | null {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2_147_483_647) return null;
  const result = probeProcessStartIdentityForPlatform(pid, platform, exec, read, true);
  return result.precise ? result.identity : null;
}

export function isValidStrictProcessStartIdentity(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): value is string {
  if (typeof value !== 'string' || value.length > 1024) return false;
  if (platform === 'linux') {
    return /^linux:[A-Za-z0-9][A-Za-z0-9._-]*:[1-9]\d*$/.test(value);
  }
  if (platform === 'darwin') {
    const match = /^darwin:([1-9]\d*):(\d+)$/.exec(value);
    // A zero-microsecond Darwin token is indistinguishable from the legacy
    // second-resolution fallback and is not destructive evidence.
    return match !== null && Number(match[2]) > 0 && Number(match[2]) < 1_000_000;
  }
  if (platform === 'win32') return /^win32:[1-9]\d*$/.test(value);
  return false;
}

/** Hook callers and the hand-over lock pass `PROCESS_START_PROBE_TIMEOUT_MS`; other callers leave the probe unbounded. */
export const PROCESS_START_PROBE_TIMEOUT_MS = 1000;

export function currentProcessStartIdentity(pid: number = process.pid, timeoutMs?: number): string | null {
  return processStartIdentityForPlatform(pid, process.platform, execFileSync, timeoutMs);
}

export function currentStrictProcessStartIdentity(pid: number = process.pid): string | null {
  return strictProcessStartIdentityForPlatform(pid);
}

export type ProcessIdentityObservation = 'matching' | 'dead' | 'unknown';

/**
 * Observe one strict process incarnation.  `unknown` is deliberately
 * distinct from `dead`: an unavailable or coarse probe never authorizes
 * destructive cleanup.
 */
export function observeProcessIdentity(
  record: Pick<TeamRuntimeOwnerEpoch, 'pid' | 'process_started_at'>,
): ProcessIdentityObservation {
  if (!Number.isSafeInteger(record.pid) || record.pid < 1
    || !isValidStrictProcessStartIdentity(record.process_started_at)) return 'unknown';
  try {
    process.kill(record.pid, 0);
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown';
  }
  const observed = currentStrictProcessStartIdentity(record.pid);
  if (!observed || !isValidStrictProcessStartIdentity(observed)) return 'unknown';
  return observed === record.process_started_at ? 'matching' : 'dead';
}

/**
 * Whether a recorded start identity may name the same process as an observed one. A Darwin token with zero microseconds is the
 * second-resolution form (ps), which matches any token of the same second; every other pair must be equal.
 */
export function processStartIdentitiesMayMatch(recorded: string, observed: string): boolean {
  if (recorded === observed) return true;
  const recordedDarwin = /^darwin:([1-9]\d*):(\d+)$/.exec(recorded);
  const observedDarwin = /^darwin:([1-9]\d*):(\d+)$/.exec(observed);
  return recordedDarwin !== null && observedDarwin !== null
    && recordedDarwin[1] === observedDarwin[1]
    && (recordedDarwin[2] === '0' || observedDarwin[2] === '0');
}


export function isProcessIdentityDead(record: Pick<OwnerEpochRecord, 'pid' | 'process_started_at'>, timeoutMs?: number): boolean {
  if (!Number.isSafeInteger(record.pid) || record.pid < 1 || !isValidProcessStartIdentity(record.process_started_at)) return false;
  try {
    process.kill(record.pid, 0);
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  const { identity, terminal } = probeProcessStartIdentityForPlatform(record.pid, process.platform, execFileSync, readFileSync, false, timeoutMs);
  // Unknown or malformed identity is never positive proof of death.
  return isValidProcessStartIdentity(identity) && (terminal === true || !processStartIdentitiesMayMatch(record.process_started_at, identity));
}

export function readLatestOwnerEpoch(cwd: string, teamName: string): OwnerEpochRecord | null {
  const directory = absPath(cwd, TeamPaths.ownerEpochs(teamName));
  if (!existsSync(directory)) return null;
  const epochs = readdirSync(directory)
    .map((name) => /^([1-9]\d*)\.json$/.exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]))
    .sort((a, b) => b - a);
  const latestEpoch = epochs[0];
  if (latestEpoch === undefined) return null;
  const record = parseRecord(join(directory, `${latestEpoch}.json`), latestEpoch);
  if (!record) throw new Error('invalid_owner_epoch_record');
  return record;
}

/** Publish a complete, canonical epoch through a hard link. Epoch files are never reclaimed. */
export function publishOwnerEpoch(cwd: string, teamName: string, epoch: number, input: OwnerEpochInput = {}): OwnerEpochRecord {
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('invalid_owner_epoch');
  const pid = input.pid ?? process.pid;
  const nonce = input.nonce ?? randomUUID();
  if (!Number.isSafeInteger(pid) || pid < 1 || nonce.length === 0) throw new Error('invalid_owner_epoch');
  const target = absPath(cwd, TeamPaths.ownerEpoch(teamName, epoch));
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const start = input.processStartedAt ?? currentProcessStartIdentity(pid);
  if (!isValidProcessStartIdentity(start)) throw new Error('process_start_identity_unavailable');
  const unsigned = {
    schema_version: 1 as const,
    epoch,
    nonce,
    pid,
    process_started_at: start,
    ...(input.serviceOwnerStartedAt ? { service_owner_started_at: input.serviceOwnerStartedAt } : {}),
    shutdown_mailbox: true as const,
    created_at: new Date().toISOString(),
    ...(input.heartbeat ? { heartbeat: input.heartbeat } : {}),
  };
  const bytes = recordBytes(unsigned);
  const record = JSON.parse(bytes) as OwnerEpochRecord;
  const temp = join(dirname(target), `.${epoch}.${record.nonce}.${randomUUID()}.tmp`);
  writeFileSync(temp, bytes, { encoding: 'utf8', mode: 0o600, flush: true });
  try {
    linkSync(temp, target);
  } catch (error: unknown) {
    const existing = parseRecord(target, epoch);
    try { unlinkSync(temp); } catch { /* unique losing temp cleanup is best-effort */ }
    // A competing successor won this epoch. Returning its verified record makes the loser
    // observe the fence it does not hold rather than attempting deletion or reclamation.
    if (existing) return existing;
    throw error;
  }
  const verified = parseRecord(target, epoch);
  if (!verified || canonicalize(verified) !== bytes) throw new Error('owner_epoch_publication_verification_failed');
  // Verification precedes unlinking only the successful temporary alias.
  unlinkSync(temp);
  return verified;
}

export function requireOwnerProcessIdentity(
  record: OwnerEpochRecord,
  pid = process.pid,
  processStartedAt = currentProcessStartIdentity(pid),
): OwnerEpochRecord {
  if (!processStartedAt || record.pid !== pid || record.process_started_at !== processStartedAt) {
    throw new Error('runtime_owner_fence_lost');
  }
  return record;
}

export function checkOwnerFence(cwd: string, teamName: string, fence: OwnerFence): OwnerFenceCheck {
  let latest: OwnerEpochRecord | null;
  try { latest = readLatestOwnerEpoch(cwd, teamName); } catch { return { ok: false, reason: 'malformed' }; }
  if (!latest) return { ok: false, reason: 'missing' };
  if (latest.epoch !== fence.epoch) return { ok: false, reason: 'superseded' };
  if (latest.nonce !== fence.nonce) return { ok: false, reason: 'mismatch' };
  return { ok: true, record: latest };
}

export function requireOwnerFence(cwd: string, teamName: string, fence: OwnerFence): OwnerEpochRecord {
  const result = checkOwnerFence(cwd, teamName, fence);
  if (!result.ok) throw new Error('runtime_owner_fence_lost');
  return result.record;
}

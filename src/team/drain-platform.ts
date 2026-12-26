import { spawnSync as nodeSpawnSync } from 'node:child_process';
import {
  existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, statSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { checkoutFile, commonDir, sameFile } from './drain-batch.js';

const ROOT_OPEN_LOCKS = new Set(['shallow.lock', 'packed-refs.lock', 'packed-refs.new']);

export const DARWIN_CAPTURE_BUDGET_MS = 250;
export const RESERVATION_ENV = 'OMC_DRAIN_RESERVATION';

export interface PlatformProbeOptions {
  platform?: NodeJS.Platform;
  spawnSync?: typeof nodeSpawnSync;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
  budgetMs?: number;
  probeTimeoutMs?: number;
  psTimeoutMs?: number;
}

export interface TrackedWriter { pid: number; start: string; group?: number }

function hasReservationMarker(pid: string, scratch: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`).includes(Buffer.from(`${RESERVATION_ENV}=${scratch}\0`));
  } catch {
    return false;
  }
}

// Linux allocates PIDs upwards, so a command's descendants have PIDs above the
// command's own PID. Scanning only that window keeps finish() independent of the
// number of host processes. Returns undefined when a full scan is required.
const RECENT_PID_SCAN_LIMIT = 4096;
export function pidScanRange(since: number, lastPid: number | undefined): string[] | undefined {
  if (lastPid === undefined || !Number.isSafeInteger(since) || since <= 0) return undefined;
  // A PID below the command's own PID means the counter wrapped since it started.
  if (lastPid < since || lastPid - since > RECENT_PID_SCAN_LIMIT) return undefined;
  const ids: string[] = [];
  for (let pid = since; pid <= lastPid; pid++) ids.push(String(pid));
  return ids;
}

// /proc/loadavg field 5 is the most recently allocated PID.
function lastAllocatedPid(): number | undefined {
  try {
    const pid = Number(readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/)[4]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function markerPattern(scratch: string): RegExp {
  const escaped = scratch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${RESERVATION_ENV}=${escaped}(?:\\s|$)`);
}

function trackedDarwinWriters(scratch: string, probes: PlatformProbeOptions): TrackedWriter[] {
  const spawn = probes.spawnSync ?? nodeSpawnSync;
  const writers: TrackedWriter[] = [];
  try {
    const ps = spawn('ps', ['-eww', '-axo', 'pid=,pgid=,stat=,command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: probes.psTimeoutMs ?? DARWIN_CAPTURE_BUDGET_MS,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (ps.status !== 0 || !ps.stdout) return writers;
    const marker = markerPattern(scratch);
    for (const line of ps.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match || match[3].startsWith('Z') || !marker.test(match[4])) continue;
      writers.push({ pid: Number(match[1]), start: '', group: Number(match[2]) });
    }
  } catch { /* Never prevent cancellation. */ }
  return writers;
}

// Reservation-marked shells and helpers can launch Git later; process names
// such as bash or sleep must not hide them from termination.
export function trackedWriters(scratch: string, since?: number, probes: PlatformProbeOptions = {}): TrackedWriter[] {
  const platform = probes.platform ?? process.platform;
  if (platform === 'darwin') return trackedDarwinWriters(scratch, probes);
  if (platform !== 'linux') return [];
  const writers: TrackedWriter[] = [];
  try {
    const ids = (since === undefined ? undefined : pidScanRange(since, lastAllocatedPid())) ??
      readdirSync('/proc');
    for (const id of ids) {
      if (!/^\d+$/.test(id)) continue;
      try {
        if (!hasReservationMarker(id, scratch)) continue;
        const stat = readFileSync(`/proc/${id}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z') continue;
        writers.push({ pid: Number(id), start: fields[19] });
      } catch { /* Processes may exit or deny inspection. */ }
    }
  } catch { /* Never prevent cancellation. */ }
  return writers;
}

export function signalTrackedWriters(
  scratch: string, signal: NodeJS.Signals, group?: number, probes: PlatformProbeOptions = {},
): void {
  const platform = probes.platform ?? process.platform;
  const kill = probes.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  for (const writer of trackedWriters(scratch, undefined, probes)) {
    try {
      if (platform === 'darwin') {
        // Group members already received the group signal. A second TERM can
        // interrupt a trap handler that is exec'ing a replacement writer.
        if (group !== undefined && writer.group === group) continue;
        kill(writer.pid, signal);
        continue;
      }
      if (platform !== 'linux') continue;
      const stat = readFileSync(`/proc/${writer.pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (group && Number(fields[2]) === group) continue;
      if (fields[0] !== 'Z' && fields[19] === writer.start) kill(writer.pid, signal);
    } catch { /* The writer exited or its pid was recycled. */ }
  }
}

function isOpenLockPath(path: string): boolean {
  return ROOT_OPEN_LOCKS.has(path) ||
    /^(?:worktrees\/[^/]+\/)?(?:index|(?:logs\/)?(?:HEAD|refs\/.+))\.lock$/.test(path);
}

function openLockPin(scratch: string, path: string): string {
  if (ROOT_OPEN_LOCKS.has(path)) return join(scratch, path);
  if (/^(?:worktrees\/[^/]+\/)?index\.lock$/.test(path)) return join(scratch, dirname(path), 'open-index.lock');
  return join(scratch, 'open', path);
}

function pinOpenLock(scratch: string, lock: string, path: string): void {
  const target = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
  if (!target?.isFile() || !target.ino) return;
  const pin = openLockPin(scratch, path);
  mkdirSync(dirname(pin), { recursive: true });
  if (sameFile(pin, lock)) return;
  if (existsSync(pin)) unlinkSync(pin);
  linkSync(lock, pin);
  const pinned = lstatSync(pin, { bigint: true });
  if (pinned.ino !== target.ino || pinned.dev !== target.dev) unlinkSync(pin);
}

function captureDarwinOpenLocks(scratch: string, group: number, probes: PlatformProbeOptions): void {
  const spawn = probes.spawnSync ?? nodeSpawnSync;
  const now = probes.now ?? Date.now;
  const deadline = now() + Math.max(0, probes.budgetMs ?? DARWIN_CAPTURE_BUDGET_MS);
  const probeLimit = probes.probeTimeoutMs ?? 2000;
  const timeLeft = () => Math.max(1, Math.min(probeLimit, deadline - now()));
  try {
    const common = realpathSync(commonDir(dirname(scratch)));
    const ps = spawn('ps', ['-axo', 'pid=,pgid=,comm='], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: timeLeft(), windowsHide: true,
    });
    if (ps.status !== 0 || !ps.stdout) return;
    for (const line of ps.stdout.split('\n')) {
      if (now() >= deadline) return;
      const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (!match || Number(match[2]) !== group || basename(match[3]) !== 'git') continue;
      if (now() >= deadline) return;
      const lsof = spawn('/usr/sbin/lsof', ['-nP', '-p', match[1], '-F', 'pafni'], {
        encoding: 'utf8', timeout: timeLeft(), windowsHide: true,
      });
      if (lsof.status !== 0 && !lsof.stdout) continue;
      let mode = '';
      let name = '';
      let inode = '';
      const flush = () => {
        if ((mode.includes('w') || mode.includes('u')) && name.startsWith(common + sep)) {
          const path = name.slice(common.length + 1);
          if (isOpenLockPath(path) && checkoutFile(common, path) === name) {
            try {
              const target = lstatSync(name, { bigint: true, throwIfNoEntry: false });
              if (target?.isFile() && target.ino && (!inode || BigInt(inode) === target.ino)) {
                pinOpenLock(scratch, name, path);
              }
            } catch { /* One descriptor can close while others still need pinning. */ }
          }
        }
        mode = '';
        name = '';
        inode = '';
      };
      for (const field of lsof.stdout.split('\n')) {
        const kind = field[0];
        const value = field.slice(1);
        if (kind === 'f') flush();
        else if (kind === 'a') mode = value;
        else if (kind === 'n') name = value;
        else if (kind === 'i') inode = value;
      }
      flush();
    }
  } catch { /* Never prevent cancellation or remove an unverifiable lock. */ }
}

// Fetch during pack transfer and nested add during filtering hold locks
// before any hook can pin them. Require a writable descriptor in our Git group.
export function captureOpenLocks(scratch: string, group: number, probes: PlatformProbeOptions = {}): void {
  const platform = probes.platform ?? process.platform;
  if (platform === 'darwin') {
    captureDarwinOpenLocks(scratch, group, probes);
    return;
  }
  if (platform !== 'linux') return;
  try {
    const common = realpathSync(commonDir(dirname(scratch)));
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const proc = `/proc/${id}`;
      try {
        const stat = readFileSync(`${proc}/stat`, 'utf8');
        if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== group &&
            !readFileSync(`${proc}/environ`).includes(Buffer.from(`${RESERVATION_ENV}=${scratch}\0`))) continue;
        for (const fd of readdirSync(`${proc}/fd`)) {
          try {
            // Discover linked indexes from descriptors without scanning every worktree.
            const lock = readlinkSync(`${proc}/fd/${fd}`);
            if (!lock.startsWith(common + sep)) continue;
            const path = lock.slice(common.length + 1);
            // Reflog expiry, shallow fetch and pack-refs hold locks before hooks.
            if (!isOpenLockPath(path)) continue;
            if (checkoutFile(common, path) !== lock) continue;
            const target = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
            if (!target?.isFile() || !target.ino) continue;
            const open = statSync(`${proc}/fd/${fd}`, { bigint: true, throwIfNoEntry: false });
            if (open?.ino !== target.ino || open.dev !== target.dev) continue;
            const flags = /^flags:\s+([0-7]+)/m.exec(readFileSync(`${proc}/fdinfo/${fd}`, 'utf8'));
            if (!flags || !(parseInt(flags[1], 8) & 3)) continue;
            pinOpenLock(scratch, lock, path);
          } catch {
            // One descriptor can close while others still need pinning.
          }
        }
      } catch {
        // Processes may exit or deny inspection.
      }
    }
  } catch {
    // Never prevent cancellation or remove an unverifiable lock.
  }
}


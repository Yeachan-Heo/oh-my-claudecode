/* global process */
import { existsSync, readdirSync, lstatSync, readFileSync, readlinkSync, unlinkSync, mkdirSync, writeFileSync, renameSync, openSync, closeSync, writeSync } from 'fs';
import { type as osType } from 'os';
import { dirname, isAbsolute, join, resolve, sep } from 'path';
import { createHash, randomUUID } from 'crypto';
import { spawnSync } from 'child_process';

const NAME = /^[a-f0-9]{64}\.json$/;

/** Resolve paths for identity comparisons; only Windows has case-insensitive paths. */
export function pathIdentity(path) {
  const normalized = resolve(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Start identity of a live process (Linux: /proc start time; macOS and Windows: a bounded probe), or null when unknown. */
export function identity(pid, probeTimeoutMs = 3000) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      return close < 0 ? null : (stat.substring(close + 2).split(' ')[19] || null);
    } catch { return null; }
  }
  if (process.platform === 'darwin') {
    try {
      if (probeTimeoutMs <= 0) return null;
      const timeout = Math.max(1, Math.min(2000, Math.floor(probeTimeoutMs)));
      const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
      const value = new Date(`${result.stdout?.trim() ?? ''} UTC`).getTime();
      return result.status === 0 && Number.isFinite(value) ? String(value) : null;
    } catch { return null; }
  }
  if (process.platform === 'win32') {
    try {
      if (probeTimeoutMs <= 0) return null;
      const timeout = Math.max(1, Math.min(3000, Math.floor(probeTimeoutMs)));
      const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().Ticks`], { encoding: 'utf8', timeout, windowsHide: true });
      const ticks = result.stdout?.trim().match(/^\d+$/)?.[0];
      return ticks ? `ticks:${ticks}` : null;
    } catch { return null; }
  }
  return null;
}

function identities(pids, probeTimeoutMs = 3000, records = []) {
  const validPids = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  if (probeTimeoutMs <= 0) return new Map();
  if (process.platform === 'win32') {
    try {
      // #5499: read MachineGuid inside the existing host. Pass registry data
      // as data, not script, and select local PIDs only after knowing the GUID.
      const candidates = records.map(({ record }) => ({ host: record.host, id: record.pid }))
        .filter(({ host, id }) => typeof host === 'string' && /^Windows_NT:[a-f0-9-]+\|$/i.test(host) && id > 0 && id <= 2147483647);
      if (!validPids.length && !candidates.length) return new Map();
      const command = `
        $guid = $null
        try { $guid = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography','MachineGuid',$null) } catch {}
        $ids = @(${validPids.join(',')})
        $records = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
        foreach ($record in $records) {
          if ($guid -and $record.host -ceq ('Windows_NT:' + $guid + '|')) { $ids += $record.id }
        }
        $items = if ($ids.Count) { Get-Process -Id ($ids | Select-Object -Unique) -ErrorAction SilentlyContinue | Select-Object Id,@{Name='StartTicks';Expression={[string]$_.StartTime.ToUniversalTime().Ticks}} }
        @{MachineGuid=$guid;Items=@($items)} | ConvertTo-Json -Depth 3 -Compress`;
      const timeout = Math.max(1, Math.min(3000, Math.floor(probeTimeoutMs)));
      const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], { input: JSON.stringify(candidates), encoding: 'utf8', timeout, windowsHide: true });
      if (result.status !== 0) return new Map();
      const { MachineGuid, Items } = JSON.parse(result.stdout);
      if (typeof MachineGuid === 'string' && /^[a-f0-9-]+$/i.test(MachineGuid)) {
        systemMachine = `Windows_NT:${MachineGuid}`;
        for (const { host, id } of candidates) if (host === `${systemMachine}|`) validPids.push(id);
      }
      return new Map(Items
        .map(item => [Number(item?.Id), item?.StartTicks])
        .filter(([pid, ticks]) => validPids.includes(pid) && typeof ticks === 'string' && /^\d+$/.test(ticks))
        .map(([pid, ticks]) => [pid, `ticks:${ticks}`]));
    } catch { return new Map(); }
  }

  if (!validPids.length) return new Map();
  if (process.platform === 'darwin') {
    // One `ps` for every pid instead of one spawn per registry record. ps prints
    // the live pids and exits 1 when none of them exist (some BSD builds also
    // when only some are gone), so a missing pid is simply absent from the map.
    try {
      const timeout = Math.max(1, Math.min(2000, Math.floor(probeTimeoutMs)));
      // LC_ALL=C and TZ=UTC, read as UTC: a localized or zoned lstart would give two identities for one process, and a record
      // written with the local zone would not match a later read.
      const result = spawnSync('ps', ['-p', validPids.join(','), '-o', 'pid=,lstart='], { encoding: 'utf8', timeout, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
      if (result.error || (result.status !== 0 && result.status !== 1)) return new Map();
      const found = new Map();
      for (const line of (result.stdout ?? '').split('\n')) {
        const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
        const pid = Number(match?.[1]);
        const value = match ? new Date(`${match[2]} UTC`).getTime() : NaN;
        if (validPids.includes(pid) && Number.isFinite(value)) found.set(pid, String(value));
      }
      return found;
    } catch { return new Map(); }
  }

  const deadline = Date.now() + probeTimeoutMs;
  const result = new Map();
  for (const pid of validPids) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const start = identity(pid, remaining);
    if (start) result.set(pid, start);
  }
  return result;
}
// Where this process runs: the machine id (Linux: /etc/machine-id, else /var/lib/dbus/machine-id; Windows: MachineGuid, macOS:
// IOPlatformUUID, each read once per process by one subprocess with a short limit; empty where there is none)
// and, on Linux, the PID namespace. Two machines can report the same namespace text (the namespace of init is the same everywhere), so the
// machine id tells them apart. The host name is no part of the place: it changes while the machine stays the same (a rename, a name that
// follows the network), and a record of the machine written under its previous name must stay judgeable. Machines that share a machine id
// (clones of one image) and the namespace of init are taken for one. A profile shared over NFS or mounted into a container holds records of owners that this machine cannot probe, so a record that
// names another place is never judged by a local process probe. A record made before the machine id was added has the other format and
// is taken for another place (kept, never judged by a local probe).
// Where no machine id can be read at all, the machine is unknown (empty) and every record is then foreign, never judged by a local probe (see
// isForeignOwner). The hardware addresses of the network interfaces are no stand-in: they change when an adapter comes or goes.
function machineId() {
  let machine = '';
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try { machine = readFileSync(file, 'utf8').trim(); } catch { /* unreadable: try the next file */ }
    if (machine) break;
  }
  return machine || systemMachineId();
}
let systemMachine;
function systemMachineId() {
  if (systemMachine !== undefined) return systemMachine;
  systemMachine = '';
  try {
    const kind = osType();
    const windows = kind === 'Windows_NT';
    if (windows || kind === 'Darwin') {
      // Absolute paths: a bare name would also be searched for in the working directory on Windows.
      const command = windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe') : '/usr/sbin/ioreg';
      const args = windows ? ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'] : ['-rd1', '-c', 'IOPlatformExpertDevice'];
      const result = spawnSync(command, args, { encoding: 'utf8', timeout: 1000, windowsHide: true });
      const found = result.status === 0 && (windows ? /MachineGuid\s+REG_SZ\s+(\S+)/ : /"IOPlatformUUID" = "([^"]+)"/).exec(result.stdout ?? '');
      if (found) systemMachine = `${kind}:${found[1]}`;
    }
  } catch { /* the machine stays unnamed */ }
  return systemMachine;
}
function placeId() {
  const machine = machineId();
  let namespace = '';
  try { namespace = readlinkSync('/proc/self/ns/pid'); } catch { /* no PID namespace link: the place has none */ }
  return `${machine}|${namespace}`;
}
// Only a record that names this very place is local. A record without the field (made by the previous publisher, possibly on another machine
// of a shared profile during a rolling update) has an unknown origin and is foreign: never judged by a local probe, removed only past FOREIGN_RECORD_MAX_AGE_MS.
// When this machine cannot name itself, no record can be compared with it, so every record is foreign.
// A foreign record can never be judged by a local probe, so the reader removes it once its updatedAt is this old. SessionStart publishes
// the record and the session's hooks renew it while the owner runs, so a live session stays inside this bound.
const FOREIGN_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// A hook refreshes its session's record at most once a day: enough to keep a live foreign session well inside the bound without probing the
// machine id (a subprocess on Windows and macOS) on every hook invocation.
const RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Renewal and expiry both change a record path; a short exclusive lock file keeps expiry from unlinking a record renewed after the scan.
const RECORD_LOCK_MAX_AGE_MS = 30_000;
// A lock path that holds no regular file (a FIFO would block the read, a dangling link makes it fail and be retried) is never opened.
function lockSnapshot(path) {
  const stats = lstatSync(path);
  return { stats, content: stats.isFile() ? readFileSync(path, 'utf8') : null };
}
function sameLock(a, b) {
  return a.stats.dev === b.stats.dev && a.stats.ino === b.stats.ino && a.stats.mtimeMs === b.stats.mtimeMs && a.content === b.content;
}
function withRecordLock(path, action) {
  const lock = `${path}.lock`;
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + 250;
  for (;;) {
    let fd;
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST') return undefined;
      let observed = null;
      try { observed = lockSnapshot(lock); } catch (staleError) { if (staleError?.code === 'ENOENT') continue; }
      if (observed && !observed.stats.isFile()) return undefined;
      if (observed && Date.now() - observed.stats.mtimeMs > RECORD_LOCK_MAX_AGE_MS) {
        try {
          if (sameLock(observed, lockSnapshot(lock))) { unlinkSync(lock); continue; }
        } catch (staleError) { if (staleError?.code === 'ENOENT') continue; }
      }
      if (Date.now() >= deadline) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      continue;
    }
    try {
      writeSync(fd, token);
      closeSync(fd);
      break;
    } catch {
      try { closeSync(fd); } catch {}
      try { unlinkSync(lock); } catch {}
      return undefined;
    }
  }
  try { return action(); }
  finally {
    try { if (readFileSync(lock, 'utf8') === token) unlinkSync(lock); } catch {}
  }
}
export function isForeignOwner(record) {
  return typeof record?.host !== 'string' || record.host === '' || machineId() === '' || record.host !== placeId();
}
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function registryDir(configDir) { return join(configDir, '.omc', 'cache-occupancy'); }
// The place of the owner is part of the name: two owners on a shared profile can have the same root, PID and start identity (a PID of each machine's own table).
// A record made without the place has the older name; readers take every name of this form, so it is still read.
function fileName(root, pid, start, place) { return `${createHash('sha256').update(`${root}\0${pid}\0${start}\0${place}`).digest('hex')}.json`; }

// Issue #3995: on win32 every identity probe is a PowerShell host (~1.6-2.0s),
// so SessionStart must not need two. publishCacheOccupancy() accepts an
// explicit precomputed identity for `pid` (resolved by the caller in the ONE
// batched readOccupiedPluginRoots() host) and skips its own probe entirely;
// readOccupiedPluginRoots() accepts a previously returned identities map to
// verify records without spawning a second host (pids absent from the map are
// kept conservatively — the record survives unless proven stale otherwise).
// Renew the record of the session that runs this hook. Only an existing record of this owner (same place, pid and root) is refreshed; a
// session's SessionStart is the sole publisher. Returns true when such a record exists, false when there is none.
export function renewCacheOccupancy(pluginRoot, configDir, pid) {
  const root = pathIdentity(pluginRoot || '');
  const configured = Number(process.env.OMC_SESSION_OWNER_PID);
  const owner = Number.isSafeInteger(pid) && pid > 0
    ? pid
    : (Number.isSafeInteger(configured) && configured > 1 ? configured : process.ppid);
  if (!root || !Number.isSafeInteger(owner) || owner <= 0) return false;
  const dir = registryDir(configDir);
  let names;
  try { names = readdirSync(dir).filter(name => typeof name === 'string' && NAME.test(name)); }
  catch { return false; }
  const now = Date.now();
  const candidates = [];
  for (const name of names) {
    const path = join(dir, name);
    let record;
    try {
      if (!lstatSync(path).isFile()) continue;
      record = JSON.parse(readFileSync(path, 'utf8'));
    } catch { continue; }
    if (record?.version !== 1 || record.pid !== owner || typeof record.processStartIdentity !== 'string' || !record.processStartIdentity || typeof record.pluginRoot !== 'string' || pathIdentity(record.pluginRoot) !== root) continue;
    candidates.push({ path, record });
  }
  if (!candidates.length) return false;
  let host;
  let matched = false;
  for (const { path, record } of candidates) {
    const updated = Date.parse(record.updatedAt);
    const fresh = Number.isFinite(updated) && now - updated >= -300000 && now - updated < RENEW_INTERVAL_MS;
    if (fresh) { matched = true; continue; }
    host ??= placeId();
    if (record.host !== host) continue;
    matched = true;
    withRecordLock(path, () => {
      let current;
      try { current = JSON.parse(readFileSync(path, 'utf8')); } catch { return; }
      if (current?.version !== 1 || current.pid !== owner || typeof current.processStartIdentity !== 'string' || !current.processStartIdentity || typeof current.pluginRoot !== 'string' || pathIdentity(current.pluginRoot) !== root) return;
      const currentUpdated = Date.parse(current.updatedAt);
      const currentFresh = Number.isFinite(currentUpdated) && now - currentUpdated >= -300000 && now - currentUpdated < RENEW_INTERVAL_MS;
      if (currentFresh || current.host !== host) return;
      const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify({ ...current, updatedAt: new Date(now).toISOString() }), { mode: 0o600 });
        renameSync(temp, path);
      } catch { try { unlinkSync(temp); } catch {} }
    });
  }
  return matched;
}

export function publishCacheOccupancy(pluginRoot, configDir, pid = process.ppid, precomputedIdentity, probeTimeoutMs = 3000) {
  const root = pathIdentity(pluginRoot || '');
  const start = typeof precomputedIdentity === 'string' && precomputedIdentity.length > 0
    ? precomputedIdentity
    : precomputedIdentity === null ? null : identity(pid, probeTimeoutMs);
  if (!root || !start) return false;
  const dir = registryDir(configDir);
  const host = placeId();
  const target = join(dir, fileName(root, pid, start, host));
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ version: 1, pid, processStartIdentity: start, pluginRoot: root, host, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    renameSync(temp, target);
    return true;
  } catch { try { unlinkSync(temp); } catch { /* best effort */ } return false; }
}

// readdir reports ENOENT both for a registry that was never created and for a
// path that runs through a symlink whose target is gone (for example a volume
// that is temporarily offline). The first means "no records"; the second hides
// records that may belong to live sessions. Walk the path with lstat, which does
// not follow links, and report whether any component is such a dangling link.
function runsThroughDanglingLink(path) {
  for (let current = path; ; current = dirname(current)) {
    try {
      if (lstatSync(current).isSymbolicLink() && !existsSync(current)) return true;
    } catch (error) {
      // A component that is simply absent is fine; anything else is uncertain.
      if (error?.code !== 'ENOENT') return true;
    }
    if (dirname(current) === current) return false;
  }
}

// The plugin root of a record of another host is spelled as that host sees it, and a profile can be mounted under another path there. One that
// does not lie in the plugin cache of this configuration directory cannot be matched with a version here, so the registry is reported unavailable
// (nothing is cleaned or relinked) while such a record exists, as scripts/omc-doctor.mjs stops the repair commands.
function isUnmappableForeignRoot(record, configDir) {
  if (!isForeignOwner(record)) return false;
  // A root that is no absolute path here (another platform's syntax, such as C:\... on POSIX, or a relative one) would be resolved against the working directory, which can lie in the cache.
  if (typeof record.pluginRoot !== 'string' || !isAbsolute(record.pluginRoot)) return true;
  const cache = pathIdentity(join(configDir, 'plugins', 'cache'));
  const root = pathIdentity(record.pluginRoot);
  return root !== cache && !root.startsWith(cache + sep);
}

export function readOccupiedPluginRoots(configDir, options = {}) {
  const probeBudget = Number.isFinite(options.probeTimeoutMs) ? Math.max(0, options.probeTimeoutMs) : undefined;
  const probeDeadline = probeBudget === undefined ? Infinity : Date.now() + probeBudget;
  const remainingProbeMs = () => probeBudget === undefined ? 3000 : Math.max(0, probeDeadline - Date.now());
  const dir = registryDir(configDir);
  let names = [];
  let unavailable = false;
  try { names = readdirSync(dir).filter(name => typeof name === 'string' && NAME.test(name)); }
  catch (error) { if (error?.code !== 'ENOENT' || runsThroughDanglingLink(dir)) unavailable = true; }
  const roots = new Set();
  const records = [];
  const windows = process.platform === 'win32';
  const stale = record => !isForeignOwner(record) && (Date.now() - Date.parse(record.updatedAt) < -300000 || !alive(record.pid));
  for (const name of names) {
    const path = join(dir, name);
    let regularFile;
    try { regularFile = lstatSync(path).isFile(); }
    catch (error) {
      if (error?.code !== 'ENOENT') unavailable = true;
      continue;
    }
    if (!regularFile) continue;
    let record;
    let content;
    try { content = readFileSync(path, 'utf8'); }
    catch (error) {
      if (error?.code !== 'ENOENT') unavailable = true;
      continue;
    }
    try { record = JSON.parse(content); } catch { try { unlinkSync(path); } catch { /* best effort */ } continue; }
    if (record?.version !== 1 || !Number.isSafeInteger(record?.pid) || !record?.processStartIdentity || !record?.pluginRoot || !Number.isFinite(Date.parse(record?.updatedAt)) || (!windows && stale(record))) {
      try { unlinkSync(path); } catch { /* best effort */ }
      continue;
    }
    records.push({ path, record });
  }
  // A precomputed map (same-process reuse, issue #3995) verifies records
  // without a second PowerShell host; the fresh batched probe runs otherwise.
  // Don't fall back to a second, cold reg.exe on a failed or expired probe.
  if (windows && systemMachine === undefined && !options.identities && (records.length || options.includePids?.length)) systemMachine = '';
  const currentIdentities = Array.isArray(options.identities)
    ? new Map(options.identities)
    : (options.identities instanceof Map
      ? options.identities
      : identities(
        [...(Array.isArray(options.includePids) ? options.includePids : []), ...records.filter(({ record }) => !windows && !isForeignOwner(record)).map(({ record }) => record.pid)],
        remainingProbeMs(),
        records,
      ));
  for (const { path, record } of records) {
    let activeRecord = record;
    // Checked here, after the machine is named: judging a foreign record reads the machine id, which must not spawn the naming program early.
    if (isForeignOwner(activeRecord) && Date.now() - Date.parse(activeRecord.updatedAt) > FOREIGN_RECORD_MAX_AGE_MS) {
      const outcome = withRecordLock(path, () => {
        let current;
        try { current = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
          if (error?.code === 'ENOENT') return { removed: true, record: null };
          unavailable = true;
          return { removed: false, record };
        }
        if (!current || typeof current !== 'object' || current.version !== 1 || !Number.isSafeInteger(current.pid) || typeof current.processStartIdentity !== 'string' || !current.processStartIdentity || typeof current.pluginRoot !== 'string' || !Number.isFinite(Date.parse(current.updatedAt))) {
          unavailable = true;
          return { removed: false, record };
        }
        if (isForeignOwner(current) && Date.now() - Date.parse(current.updatedAt) > FOREIGN_RECORD_MAX_AGE_MS) {
          try { unlinkSync(path); return { removed: true, record: null }; } catch { return { removed: false, record: null }; }
        }
        return { removed: false, record: current };
      });
      if (outcome === undefined) {
        // The lock is held by a writer: keep the record conservatively rather than delete from the stale snapshot.
      } else if (outcome.removed || !outcome.record) {
        continue;
      } else {
        activeRecord = outcome.record;
      }
    }
    const current = currentIdentities.get(activeRecord.pid);
    if ((windows && stale(activeRecord)) || (current && current !== activeRecord.processStartIdentity && !isForeignOwner(activeRecord))) {
      try { unlinkSync(path); } catch { /* best effort */ }
      continue;
    }
    if (isUnmappableForeignRoot(activeRecord, configDir)) unavailable = true;
    roots.add(pathIdentity(activeRecord.pluginRoot));
  }
  return { roots, unavailable, identities: currentIdentities };
}

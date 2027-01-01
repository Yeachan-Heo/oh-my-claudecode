import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, existsSync, lstatSync, symlinkSync, utimesSync } from 'fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { purgeStalePluginCacheVersions } from '../paths.js';
import { copyHookLibDir } from '../../__tests__/helpers/hook-lib.js';
import { pathIdentity, processStartIdentities, publishCacheOccupancy, readOccupiedPluginRoots, renewCacheOccupancy } from '../cache-occupancy.js';

const readFailures = vi.hoisted(() => new Map<string, string>());
const lstatFailures = vi.hoisted(() => new Map<string, string>());
// One-shot hooks run right after a path is read or lstat'ed, to interleave workers.
const readHooks = vi.hoisted(() => new Map<string, () => void>());
const lstatHooks = vi.hoisted(() => new Map<string, () => void>());
// Fault-injected write/rename/unlink prefixes for renewal failure and lock tests; lockWrite and lockClose fail the descriptor calls that initialize a lock file.
const fsFailures = vi.hoisted(() => ({ write: '', rename: '', unlink: '', lockWrite: false, lockClose: false }));
// What the machine id file holds while a test plays another machine; empty reads the real file.
const machineId = vi.hoisted(() => ({ value: '' }));
// The host name a test plays; empty reads the real one.
const hostName = vi.hoisted(() => ({ value: '' }));
// The network interfaces a test plays; undefined reads the real ones.
const interfaces = vi.hoisted(() => ({ value: undefined as Record<string, unknown[]> | undefined }));
// The operating system a test plays, and what the one program that names the machine answers; an empty kind is the real system.
const system = vi.hoisted(() => ({ kind: '', stdout: '', status: 0, runs: 0 }));
// How many times the place of this machine was probed (the machine-id files and, on Linux, the PID namespace).
const placeProbes = vi.hoisted(() => ({ machineId: 0, namespace: 0 }));
const batch = vi.hoisted(() => vi.fn());
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return { ...actual, type: () => system.kind || actual.type(), hostname: () => hostName.value || actual.hostname(), networkInterfaces: () => (interfaces.value ?? actual.networkInterfaces()) as ReturnType<typeof actual.networkInterfaces> };
});
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    spawnSync: ((command: string, ...rest: unknown[]) => {
      if (system.kind && /powershell(?:\.exe)?$/i.test(command)) return batch(...rest);
      if (system.kind && /reg\.exe$|ioreg$/i.test(String(command).replace(/\\/g, '/'))) { system.runs++; return { status: system.status, stdout: system.stdout }; }
      return (actual.spawnSync as (...args: unknown[]) => unknown)(command, ...rest);
    }) as typeof actual.spawnSync,
  };
});
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    readlinkSync: ((...args: Parameters<typeof actual.readlinkSync>) => {
      if (String(args[0]) === '/proc/self/ns/pid') placeProbes.namespace++;
      if (system.kind === 'Windows_NT' && args[0] === '/proc/self/ns/pid') throw new Error('no namespace');
      return actual.readlinkSync(...args);
    }) as typeof actual.readlinkSync,
    lstatSync: vi.fn((...args: Parameters<typeof actual.lstatSync>) => {
      const file = String(args[0]);
      const code = lstatFailures.get(file);
      if (code) throw Object.assign(new Error(code), { code });
      const value = actual.lstatSync(...args);
      const hook = lstatHooks.get(file);
      if (hook) { lstatHooks.delete(file); hook(); }
      return value;
    }),
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      const file = String(args[0]);
      if (file === '/etc/machine-id' || file === '/var/lib/dbus/machine-id') placeProbes.machineId++;
      const code = readFailures.get(file);
      if (code) throw Object.assign(new Error(code), { code });
      const value = machineId.value && file === '/etc/machine-id' ? `${machineId.value}\n` : actual.readFileSync(...args);
      const hook = readHooks.get(file);
      if (hook) { readHooks.delete(file); hook(); }
      return value;
    }),
    writeFileSync: vi.fn((...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsFailures.write && String(args[0]).startsWith(fsFailures.write)) throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
      return actual.writeFileSync(...args);
    }),
    renameSync: vi.fn((...args: Parameters<typeof actual.renameSync>) => {
      if (fsFailures.rename && (String(args[0]).startsWith(fsFailures.rename) || String(args[1]).startsWith(fsFailures.rename))) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
      return actual.renameSync(...args);
    }),
    writeSync: vi.fn((...args: Parameters<typeof actual.writeSync>) => {
      if (fsFailures.lockWrite) throw Object.assign(new Error('injected lock write failure'), { code: 'EIO' });
      return actual.writeSync(...args);
    }),
    closeSync: vi.fn((...args: Parameters<typeof actual.closeSync>) => {
      actual.closeSync(...args);
      if (fsFailures.lockClose) throw Object.assign(new Error('injected lock close failure'), { code: 'EIO' });
    }),
    unlinkSync: vi.fn((...args: Parameters<typeof actual.unlinkSync>) => {
      if (fsFailures.unlink && String(args[0]).startsWith(fsFailures.unlink)) throw Object.assign(new Error('injected unlink failure'), { code: 'EIO' });
      return actual.unlinkSync(...args);
    }),
  };
});

describe('cache occupancy registry', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'omc-occupancy-')); });
  afterEach(() => { vi.unstubAllEnvs(); readFailures.clear(); lstatFailures.clear(); readHooks.clear(); lstatHooks.clear(); fsFailures.write = ''; fsFailures.rename = ''; fsFailures.unlink = ''; fsFailures.lockWrite = false; fsFailures.lockClose = false; placeProbes.machineId = 0; placeProbes.namespace = 0; rmSync(dir, { recursive: true, force: true }); });

  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ].flatMap(([name, path]) => ['EACCES', 'EIO'].map(code => [name, path, code]))) (
    'retains unreadable live records in %s for %s (%s)', async (_name, path, code) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    expect(await publishCacheOccupancy(root, dir)).toBe(true);
    const registry = join(dir, '.omc', 'cache-occupancy');
    const recordPath = join(registry, readdirSync(registry)[0]);
    readFailures.set(recordPath, code!);

    expect.soft(read(dir).unavailable).toBe(true);
    expect.soft(existsSync(recordPath)).toBe(true);
    readFailures.clear();
    expect(read(dir).roots).toEqual(new Set([root]));
  });

  // The place of this machine as the publisher writes it; a record without it has an unknown origin and counts as foreign.
  const localHost = async (publish: (root: string, configDir: string) => unknown) => {
    const root = join(dir, 'host-probe');
    mkdirSync(root, { recursive: true });
    expect(await publish(root, dir)).toBe(true);
    const registry = join(dir, '.omc', 'cache-occupancy');
    const file = join(registry, readdirSync(registry)[0]);
    const { host } = JSON.parse(readFileSync(file, 'utf8')) as { host: string };
    rmSync(file);
    return host;
  };

  // A record carries where its owner runs (host name and, on Linux, PID namespace). A profile shared over NFS or mounted into a container
  // holds records of owners this machine cannot probe: a local "no such process" or another start time proves nothing about them.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('keeps the record of an owner that runs elsewhere or at an unknown place (no field), and judges only the record of this place locally, for %s', async (_name, path) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const host = await localHost(path ? (await import(path)).publishCacheOccupancy : publishCacheOccupancy);
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    const exited = spawnSync(process.execPath, ['-e', '']).pid;
    const write = (letter: string, fields: Record<string, unknown>) => {
      const file = join(registry, `${letter.repeat(64)}.json`);
      writeFileSync(file, JSON.stringify({ version: 1, pid: exited, processStartIdentity: 'start', pluginRoot: join(dir, `root-${letter}`), updatedAt: new Date().toISOString(), ...fields }));
      return file;
    };
    const foreign = write('a', { host: 'another-machine|pid:[4026539999]' });
    const foreignOtherStart = write('b', { host: 'another-machine|pid:[4026539999]', pid: process.pid });
    // The previous publisher wrote no field: it may be a record of another machine of a shared profile, so it is never probed here.
    const noField = write('c', {});
    const local = write('d', { host });

    const roots = read(dir).roots;

    expect([...roots].sort()).toEqual([join(dir, 'root-a'), join(dir, 'root-b'), join(dir, 'root-c')]);
    expect({ foreign: existsSync(foreign), foreignOtherStart: existsSync(foreignOtherStart), noField: existsSync(noField), local: existsSync(local) }).toEqual({ foreign: true, foreignOtherStart: true, noField: true, local: false });
  });

  // A record of another host names its plugin root as that host sees it (a profile can be mounted under another path there). One that lies in no
  // plugin cache of this configuration directory cannot be matched with a version here: the registry is unavailable, so no cleanup runs on it.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('reports the registry unavailable for a record of another host whose root lies in no cache here, for %s', async (_name, path) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    const answers: Record<string, boolean> = {};
    for (const [label, fields, root] of [
      ['another host, root spelled as that host sees it', { host: 'another-machine|id|pid:[4026539999]' }, '/Users/b/.claude/plugins/cache/omc/oh-my-claudecode/4.4.1'],
      ['another host, root in the cache here', { host: 'another-machine|id|pid:[4026539999]' }, join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.4.1')],
      ['no host field, root outside the cache', {}, join(dir, 'checkout')],
    ] as [string, Record<string, unknown>, string][]) {
      for (const name of readdirSync(registry)) rmSync(join(registry, name));
      writeFileSync(join(registry, `${'a'.repeat(64)}.json`), JSON.stringify({ version: 1, pid: process.pid, processStartIdentity: 'start', pluginRoot: root, updatedAt: new Date().toISOString(), ...fields }));
      answers[label] = read(dir).unavailable;
    }
    expect(answers).toEqual({
      'another host, root spelled as that host sees it': true,
      'another host, root in the cache here': false,
      'no host field, root outside the cache': true,
    });
  });

  // The syntax of a root is read before it is resolved: a Windows path is relative to a POSIX reader, and a reader whose working directory lies in the
  // cache would map it underneath the cache and take it for a root of this system.
  it.skipIf(process.platform === 'win32').each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('reports the registry unavailable for a record of another host with a root in another path syntax, whatever the working directory, for %s', async (_name, path) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    const cache = join(dir, 'plugins', 'cache');
    mkdirSync(join(cache, 'omc', 'oh-my-claudecode'), { recursive: true });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(cache);
    try {
      const answers: Record<string, boolean> = {};
      for (const root of ['C:\\Users\\b\\.claude\\plugins\\cache\\omc\\oh-my-claudecode\\4.4.1', '\\\\server\\share\\4.4.1', 'omc/oh-my-claudecode/4.4.1']) {
        for (const name of readdirSync(registry)) rmSync(join(registry, name));
        writeFileSync(join(registry, `${'a'.repeat(64)}.json`), JSON.stringify({ version: 1, pid: process.pid, processStartIdentity: 'start', pluginRoot: root, host: 'another-machine|id|pid:[4026539999]', updatedAt: new Date().toISOString() }));
        answers[root] = read(dir).unavailable;
      }
      expect(Object.values(answers)).toEqual([true, true, true]);
    } finally {
      cwd.mockRestore();
    }
  });

  // The clock of another host is not judged: a record of another place or of none dated more than 5 minutes ahead is kept, one of this place is not.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('keeps a record of another host dated ten minutes ahead, and drops the same record of this host, for %s', async (_name, path) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    const root = join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.4.1');
    const ahead = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const host = await localHost(path ? (await import(path)).publishCacheOccupancy : publishCacheOccupancy);
    const answers: Record<string, boolean> = {};
    for (const [label, fields] of [['another host', { host: 'another-machine|id|pid:[4026539999]' }], ['no host field', {}], ['this host', { host }]] as [string, Record<string, unknown>][]) {
      const file = join(registry, `${'b'.repeat(64)}.json`);
      writeFileSync(file, JSON.stringify({ version: 1, pid: process.pid, processStartIdentity: 'start', pluginRoot: root, updatedAt: ahead, ...fields }));
      read(dir);
      answers[label] = existsSync(file);
      rmSync(file, { force: true });
    }
    expect(answers).toEqual({ 'another host': true, 'no host field': true, 'this host': false });
  });

  // Two machines can report the same PID namespace text (the namespace of init is the same everywhere on Linux); the machine id tells them apart.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('keeps the record of an owner whose namespace matches but whose machine id differs, for %s', async (_name, path) => {
    const publish = path ? (await import(path)).publishCacheOccupancy : publishCacheOccupancy;
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    expect(await publish(root, dir)).toBe(true);
    const file = join(dir, '.omc', 'cache-occupancy', readdirSync(join(dir, '.omc', 'cache-occupancy'))[0]);
    const record = JSON.parse(readFileSync(file, 'utf8')) as { host: string; pid: number };
    const [, namespace] = record.host.split('|');
    writeFileSync(file, JSON.stringify({ ...record, pid: spawnSync(process.execPath, ['-e', '']).pid, host: `another-machine-id|${namespace ?? ''}` }));

    expect(read(dir).roots).toEqual(new Set([root]));
    expect(existsSync(file)).toBe(true);
  });

  // A host can be renamed (a workstation, a container, a laptop whose name follows the network) without a change of its machine id or PID
  // namespace. The place is the same machine, so a record written under the previous name is still judged by a local probe and goes when its owner has exited.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('keeps the place of a machine when its host name changes: the record of an owner that has exited goes, for %s', async (_name, path) => {
    const publish = path ? (await import(path)).publishCacheOccupancy : publishCacheOccupancy;
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    const firstRecord = (configDir: string) => {
      const registry = join(configDir, '.omc', 'cache-occupancy');
      const file = join(registry, readdirSync(registry)[0]);
      return { file, record: JSON.parse(readFileSync(file, 'utf8')) as { host: string } };
    };
    try {
      machineId.value = 'id-of-this-machine';
      hostName.value = 'before-the-rename';
      expect(await (path ? publish(root, dir, process.pid, 'same-start') : publish(root, dir, 'same-start'))).toBe(true);
      const before = firstRecord(dir);
      // The owner exits, then the machine is renamed.
      writeFileSync(before.file, JSON.stringify({ ...before.record, pid: spawnSync(process.execPath, ['-e', '']).pid }));
      hostName.value = 'after-the-rename';
      const otherConfig = join(dir, 'other-config');
      expect(await (path ? publish(root, otherConfig, process.pid, 'same-start') : publish(root, otherConfig, 'same-start'))).toBe(true);
      expect(firstRecord(otherConfig).record.host).toBe(before.record.host);
      expect(read(dir).roots).toEqual(new Set());
      expect(existsSync(before.file)).toBe(false);
    } finally {
      machineId.value = '';
      hostName.value = '';
    }
  });

  it.each(['../../../scripts/lib/cache-occupancy.mjs'])(
    'shares the Windows SessionStart probe with MachineGuid even with existing records in %s', async path => {
      const platform = process.platform;
      const registry = join(dir, '.omc', 'cache-occupancy');
      mkdirSync(registry, { recursive: true });
      const stale = join(registry, `${'a'.repeat(64)}.json`);
      const guid = '01234567-1234-1234-1234-123456789abc';
      const root = join(dir, 'plugins', 'cache', 'omc');
      readFailures.set('/etc/machine-id', 'ENOENT');
      readFailures.set('/var/lib/dbus/machine-id', 'ENOENT');
      Object.assign(system, { kind: 'Windows_NT', status: 1, stdout: '', runs: 0 });
      try {
        vi.resetModules();
        const mod = await import(path);
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        const host = `Windows_NT:${guid}|`;
        writeFileSync(stale, JSON.stringify({ version: 1, host, pluginRoot: root, pid: process.pid, processStartIdentity: 'ticks:1', updatedAt: new Date().toISOString() }));
        batch.mockReset().mockReturnValue({ status: 0, stdout: JSON.stringify({ MachineGuid: guid, Items: [{ Id: process.pid, StartTicks: '2' }] }) });
        const { identities } = mod.readOccupiedPluginRoots(dir, { includePids: [process.pid], probeTimeoutMs: 2000 });
        expect(system.runs).toBe(0);
        expect(batch).toHaveBeenCalledOnce();
        expect(batch.mock.calls[0][0].at(-1)).toContain('MachineGuid');
        expect(JSON.parse(batch.mock.calls[0][1].input)).toEqual([{ host, id: process.pid }]);
        expect(existsSync(stale)).toBe(false);
        expect(mod.publishCacheOccupancy(root, dir, process.pid, identities.get(process.pid))).toBe(true);
        expect(JSON.parse(readFileSync(join(registry, readdirSync(registry)[0]), 'utf8')).host).toBe(host);
        expect(system.runs).toBe(0);
        expect(batch).toHaveBeenCalledOnce();
        vi.resetModules();
        const cold = await import(path);
        batch.mockReset().mockReturnValue({ status: null, error: { code: 'ETIMEDOUT' } });
        const unknown = cold.readOccupiedPluginRoots(dir, { includePids: [process.pid], probeTimeoutMs: 2000 });
        expect(unknown.roots.has(cold.pathIdentity(root))).toBe(true);
        expect(unknown.identities.size).toBe(0);
        expect(batch).toHaveBeenCalledOnce();
        expect(system.runs).toBe(0);
      } finally {
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        system.kind = '';
        vi.resetModules();
      }
    });

  // A foreign record (another place, no place, or a machine whose id nothing names) is never judged by a probe. It is removed 30 days past its
  // updatedAt, so a record that nothing can judge does not keep its plugin root, or the registry as unavailable, for ever. A record this process
  // publishes names its place as the publisher wrote it: on a machine that names nothing that place is foreign too, and on a named machine it is local.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('removes a foreign record 30 days past its updatedAt and keeps a younger one, for %s', async (_name, path) => {
    let mod = path ? await import(path) : await import('../cache-occupancy.js');
    const registry = join(dir, '.omc', 'cache-occupancy');
    const checkout = join(dir, 'checkout');
    mkdirSync(registry, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    const exited = spawnSync(process.execPath, ['-e', '']).pid;
    const day = 24 * 60 * 60 * 1000;
    const clearRegistry = () => { for (const name of readdirSync(registry)) rmSync(join(registry, name)); };
    // The root lies outside the cache, so a record that is kept also makes the registry unavailable.
    const outcome = (ageDays: number, fields: Record<string, unknown>) => {
      clearRegistry();
      const file = join(registry, `${'a'.repeat(64)}.json`);
      writeFileSync(file, JSON.stringify({ version: 1, pid: exited, processStartIdentity: 'start', pluginRoot: checkout, updatedAt: new Date(Date.now() - ageDays * day).toISOString(), ...fields }));
      const { unavailable } = mod.readOccupiedPluginRoots(dir);
      return { kept: existsSync(file), unavailable };
    };
    // A record this process publishes, aged. Unnamed: no machine id file is readable, so the record is foreign to this machine. Named: the record is local.
    const own = async (ageDays: number, unnamed: boolean, pid?: number) => {
      clearRegistry();
      machineId.value = unnamed ? '' : 'id-of-this-machine';
      if (unnamed) {
        readFailures.set('/etc/machine-id', 'ENOENT');
        readFailures.set('/var/lib/dbus/machine-id', 'ENOENT');
        // No naming program answers either, so no platform can name this machine; reset the module so no cached id survives.
        Object.assign(system, { kind: 'Windows_NT', status: 1, stdout: '', runs: 0 });
        vi.resetModules();
        mod = path ? await import(path) : await import('../cache-occupancy.js');
      }
      try {
        // Unnamed records are foreign, so no local process-start identity is compared; precompute it so the Windows_NT naming mock cannot intercept the PowerShell probe.
        const published = unnamed
          ? (path ? mod.publishCacheOccupancy(checkout, dir, process.pid, 'owner-start') : await mod.publishCacheOccupancy(checkout, dir, 'owner-start'))
          : (path ? mod.publishCacheOccupancy(checkout, dir) : await mod.publishCacheOccupancy(checkout, dir));
        expect(published).toBe(true);
        const file = join(registry, readdirSync(registry)[0]);
        const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        writeFileSync(file, JSON.stringify({ ...record, pid: pid ?? record.pid, updatedAt: new Date(Date.now() - ageDays * day).toISOString() }));
        const { unavailable } = mod.readOccupiedPluginRoots(dir);
        return { kept: existsSync(file), unavailable };
      } finally {
        readFailures.clear();
        machineId.value = '';
        if (unnamed) {
          Object.assign(system, { kind: '', stdout: '', status: 0, runs: 0 });
          vi.resetModules();
        }
      }
    };
    expect({
      anotherHost40Days: outcome(40, { host: 'another-machine|pid:[4026539999]' }),
      noHost40Days: outcome(40, {}),
      ownUnnamed40Days: await own(40, true),
      ownUnnamed29Days: await own(29, true),
      anotherHost29Days: outcome(29, { host: 'another-machine|pid:[4026539999]' }),
      noHost1Day: outcome(1, {}),
      ownNamed40Days: await own(40, false),
      ownNamedDead40Days: await own(40, false, exited),
    }).toEqual({
      anotherHost40Days: { kept: false, unavailable: false },
      noHost40Days: { kept: false, unavailable: false },
      ownUnnamed40Days: { kept: false, unavailable: false },
      ownUnnamed29Days: { kept: true, unavailable: true },
      anotherHost29Days: { kept: true, unavailable: true },
      noHost1Day: { kept: true, unavailable: true },
      ownNamed40Days: { kept: true, unavailable: false },
      ownNamedDead40Days: { kept: false, unavailable: false },
    });
  });

  // A session that stays open keeps its record fresh: its hooks renew updatedAt on the owner's machine, so a reader on another machine
  // does not expire the occupied root 30 days after SessionStart.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('renews a live session record before a foreign reader expires it, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, readOccupiedPluginRoots, renewCacheOccupancy, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    machineId.value = 'id-of-owner-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string };
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));

      // The owner's hook renews the record while the owner lives, on its own machine.
      expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(true);
      const renewed = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string; processStartIdentity: string };
      expect(renewed.processStartIdentity).toBe('owner-start');
      expect(Date.now() - Date.parse(renewed.updatedAt)).toBeLessThan(60_000);

      // The same record read from another machine stays, instead of being expired by its old date.
      machineId.value = 'id-of-reader-machine';
      const result = mod.readOccupiedPluginRoots(dir);
      expect({ kept: existsSync(file), roots: [...result.roots], unavailable: result.unavailable }).toEqual({
        kept: true,
        roots: [mod.pathIdentity(root)],
        unavailable: true,
      });
    } finally {
      machineId.value = '';
    }
  });

  // A hook runs on every prompt: a record already renewed today is left alone without even naming the machine (a subprocess on Windows and macOS),
  // and a record of another host that has the same root and PID (one per machine) is never refreshed by this machine.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('leaves fresh records unwritten and foreign records unrefreshed during renewal, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, renewCacheOccupancy, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const name = `${'b'.repeat(64)}.json`;
    const file = join(registry, name);
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const publishedName = readdirSync(registry)[0];
      const localHost = (JSON.parse(readFileSync(join(registry, publishedName), 'utf8')) as { host: string }).host;
      rmSync(join(registry, publishedName));

      const record = (ageMs: number, host: string) => ({
        version: 1,
        pid: process.pid,
        processStartIdentity: 'owner-start',
        pluginRoot: mod.pathIdentity(root),
        host,
        updatedAt: new Date(Date.now() - ageMs).toISOString(),
      });

      const fresh = record(hour, localHost);
      writeFileSync(file, JSON.stringify(fresh));
      placeProbes.machineId = 0;
      placeProbes.namespace = 0;
      const runsBefore = system.runs;
      expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(true);
      expect({ machineId: placeProbes.machineId, namespace: placeProbes.namespace, namingProgram: system.runs - runsBefore }).toEqual({
        machineId: 0,
        namespace: 0,
        namingProgram: 0,
      });
      expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(fresh));
      expect(readdirSync(registry)).toEqual([name]);

      const foreign = record(40 * day, 'another-machine|pid:[4026539999]');
      writeFileSync(file, JSON.stringify(foreign));
      expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(foreign));
      expect(readdirSync(registry)).toEqual([name]);
    } finally {
      machineId.value = '';
    }
  });

  // Renewal scans every record: other sessions, malformed entries and entries that cannot be stat'ed or read are skipped unchanged,
  // and a registry with no matching owner returns false without writing or probing this machine.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('skips unrelated, malformed and unreadable records during renewal, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, renewCacheOccupancy, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    const otherRoot = join(dir, 'other-checkout');
    mkdirSync(registry, { recursive: true });
    mkdirSync(root, { recursive: true });
    mkdirSync(otherRoot, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const ownerName = readdirSync(registry)[0];
      const ownerFile = join(registry, ownerName);
      const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as Record<string, unknown>;
      const stale = (overrides: Record<string, unknown>) => JSON.stringify({
        ...owner,
        updatedAt: new Date(Date.now() - 40 * day).toISOString(),
        ...overrides,
      });
      writeFileSync(ownerFile, stale({}));
      const unrelated = new Map<string, string>([
        [`${'c'.repeat(64)}.json`, stale({ pid: process.pid + 1 })],
        [`${'d'.repeat(64)}.json`, stale({ pluginRoot: mod.pathIdentity(otherRoot) })],
        [`${'e'.repeat(64)}.json`, '{not json'],
        [`${'f'.repeat(64)}.json`, stale({})],
        [`${'1'.repeat(64)}.json`, stale({})],
      ]);
      for (const [name, content] of unrelated) writeFileSync(join(registry, name), content);
      const lstatFailure = join(registry, `${'f'.repeat(64)}.json`);
      const readFailure = join(registry, `${'1'.repeat(64)}.json`);
      lstatFailures.set(lstatFailure, 'EIO');
      readFailures.set(readFailure, 'EIO');

      expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(true);
      lstatFailures.clear();
      readFailures.clear();
      expect(Date.now() - Date.parse((JSON.parse(readFileSync(ownerFile, 'utf8')) as { updatedAt: string }).updatedAt)).toBeLessThan(60_000);
      for (const [name, content] of unrelated) expect(readFileSync(join(registry, name), 'utf8')).toBe(content);
      expect(readdirSync(registry).sort()).toEqual([ownerName, ...unrelated.keys()].sort());

      // With the owner's record gone, none of the remaining entries match: no write, no machine-identity probe.
      rmSync(ownerFile);
      lstatFailures.set(lstatFailure, 'EIO');
      readFailures.set(readFailure, 'EIO');
      placeProbes.machineId = 0;
      placeProbes.namespace = 0;
      const runsBefore = system.runs;
      expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(false);
      expect({ machineId: placeProbes.machineId, namespace: placeProbes.namespace, namingProgram: system.runs - runsBefore }).toEqual({
        machineId: 0,
        namespace: 0,
        namingProgram: 0,
      });
      lstatFailures.clear();
      readFailures.clear();
      for (const [name, content] of unrelated) expect(readFileSync(join(registry, name), 'utf8')).toBe(content);
      expect(readdirSync(registry).sort()).toEqual([...unrelated.keys()].sort());
    } finally {
      lstatFailures.clear();
      readFailures.clear();
      machineId.value = '';
    }
  });

  // Renewal runs on every tool call and must stay best-effort: a failing write or rename preserves the existing record and leaves no temp file.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ].flatMap(([name, path]) => ['write', 'rename'].map(stage => [name, path, stage]))) (
    'keeps the original record when renewal %s fails without throwing, for %s', async (_name, path, stage) => {
      const mod = path
        ? await import(path)
        : { publishCacheOccupancy, renewCacheOccupancy, pathIdentity };
      const registry = join(dir, '.omc', 'cache-occupancy');
      const root = join(dir, 'checkout');
      mkdirSync(root, { recursive: true });
      const day = 24 * 60 * 60 * 1000;
      machineId.value = 'id-of-this-machine';
      try {
        const published = path
          ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
          : await mod.publishCacheOccupancy(root, dir, 'owner-start');
        expect(published).toBe(true);
        const name = readdirSync(registry)[0];
        const file = join(registry, name);
        const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        const stale = JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() });
        writeFileSync(file, stale);
        if (stage === 'write') fsFailures.write = `${file}.`;
        else fsFailures.rename = file;

        let result: boolean | undefined;
        expect(() => { result = mod.renewCacheOccupancy(root, dir, process.pid); }).not.toThrow();
        expect(result).toBe(true);
        expect(readFileSync(file, 'utf8')).toBe(stale);
        expect(readdirSync(registry)).toEqual([name]);
      } finally {
        fsFailures.write = '';
        fsFailures.rename = '';
        machineId.value = '';
      }
    });

  // A fresh lock held by another writer bounds renewal and foreign expiry; the record stays conservatively intact and the holder's lock is untouched.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('bounds renewal and expiry when a fresh record lock is held, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, renewCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const stale = JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() });
      writeFileSync(file, stale);
      const lock = `${file}.lock`;
      writeFileSync(lock, 'held');

      const renewStart = Date.now();
      expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(true);
      const renewMs = Date.now() - renewStart;
      expect(renewMs).toBeGreaterThanOrEqual(200);
      expect(renewMs).toBeLessThan(3000);
      expect(readFileSync(file, 'utf8')).toBe(stale);
      expect(existsSync(lock)).toBe(true);

      machineId.value = 'id-of-reader-machine';
      const readStart = Date.now();
      const result = mod.readOccupiedPluginRoots(dir);
      const readMs = Date.now() - readStart;
      expect(readMs).toBeGreaterThanOrEqual(200);
      expect(readMs).toBeLessThan(3000);
      expect(existsSync(file)).toBe(true);
      expect([...result.roots]).toEqual([mod.pathIdentity(root)]);
      expect(result.unavailable).toBe(true);
      expect(existsSync(lock)).toBe(true);
      rmSync(lock);
    } finally {
      machineId.value = '';
    }
  });

  // A stale lock left by a crashed writer is recovered and cleaned up by renewal and expiry.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('recovers a stale record lock and cleans it up, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, renewCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    const old = new Date(Date.now() - 60_000);
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const lock = `${file}.lock`;
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));
      writeFileSync(lock, 'stale');
      utimesSync(lock, old, old);

      expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(true);
      const renewed = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string };
      expect(Date.now() - Date.parse(renewed.updatedAt)).toBeLessThan(60_000);
      expect(existsSync(lock)).toBe(false);

      writeFileSync(file, JSON.stringify({ ...renewed, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));
      writeFileSync(lock, 'stale');
      utimesSync(lock, old, old);
      machineId.value = 'id-of-reader-machine';
      const result = mod.readOccupiedPluginRoots(dir);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(lock)).toBe(false);
      expect([...result.roots]).toEqual([]);
      expect(result.unavailable).toBe(false);
    } finally {
      machineId.value = '';
    }
  });

  // A stale lock that cannot be removed (read-only directory) still returns at the lock deadline and keeps occupancy conservative.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('returns at the lock deadline when a stale lock cannot be removed, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    const old = new Date(Date.now() - 60_000);
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const lock = `${file}.lock`;
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));
      writeFileSync(lock, 'stale');
      utimesSync(lock, old, old);
      fsFailures.unlink = lock;
      machineId.value = 'id-of-reader-machine';
      const start = Date.now();
      const result = mod.readOccupiedPluginRoots(dir);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(3000);
      expect(existsSync(file)).toBe(true);
      expect([...result.roots]).toEqual([mod.pathIdentity(root)]);
      expect(result.unavailable).toBe(true);
      expect(existsSync(lock)).toBe(true);
    } finally {
      fsFailures.unlink = '';
      machineId.value = '';
    }
  });

  // Valid JSON with an invalid schema found by the locked expiry reread also keeps the original occupied root and marks the registry unavailable.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ].flatMap(([name, path]) => [
    [name, path, 'null'],
    [name, path, 'invalid-schema'],
  ]))('preserves occupancy when the locked expiry reread finds %s JSON, for %s', async (_name, path, kind) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));
      const replacement = kind === 'null' ? 'null' : JSON.stringify({ version: 1, pid: process.pid });
      machineId.value = 'id-of-reader-machine';
      readHooks.set(file, () => { writeFileSync(file, replacement); });
      const result = mod.readOccupiedPluginRoots(dir);
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(replacement);
      expect([...result.roots]).toEqual([mod.pathIdentity(root)]);
      expect(result.unavailable).toBe(true);
      expect(existsSync(`${file}.lock`)).toBe(false);
    } finally {
      readHooks.clear();
      machineId.value = '';
    }
  });

  // A failure while the lock file is initialized (the token write or the close) must not throw, change the record, or leave the partial lock behind;
  // an expiring reader keeps the record occupied.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ].flatMap(([name, path]) => ['lockWrite', 'lockClose'].flatMap(stage => ['renewal', 'expiry'].map(operation => [name, stage, operation, path])))) (
    '%s: keeps the record and removes the partial lock when %s fails during %s lock initialization', async (_name, stage, operation, path) => {
      const mod = path
        ? await import(path)
        : { publishCacheOccupancy, renewCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
      const registry = join(dir, '.omc', 'cache-occupancy');
      const root = join(dir, 'checkout');
      mkdirSync(root, { recursive: true });
      const day = 24 * 60 * 60 * 1000;
      machineId.value = 'id-of-this-machine';
      try {
        const published = path
          ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
          : await mod.publishCacheOccupancy(root, dir, 'owner-start');
        expect(published).toBe(true);
        const name = readdirSync(registry)[0];
        const file = join(registry, name);
        const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        const stale = JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() });
        writeFileSync(file, stale);
        if (operation === 'expiry') machineId.value = 'id-of-reader-machine';
        if (stage === 'lockWrite') fsFailures.lockWrite = true;
        else fsFailures.lockClose = true;

        if (operation === 'renewal') {
          let result: boolean | undefined;
          expect(() => { result = mod.renewCacheOccupancy(root, dir, process.pid); }).not.toThrow();
          expect(result).toBe(true);
        } else {
          let result: { roots: Set<string> } | undefined;
          expect(() => { result = mod.readOccupiedPluginRoots(dir); }).not.toThrow();
          expect([...(result?.roots ?? [])]).toEqual([mod.pathIdentity(root)]);
        }
        expect(readFileSync(file, 'utf8')).toBe(stale);
        expect(existsSync(`${file}.lock`)).toBe(false);
        expect(readdirSync(registry)).toEqual([name]);
      } finally {
        fsFailures.lockWrite = false;
        fsFailures.lockClose = false;
        machineId.value = '';
      }
    });

  // A FIFO or a dangling link at the lock path must not be opened or retried without a deadline: the run is bounded, the record stays, and the entry is left alone.
  // The scenario runs in a child process with a timeout, because a blocked read cannot be interrupted from inside the test process.
  describe.skipIf(process.platform === 'win32')('a non-regular entry at the record lock path', () => {
    const cases = [
      ['typescript', fileURLToPath(new URL('../cache-occupancy.ts', import.meta.url))],
      ['script', fileURLToPath(new URL('../../../scripts/lib/cache-occupancy.mjs', import.meta.url))],
    ].flatMap(([name, modulePath]) => ['fifo', 'dangling link'].flatMap(kind => ['renewal', 'expiry'].map(operation => [name, kind, operation, modulePath])));
    it.each(cases)('%s: rejects a %s at the lock path within a bound during %s', async (_name, kind, operation, modulePath) => {
      const registry = join(dir, '.omc', 'cache-occupancy');
      const root = join(dir, 'checkout');
      mkdirSync(root, { recursive: true });
      const day = 24 * 60 * 60 * 1000;
      expect(await publishCacheOccupancy(root, dir, 'owner-start')).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const stale = JSON.stringify({
        ...record,
        ...(operation === 'expiry' ? { host: 'another-machine-id|' } : {}),
        updatedAt: new Date(Date.now() - 40 * day).toISOString(),
      });
      writeFileSync(file, stale);
      const lock = `${file}.lock`;
      if (kind === 'fifo') expect(spawnSync('mkfifo', [lock]).status).toBe(0);
      else symlinkSync(join(dir, 'nowhere'), lock);

      const script = `
        const [modulePath, root, dir, pid] = process.argv.slice(1);
        const mod = await import(modulePath);
        const out = ${operation === 'renewal'
          ? 'mod.renewCacheOccupancy(root, dir, Number(pid))'
          : '[...mod.readOccupiedPluginRoots(dir).roots]'};
        process.stdout.write(JSON.stringify(out));
      `;
      const args = modulePath.endsWith('.ts') ? ['--import', 'tsx'] : [];
      const started = Date.now();
      const child = spawnSync(process.execPath, [...args, '--input-type=module', '-e', script, pathToFileURL(modulePath).href, root, dir, String(process.pid)], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL',
      });
      expect({ signal: child.signal, status: child.status }).toEqual({ signal: null, status: 0 });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(JSON.parse(child.stdout)).toEqual(operation === 'renewal' ? true : [pathIdentity(root)]);
      expect(readFileSync(file, 'utf8')).toBe(stale);
      expect(lstatSync(lock).isFile()).toBe(false);
    }, 30_000);
  });

  // Reclaiming a stale lock must not unlink a fresh lock installed by another worker after the stale snapshot was observed.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('keeps a fresh lock installed by another worker while reclaiming a stale lock, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    const old = new Date(Date.now() - 60_000);
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));
      const lock = `${file}.lock`;
      writeFileSync(lock, 'stale');
      utimesSync(lock, old, old);
      let replaced = false;
      lstatHooks.set(lock, () => {
        rmSync(lock);
        writeFileSync(lock, 'new-holder');
        replaced = true;
      });
      machineId.value = 'id-of-reader-machine';
      const start = Date.now();
      const result = mod.readOccupiedPluginRoots(dir);
      const elapsed = Date.now() - start;
      expect(replaced).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(3000);
      expect(existsSync(lock)).toBe(true);
      expect(readFileSync(lock, 'utf8')).toBe('new-holder');
      expect(existsSync(file)).toBe(true);
      expect([...result.roots]).toEqual([mod.pathIdentity(root)]);
      expect(result.unavailable).toBe(true);
    } finally {
      lstatHooks.clear();
      machineId.value = '';
    }
  });

  // A non-ENOENT failure while re-reading under the expiry lock still reports the occupied root and marks the registry unavailable.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('preserves occupancy when the locked expiry reread fails, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    machineId.value = 'id-of-this-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));
      machineId.value = 'id-of-reader-machine';
      readHooks.set(file, () => { readFailures.set(file, 'EIO'); });
      const result = mod.readOccupiedPluginRoots(dir);
      readFailures.clear();
      expect(existsSync(file)).toBe(true);
      expect([...result.roots]).toEqual([mod.pathIdentity(root)]);
      expect(result.unavailable).toBe(true);
    } finally {
      readHooks.clear();
      readFailures.clear();
      machineId.value = '';
    }
  });

  // Hooks renew with only the root and config dir: a valid OMC_SESSION_OWNER_PID names the owner, an absent or invalid one falls back to the parent process.
  it.each([
    ['absent', null],
    ['invalid', 'not-a-pid'],
    ['out-of-range', '0'],
  ])('renews the parent process record in a subprocess when OMC_SESSION_OWNER_PID is %s', async (_label, override) => {
    // Reimport the script module with the real platform naming lookup so the parent publishes the same host the fresh subprocess reads.
    machineId.value = '';
    Object.assign(system, { kind: '', stdout: '', status: 0, runs: 0 });
    vi.resetModules();
    const mod = await import('../../../scripts/lib/cache-occupancy.mjs');
    const pluginRoot = join(dir, 'checkout');
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(pluginRoot, { recursive: true });
    expect(mod.publishCacheOccupancy(pluginRoot, dir, process.pid, 'owner-start')).toBe(true);
    const file = join(registry, readdirSync(registry)[0]);
    const record = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string };
    writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() }));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MODULE_URL: new URL('../../../scripts/lib/cache-occupancy.mjs', import.meta.url).href,
      OCCUPANCY_ROOT: pluginRoot,
      OCCUPANCY_CONFIG: dir,
    };
    if (override === null) delete env.OMC_SESSION_OWNER_PID;
    else env.OMC_SESSION_OWNER_PID = override;
    const result = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      'const { renewCacheOccupancy } = await import(process.env.MODULE_URL); console.log(JSON.stringify({ renewed: renewCacheOccupancy(process.env.OCCUPANCY_ROOT, process.env.OCCUPANCY_CONFIG) }));',
    ], { encoding: 'utf8', timeout: 15_000, env });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ renewed: true });
    const renewed = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string; processStartIdentity: string };
    expect(renewed.processStartIdentity).toBe('owner-start');
    expect(Date.now() - Date.parse(renewed.updatedAt)).toBeLessThan(60_000);
  });

  // Renewal and the foreign expiry scan coordinate: a record renewed after the reader read its old snapshot stays occupied and kept.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('keeps a foreign record renewed while the reader scans it, for %s', async (_name, path) => {
    const mod = path
      ? await import(path)
      : { publishCacheOccupancy, renewCacheOccupancy, readOccupiedPluginRoots, pathIdentity };
    const registry = join(dir, '.omc', 'cache-occupancy');
    const root = join(dir, 'checkout');
    mkdirSync(root, { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    machineId.value = 'id-of-owner-machine';
    try {
      const published = path
        ? mod.publishCacheOccupancy(root, dir, process.pid, 'owner-start')
        : await mod.publishCacheOccupancy(root, dir, 'owner-start');
      expect(published).toBe(true);
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * day).toISOString() }));

      machineId.value = 'id-of-reader-machine';
      readHooks.set(file, () => {
        machineId.value = 'id-of-owner-machine';
        expect(mod.renewCacheOccupancy(root, dir, process.pid)).toBe(true);
        machineId.value = 'id-of-reader-machine';
      });
      const result = mod.readOccupiedPluginRoots(dir);
      expect(existsSync(file)).toBe(true);
      expect([...result.roots]).toEqual([mod.pathIdentity(root)]);
      const renewed = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string };
      expect(Date.now() - Date.parse(renewed.updatedAt)).toBeLessThan(60_000);
    } finally {
      readHooks.clear();
      machineId.value = '';
    }
  });

  // The per-tool and standalone hooks are independent renewal entry points; each must refresh an aged record of this session.
  it.skipIf(process.platform === 'win32')('the plugin and standalone hook entry points renew the session occupancy record', async () => {
    const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const standaloneHooks = join(dir, 'standalone-hooks');
    mkdirSync(join(standaloneHooks, 'lib'), { recursive: true });
    copyHookLibDir(join(standaloneHooks, 'lib'));
    copyFileSync(join(pluginRoot, 'templates', 'hooks', 'keyword-detector.mjs'), join(standaloneHooks, 'keyword-detector.mjs'));
    copyFileSync(join(pluginRoot, 'templates', 'hooks', 'pre-tool-use.mjs'), join(standaloneHooks, 'pre-tool-use.mjs'));
    const session = '11111111-2222-4333-8444-555555555555';
    const promptPayload = { hook_event_name: 'UserPromptSubmit', prompt: 'hello', cwd: dir, session_id: session };
    const toolPayload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' }, cwd: dir, session_id: session };
    const entries = [
      ['plugin UserPromptSubmit hook', join(pluginRoot, 'scripts', 'keyword-detector.mjs'), promptPayload],
      ['plugin PreToolUse hook', join(pluginRoot, 'scripts', 'pre-tool-enforcer.mjs'), toolPayload],
      ['standalone UserPromptSubmit template', join(standaloneHooks, 'keyword-detector.mjs'), promptPayload],
      ['standalone PreToolUse template', join(standaloneHooks, 'pre-tool-use.mjs'), toolPayload],
    ] as const;
    for (const [label, hook, payload] of entries) {
      rmSync(join(dir, '.omc'), { recursive: true, force: true });
      const mod = await import('../../../scripts/lib/cache-occupancy.mjs');
      expect(mod.publishCacheOccupancy(pluginRoot, dir, process.pid, 'owner-start'), label).toBe(true);
      const registry = join(dir, '.omc', 'cache-occupancy');
      const file = join(registry, readdirSync(registry)[0]);
      const record = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string; pluginRoot: string };
      expect(record.pluginRoot, label).toBe(mod.pathIdentity(pluginRoot));
      writeFileSync(file, JSON.stringify({ ...record, updatedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString() }));

      const result = spawnSync(process.execPath, [hook], {
        input: JSON.stringify(payload),
        cwd: dir,
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          ...process.env,
          HOME: dir,
          USERPROFILE: dir,
          CLAUDE_CONFIG_DIR: dir,
          CLAUDE_PLUGIN_ROOT: pluginRoot,
          OMC_SESSION_OWNER_PID: String(process.pid),
        },
      });
      expect(result.error, label).toBeUndefined();
      expect(result.status, label).toBe(0);
      const renewed = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: string };
      expect(Date.now() - Date.parse(renewed.updatedAt), label).toBeLessThan(60_000);
    }
  });

  // Where no machine id file can be read, Windows and macOS name the machine through one program (MachineGuid, IOPlatformUUID), run once per process;
  // a machine that nothing names is unknown, so every record is foreign to it and none is judged by a local process probe. The network adapters play no part.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('names a machine without a machine id file by the program of its system, and takes one that nothing names as unknown, for %s', async (_name, path) => {
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    const windows = (guid: string) => ({ kind: 'Windows_NT', status: 0, stdout: `\r\n    MachineGuid    REG_SZ    ${guid}\r\n` });
    const mac = (uuid: string) => ({ kind: 'Darwin', status: 0, stdout: `    "IOPlatformUUID" = "${uuid}"\n` });
    const worlds = [windows('guid-a'), windows('guid-b'), mac('uuid-a'), { kind: 'Windows_NT', status: 1, stdout: '' }, { kind: 'Darwin', status: 0, stdout: 'no id here' }];
    readFailures.set('/etc/machine-id', 'ENOENT');
    readFailures.set('/var/lib/dbus/machine-id', 'ENOENT');
    const outcome: { host: string; kept: boolean; runs: number }[] = [];
    try {
      for (const world of worlds) {
        Object.assign(system, world, { runs: 0 });
        vi.resetModules();
        const mod = path ? await import(path) : await import('../cache-occupancy.js');
        rmSync(join(dir, '.omc'), { recursive: true, force: true });
        expect(await (path ? mod.publishCacheOccupancy(root, dir, process.pid, 'same-start') : mod.publishCacheOccupancy(root, dir, 'same-start'))).toBe(true);
        const registry = join(dir, '.omc', 'cache-occupancy');
        const file = join(registry, readdirSync(registry)[0]);
        const published = JSON.parse(readFileSync(file, 'utf8')) as { host: string };
        // The owner has exited: where the machine is named the record is its own and goes; where it is unknown the record is foreign and stays.
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), pid: spawnSync(process.execPath, ['-e', '']).pid }));
        mod.readOccupiedPluginRoots(dir);
        mod.readOccupiedPluginRoots(dir);
        outcome.push({ host: published.host.split('|')[0], kept: existsSync(file), runs: system.runs });
      }
    } finally {
      Object.assign(system, { kind: '', stdout: '', status: 0, runs: 0 });
      readFailures.clear();
      vi.resetModules();
    }
    expect(outcome).toEqual([
      { host: 'Windows_NT:guid-a', kept: false, runs: 1 },
      { host: 'Windows_NT:guid-b', kept: false, runs: 1 },
      { host: 'Darwin:uuid-a', kept: false, runs: 1 },
      { host: '', kept: true, runs: 1 },
      { host: '', kept: true, runs: 1 },
    ]);
  });

  // The place of the owner is part of the name of its record: two sessions of a shared profile that have the same root, the same PID (of
  // their own PID table) and the same start identity must not write the same file, or the later one replaces the record of the first.
  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('keeps one record for each of two owners that differ only in the machine, for %s', async (_name, path) => {
    const publish = path ? (await import(path)).publishCacheOccupancy : publishCacheOccupancy;
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    try {
      for (const id of ['id-of-machine-a', 'id-of-machine-b']) {
        machineId.value = id;
        expect(await (path ? publish(root, dir, process.pid, 'same-start') : publish(root, dir, 'same-start'))).toBe(true);
      }
    } finally {
      machineId.value = '';
    }
    const registry = join(dir, '.omc', 'cache-occupancy');
    expect(readdirSync(registry).filter((name) => name.endsWith('.json'))).toHaveLength(2);
  });

  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('writes the place of its owner into a record, so the record stays a local one for %s', async (_name, path) => {
    const publish = path ? (await import(path)).publishCacheOccupancy : publishCacheOccupancy;
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    expect(await publish(root, dir)).toBe(true);
    const registry = join(dir, '.omc', 'cache-occupancy');
    const record = JSON.parse(readFileSync(join(registry, readdirSync(registry)[0]), 'utf8')) as { host?: unknown };
    expect(typeof record.host === 'string' && record.host.length > 0).toBe(true);
    expect(read(dir).roots).toEqual(new Set([root]));
  });

  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ])('ignores non-file entries in the occupancy registry for %s', async (_name, path) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    const entryPath = join(registry, `${'a'.repeat(64)}.json`);
    mkdirSync(entryPath);

    const result = read(dir);

    expect(result.unavailable).toBe(false);
    expect(result.roots.size).toBe(0);
    expect(existsSync(entryPath)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('ignores self-referential symlinks in all occupancy readers', async () => {
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    const entryPath = join(registry, `${'b'.repeat(64)}.json`);
    symlinkSync(entryPath, entryPath);
    for (const path of [null, '../../../scripts/lib/cache-occupancy.mjs']) {
      const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
      const result = read(dir);
      expect(result.unavailable).toBe(false);
      expect(result.roots.size).toBe(0);
    }
    expect(lstatSync(entryPath).isSymbolicLink()).toBe(true);
  });

  const readers = [
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ] as const;

  // Symlinks need elevated rights on Windows, so these cases run on POSIX only.
  describe.skipIf(process.platform === 'win32').each(readers)('a registry path that runs through a link, in %s', (_name, path) => {
    const load = async () => (path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots);

    it('reports a link to nothing in place of the registry as unavailable', async () => {
      mkdirSync(join(dir, '.omc'), { recursive: true });
      symlinkSync(join(dir, 'offline-volume', 'cache-occupancy'), join(dir, '.omc', 'cache-occupancy'));
      const result = (await load())(dir);
      expect(result.unavailable).toBe(true);
      expect(result.roots.size).toBe(0);
    });

    it('reports a link to nothing in place of the .omc parent as unavailable', async () => {
      symlinkSync(join(dir, 'offline-volume'), join(dir, '.omc'));
      expect((await load())(dir).unavailable).toBe(true);
    });

    it('reports a link to nothing in place of the config directory as unavailable', async () => {
      const link = join(dir, 'config-link');
      symlinkSync(join(dir, 'offline-volume'), link);
      expect((await load())(link).unavailable).toBe(true);
    });

    it('reports a symlink loop in place of the registry as unavailable', async () => {
      const registry = join(dir, '.omc', 'cache-occupancy');
      mkdirSync(join(dir, '.omc'), { recursive: true });
      symlinkSync(registry, registry);
      expect((await load())(dir).unavailable).toBe(true);
    });

    it('still reads a registry reached through a working link', async () => {
      const root = join(dir, 'plugins', '1.0.0');
      mkdirSync(root, { recursive: true });
      expect(await publishCacheOccupancy(root, dir)).toBe(true);
      const moved = join(dir, 'moved-omc');
      renameSync(join(dir, '.omc'), moved);
      symlinkSync(moved, join(dir, '.omc'));
      const result = (await load())(dir);
      expect(result.unavailable).toBe(false);
      expect(result.roots).toEqual(new Set([root]));
    });
  });

  it.each(readers)('keeps a registry that was never created available and empty in %s', async (_name, path) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    // No .omc at all, then .omc present without a registry.
    expect(read(dir)).toMatchObject({ unavailable: false, roots: new Set() });
    mkdirSync(join(dir, '.omc'));
    expect(read(dir)).toMatchObject({ unavailable: false, roots: new Set() });
    // A config directory that does not exist at all behaves the same way.
    expect(read(join(dir, 'no-such-config-dir'))).toMatchObject({ unavailable: false, roots: new Set() });
  });

  it.each([
    ['typescript', null],
    ['script', '../../../scripts/lib/cache-occupancy.mjs'],
  ].flatMap(([name, path]) => ['EACCES', 'EIO', 'ENOENT'].map(code => [code, name, path]))) (
    'handles lstat %s in the %s reader', async (code, _name, path) => {
    const read = path ? (await import(path)).readOccupiedPluginRoots : readOccupiedPluginRoots;
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    expect(await publishCacheOccupancy(root, dir)).toBe(true);
    const registry = join(dir, '.omc', 'cache-occupancy');
    const recordPath = join(registry, readdirSync(registry)[0]);
    lstatFailures.set(recordPath, code!);

    const result = read(dir);

    expect(result.unavailable).toBe(code !== 'ENOENT');
    expect(existsSync(recordPath)).toBe(true);
    lstatFailures.clear();
    expect(read(dir).roots).toEqual(new Set([root]));
  });

  it.each(['EACCES', 'EIO'])('preserves a live pinned cache version when its record reports %s', async code => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    const root = join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '1.0.0');
    mkdirSync(join(root, 'hooks'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'hooks', 'hooks.json'), '{}');
    writeFileSync(join(root, 'scripts', 'run.cjs'), '// fixture');
    writeFileSync(join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }));
    const old = new Date(Date.now() - 26 * 60 * 60 * 1000);
    utimesSync(root, old, old);
    expect(await publishCacheOccupancy(root, dir)).toBe(true);
    const registry = join(dir, '.omc', 'cache-occupancy');
    const recordPath = join(registry, readdirSync(registry)[0]);
    readFailures.set(recordPath, code);

    const result = purgeStalePluginCacheVersions();

    expect.soft(result.removed).toBe(0);
    expect.soft(result.skippedPaths).toContain(root);
    expect.soft(existsSync(join(root, 'scripts', 'run.cjs'))).toBe(true);
    expect(existsSync(recordPath)).toBe(true);
  });

  it.each(['EACCES', 'EIO'])('preserves a live pinned cache version when lstat reports %s', async code => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    const root = join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '1.0.0');
    mkdirSync(join(root, 'hooks'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'hooks', 'hooks.json'), '{}');
    writeFileSync(join(root, 'scripts', 'run.cjs'), '// fixture');
    writeFileSync(join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }));
    const old = new Date(Date.now() - 26 * 60 * 60 * 1000);
    utimesSync(root, old, old);
    expect(await publishCacheOccupancy(root, dir)).toBe(true);
    const registry = join(dir, '.omc', 'cache-occupancy');
    const recordPath = join(registry, readdirSync(registry)[0]);
    lstatFailures.set(recordPath, code);

    const result = purgeStalePluginCacheVersions();

    expect.soft(result.removed).toBe(0);
    expect.soft(result.skippedPaths).toContain(root);
    expect.soft(existsSync(join(root, 'scripts', 'run.cjs'))).toBe(true);
    expect(existsSync(recordPath)).toBe(true);
  });

  it.each(['../../../scripts/lib/cache-occupancy.mjs'])(
    'preserves corruption cleanup and concurrent-disappearance behavior in %s', async path => {
      const { readOccupiedPluginRoots: read } = await import(path);
      const registry = join(dir, '.omc', 'cache-occupancy');
      mkdirSync(registry, { recursive: true });
      const recordPath = join(registry, `${'a'.repeat(64)}.json`);
      writeFileSync(recordPath, '{broken');
      expect(read(dir).unavailable).toBe(false);
      expect(existsSync(recordPath)).toBe(false);
      writeFileSync(recordPath, '{}');
      readFailures.set(recordPath, 'ENOENT');
      expect(read(dir).unavailable).toBe(false);
      expect(existsSync(recordPath)).toBe(true);
    },
  );

  it('treats a concurrently disappeared TypeScript record as available', () => {
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    const recordPath = join(registry, `${'a'.repeat(64)}.json`);
    writeFileSync(recordPath, '{}');
    readFailures.set(recordPath, 'ENOENT');
    expect(readOccupiedPluginRoots(dir).unavailable).toBe(false);
    expect(existsSync(recordPath)).toBe(true);
  });

  it('publishes an atomic, privacy-bounded record and reads the occupied root', async () => {
    const root = join(dir, 'plugins', '1.0.0');
    mkdirSync(root, { recursive: true });
    expect(await publishCacheOccupancy(root, dir)).toBe(true);
    const result = readOccupiedPluginRoots(dir);
    expect(result.unavailable).toBe(false);
    expect(result.roots).toEqual(new Set([root]));
    const files = readdirSync(join(dir, '.omc', 'cache-occupancy'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/);
  });

  it('drops corrupt records without exposing their contents', () => {
    const registry = join(dir, '.omc', 'cache-occupancy');
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, `${'a'.repeat(64)}.json`), '{broken');
    expect(readOccupiedPluginRoots(dir).roots.size).toBe(0);
    expect(readdirSync(registry)).toEqual([]);
  });

  it('resolves Windows process identities in one PowerShell call', () => {
    const originalPlatform = process.platform;
    const exec = vi.fn(() => JSON.stringify([
      { Id: 41, StartTicks: '638933184000000001' },
      { Id: 42, StartTicks: '638933184000000002' },
    ])) as unknown as Parameters<typeof processStartIdentities>[1];
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      expect(processStartIdentities([41, 42, 41], exec)).toEqual(new Map([
        [41, 'ticks:638933184000000001'],
        [42, 'ticks:638933184000000002'],
      ]));
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec).toHaveBeenCalledWith(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining("[string]$_.StartTime.ToUniversalTime().Ticks")],
        { encoding: 'utf8', windowsHide: true },
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('accepts a single realistic Windows identity and rejects numeric precision loss', () => {
    const originalPlatform = process.platform;
    const exec = vi.fn(() => JSON.stringify({ Id: 41, StartTicks: '638933184000000001' })) as unknown as Parameters<typeof processStartIdentities>[1];
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      expect(processStartIdentities([41], exec)).toEqual(new Map([[41, 'ticks:638933184000000001']]));

      const rounded = vi.fn(() => JSON.stringify({ Id: 41, StartTicks: Number('638933184000000001') })) as unknown as Parameters<typeof processStartIdentities>[1];
      expect(processStartIdentities([41], rounded)).toEqual(new Map());
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('publish skips its per-process probe when handed a precomputed identity (#3995)', async () => {
    const root = join(dir, 'plugins', '2.0.0');
    mkdirSync(root, { recursive: true });
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      // A deliberately corrupt precomputed identity would only be accepted
      // verbatim if publish skipped its own probe; the record must carry it
      // untouched (verification happens on read via the identity map).
      expect(await publishCacheOccupancy(root, dir, 'ticks:638933184000000001')).toBe(true);
      // The map-backed read verifies the record without any further probe.
      const result = readOccupiedPluginRoots(dir, { identities: new Map([[process.pid, 'ticks:638933184000000001']]) });
      expect(result.unavailable).toBe(false);
      expect(result.roots).toEqual(new Set([root.toLowerCase()]));
      // A mismatched identity in the map invalidates the record; omitting the
      // map falls back to a fresh batched probe. Both verification paths agree
      // the record is only kept on proven-fresh or unknown identity.
      const mismatched = readOccupiedPluginRoots(dir, { identities: new Map([[process.pid, 'ticks:638933184000000002']]) });
      expect(mismatched.roots.size).toBe(0);
      expect(mismatched.identities.get(process.pid)).toBe('ticks:638933184000000002');
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('bounds Windows occupancy probes for script and template helpers', () => {
    const probeDirectory = join(dir, 'fake-bin');
    mkdirSync(probeDirectory);
    const powershell = join(probeDirectory, 'powershell');
    writeFileSync(powershell, '#!/bin/sh\nwhile :; do :; done\n');
    chmodSync(powershell, 0o755);

    const helperPaths = [
      fileURLToPath(new URL('../../../scripts/lib/cache-occupancy.mjs', import.meta.url)),
    ];
    const script = `
      import { createHash } from 'node:crypto';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const helper = await import(process.argv[1]);
      const configDir = process.argv[2];
      const pluginRoot = process.argv[3];
      const pid = process.pid;
      const processStartIdentity = 'ticks:638933184000000001';
      const registryDir = join(configDir, '.omc', 'cache-occupancy');
      mkdirSync(registryDir, { recursive: true });
      const name = createHash('sha256').update([pluginRoot, pid, processStartIdentity].join('\\0')).digest('hex');
      writeFileSync(join(registryDir, name + '.json'), JSON.stringify({ version: 1, pid, processStartIdentity, pluginRoot, updatedAt: new Date().toISOString() }));
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const startedAt = Date.now();
      const result = helper.readOccupiedPluginRoots(configDir, { includePids: [pid], probeTimeoutMs: 75 });
      process.stdout.write(JSON.stringify({ roots: [...result.roots], identityCount: result.identities.size, elapsedMs: Date.now() - startedAt }));
    `;

    for (const [index, helperPath] of helperPaths.entries()) {
      const configDir = join(dir, `config-${index}`);
      const pluginRoot = join(dir, 'plugins', `version-${index}`);
      const output = execFileSync(process.execPath, [
        '--input-type=module', '-e', script, pathToFileURL(helperPath).href, configDir, pluginRoot,
      ], {
        encoding: 'utf8',
        env: { ...process.env, PATH: probeDirectory },
        timeout: 1000,
      });
      const result = JSON.parse(output) as { roots: string[]; identityCount: number; elapsedMs: number };
      expect(result.roots).toEqual([pluginRoot.toLowerCase()]);
      expect(result.identityCount).toBe(0);
      expect(result.elapsedMs).toBeLessThan(500);
    }
  });

  describe.skipIf(process.platform === 'win32')('darwin identity probe', () => {
    const LSTART = 'Tue Jan  6 09:00:00 2026';
    const helperPaths = [
      fileURLToPath(new URL('../../../scripts/lib/cache-occupancy.mjs', import.meta.url)),
    ];

    // Runs the real helper with process.platform spoofed to darwin and a fake
    // `ps` first on PATH, so the spawnSync call path is exercised unmodified.
    const probe = (helperPath: string, psBody: string) => {
      const probeDirectory = join(dir, 'fake-bin');
      mkdirSync(probeDirectory, { recursive: true });
      const ps = join(probeDirectory, 'ps');
      const psLog = join(dir, 'ps.log');
      writeFileSync(ps, `#!/bin/sh\necho "$@" >> "$PS_LOG"\n${psBody}\n`);
      chmodSync(ps, 0o755);
      // The first exec of a new script can take seconds on a loaded macOS host,
      // longer than the helper's own ps timeout. Run it once up front.
      spawnSync(ps, ['warmup'], { env: { PATH: probeDirectory, PS_LOG: '/dev/null' }, timeout: 30000 });
      const script = `
        import { createHash } from 'node:crypto';
        import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const helper = await import(process.argv[1]);
        const configDir = process.argv[2];
        const lstart = Date.parse(process.argv[3] + ' UTC');
        const registryDir = join(configDir, '.omc', 'cache-occupancy');
        mkdirSync(registryDir, { recursive: true });
        // The records are of this machine: a record without the place of its owner is foreign and never probed.
        const scratch = join(configDir, 'scratch');
        helper.publishCacheOccupancy(join(scratch, 'root'), scratch, process.pid, 'scratch-identity');
        const scratchRegistry = join(scratch, '.omc', 'cache-occupancy');
        const host = JSON.parse(readFileSync(join(scratchRegistry, readdirSync(scratchRegistry)[0]), 'utf8')).host;
        // pid 1 is the "gone" pid: the fake ps never prints it.
        const stored = new Map([[process.pid, String(lstart)], [process.ppid, 'stale-identity'], [1, 'unverifiable-identity']]);
        for (const [pid, processStartIdentity] of stored) {
          const pluginRoot = join(configDir, 'plugins', String(pid));
          const name = createHash('sha256').update([pluginRoot, pid, processStartIdentity].join('\\0')).digest('hex');
          writeFileSync(join(registryDir, name + '.json'), JSON.stringify({ version: 1, pid, processStartIdentity, pluginRoot, host, updatedAt: new Date().toISOString() }));
        }
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        const result = helper.readOccupiedPluginRoots(configDir);
        process.stdout.write(JSON.stringify({
          pid: process.pid,
          ppid: process.ppid,
          lstart,
          identities: [...result.identities],
          roots: [...result.roots],
          records: readdirSync(registryDir).length,
        }));
      `;
      const output = execFileSync(process.execPath, [
        '--input-type=module', '-e', script, pathToFileURL(helperPath).href, join(dir, 'config'), LSTART,
      ], {
        encoding: 'utf8',
        env: { ...process.env, TZ: 'Europe/Berlin', PATH: probeDirectory, PS_LOG: psLog },
        timeout: 30000,
      });
      const calls = existsSync(psLog) ? readFileSync(psLog, 'utf8').trim().split('\n').filter(Boolean) : [];
      return {
        calls,
        ...(JSON.parse(output) as { pid: number; ppid: number; lstart: number; identities: Array<[number, string]>; roots: string[]; records: number }),
      };
    };

    it.each(helperPaths)('resolves every record with one batched ps and tolerates missing pids (%s)', helperPath => {
      // BSD ps prints the live pids; it exits 1 when none of the pids exist and
      // some builds also when only some are gone.
      const result = probe(helperPath, `IFS=,; for id in $2; do [ "$id" = 1 ] || printf '%5s ${LSTART}    \\n' "$id"; done\nexit 1`);

      expect(result.calls).toHaveLength(1);
      const [flag, pidList, outputFlag, format] = result.calls[0].split(' ');
      expect([flag, outputFlag, format]).toEqual(['-p', '-o', 'pid=,lstart=']);
      expect(pidList.split(',').sort()).toEqual([String(result.pid), String(result.ppid), '1'].sort());
      expect(new Map(result.identities)).toEqual(new Map([
        [result.pid, String(result.lstart)],
        [result.ppid, String(result.lstart)],
      ]));
      // A matching identity is kept, a mismatching one is dropped, and a pid
      // ps did not report is kept conservatively.
      expect(result.records).toBe(2);
      expect(result.roots.sort()).toEqual([
        join(dir, 'config', 'plugins', '1'),
        join(dir, 'config', 'plugins', String(result.pid)),
      ].sort());
    });

    it.each(helperPaths)('keeps records when the batched ps fails (%s)', helperPath => {
      const result = probe(helperPath, 'exit 2');

      expect(result.calls).toHaveLength(1);
      expect(result.identities).toEqual([]);
      expect(result.records).toBe(3);
    });

    it('publishes the darwin start identity read as UTC in any zone', async () => {
      const root = join(dir, 'plugins', '3.0.0');
      mkdirSync(root, { recursive: true });
      const fakeBin = join(dir, 'fake-bin');
      mkdirSync(fakeBin, { recursive: true });
      // The fake ps answers only for the environment the reader asks for (UTC in the C locale); a localized or zoned lstart would not match.
      const ps = join(fakeBin, 'ps');
      writeFileSync(ps, `#!/bin/sh\n[ "$TZ" = UTC ] && [ "$LC_ALL" = C ] || exit 3\nprintf '%s\\n' '${LSTART}'\n`);
      chmodSync(ps, 0o755);
      vi.stubEnv('TZ', 'Europe/Berlin');
      vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH}`);
      const originalPlatform = process.platform;
      try {
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        expect(await publishCacheOccupancy(root, dir)).toBe(true);
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
      const registry = join(dir, '.omc', 'cache-occupancy');
      const record = JSON.parse(readFileSync(join(registry, readdirSync(registry)[0]), 'utf8')) as { processStartIdentity: string };
      expect(record.processStartIdentity).toBe(String(Date.parse(`${LSTART} UTC`)));
    });

    it('bounds a hanging darwin ps for script and template helpers', () => {
      const probeDirectory = join(dir, 'fake-bin');
      mkdirSync(probeDirectory);
      const ps = join(probeDirectory, 'ps');
      writeFileSync(ps, '#!/bin/sh\nwhile :; do :; done\n');
      chmodSync(ps, 0o755);

      const script = `
        import { createHash } from 'node:crypto';
        import { mkdirSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const helper = await import(process.argv[1]);
        const configDir = process.argv[2];
        const pluginRoot = process.argv[3];
        const pid = process.pid;
        const processStartIdentity = String(Date.parse(process.argv[4] + ' UTC'));
        const registryDir = join(configDir, '.omc', 'cache-occupancy');
        mkdirSync(registryDir, { recursive: true });
        const name = createHash('sha256').update([pluginRoot, pid, processStartIdentity].join('\\0')).digest('hex');
        writeFileSync(join(registryDir, name + '.json'), JSON.stringify({ version: 1, pid, processStartIdentity, pluginRoot, updatedAt: new Date().toISOString() }));
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        const startedAt = Date.now();
        const result = helper.readOccupiedPluginRoots(configDir, { includePids: [pid], probeTimeoutMs: 75 });
        process.stdout.write(JSON.stringify({ roots: [...result.roots], identityCount: result.identities.size, elapsedMs: Date.now() - startedAt }));
      `;

      for (const [index, helperPath] of helperPaths.entries()) {
        const configDir = join(dir, `config-${index}`);
        const pluginRoot = join(dir, 'plugins', `version-${index}`);
        const output = execFileSync(process.execPath, [
          '--input-type=module', '-e', script, pathToFileURL(helperPath).href, configDir, pluginRoot, LSTART,
        ], {
          encoding: 'utf8',
          env: { ...process.env, PATH: probeDirectory },
          timeout: 5000,
        });
        const result = JSON.parse(output) as { roots: string[]; identityCount: number; elapsedMs: number };
        // A probe that times out proves nothing, so the record is kept.
        expect(result.roots).toEqual([pluginRoot]);
        expect(result.identityCount).toBe(0);
        expect(result.elapsedMs).toBeLessThan(500);
      }
    });
  });
});

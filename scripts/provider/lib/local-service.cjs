'use strict';
// Managed local model service of a provider profile (localService in the profile). A provider session or worker takes a
// lease with acquire() before it starts its child and gives it back with release() when the child ends. The service runs
// under a supervisor process (`run` of provider-local-service.cjs, started detached): the supervisor starts the model
// server, marks it ready when its health URL answers, drops the leases of dead processes once a second, and stops the server
// after idleStopMs without leases (0: only the stop command ends it). It also stops a ready server whose health URL has not answered
// for readyTimeoutMs; the next start then replaces it. A start is serialized: the supervisor is started under the slot lock of the
// service directory, the other starts wait for its readiness.
// Files of the service directory (<state dir>/local-service): service.pid (JSON: supervisor and server identity, the ready
// flag and the time of the start), service.log (masked tail of the server stderr), leases/<pid>.json (one per lease).
// A process counts as alive when it exists and has not ended: a zombie has ended unless other threads of it still run (see liveFields);
// start identities (see slots.cjs) guard against reused pids.
// The lifecycle idea comes from the openclaw gateway notes (MIT); the code is written here.

const { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { executorEnv } = require('./env.cjs');
const { mask } = require('./redact.cjs');
const { statePath } = require('./profile.cjs');
const { namesAnotherLife, startIdentity, underSlotLock } = require('./slots.cjs');

const DIR = 'local-service';
const SUPERVISOR = join(__dirname, '..', 'provider-local-service.cjs');
const PROBE_TIMEOUT_MS = 2000;
const PROBE_INTERVAL_MS = 200;
const READY_SLACK_MS = 1000;
const TICK_MS = 1000;
const TERM_WAIT_MS = 5000;
// A server that ended before it was ready leaves a failure mark in the record for this long. While the mark is fresh, acquire() fails at
// once, so a server that cannot start is not started again in a loop; after it, a start is tried again.
const FAILURE_HOLD_MS = 10 * 1000;
const TAIL_LINES = 5;
const LOG_LINES = 64;
const LOG_BYTES = 8 * 1024;
const LINE_CHARS = 1024;

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Fields after the command name (/proc/<pid>/stat): state (0), parent pid (1), process group (2), ..., num_threads (17).
// A zombie has ended, and its pid waits for the parent to collect it; it still counts as alive while num_threads is above 1,
// that is a leader which ended while other threads of its process run.
function liveFields(fields) {
  return fields[0] !== 'Z' || Number(fields[17]) > 1;
}

// Exists and has not ended (see liveFields).
function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (!e || e.code !== 'EPERM') return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return liveFields(stat.slice(stat.lastIndexOf(')') + 2).split(' '));
  } catch {
    return true;
  }
}

const identity = (pid) => ({ pid, start: startIdentity(pid) });
// A record {pid, start} names a live process only while the pid is alive and its start identity is not another life.
const lives = (record) => Boolean(record) && alive(record.pid) && !namesAnotherLife(record, startIdentity(record.pid));

// The server and the supervisor are started detached, so each leads a process group whose id is its pid. A server whose pid has gone (a
// wrapper shell that did not exec the model) still names its group while a member of the group runs (liveFields: a zombie without
// threads does not count): that is the model. Linux reads /proc for the members; elsewhere the group counts as alive while kill(-pid, 0) succeeds.
function groupAlive(pid) {
  let names;
  try {
    names = readdirSync('/proc');
  } catch {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      return Boolean(e && e.code === 'EPERM');
    }
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[2] === String(pid) && liveFields(fields)) return true;
    } catch { /* exited */ }
  }
  return false;
}

// A record names processes of this service: its leader lives in its life, or the group it leads still has members.
const ours = (record) => Boolean(record) && (alive(record.pid) ? !namesAnotherLife(record, startIdentity(record.pid)) : groupAlive(record.pid));

// Signals the group of a pid (the pid itself when it leads no group, as in a record written before the server was detached).
function signalTree(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* gone */ }
  }
}

// Ends the processes of a record: SIGTERM to its group, up to TERM_WAIT_MS for them to go, then SIGKILL. A record with nothing of this service alive is not signalled.
function terminate(record) {
  if (!ours(record)) return;
  signalTree(record.pid, 'SIGTERM');
  const end = Date.now() + TERM_WAIT_MS;
  while (ours(record) && Date.now() < end) pause(50);
  if (ours(record)) signalTree(record.pid, 'SIGKILL');
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const dirOf = (profile, env) => statePath(profile, env, DIR);
const pidFileOf = (dir) => join(dir, 'service.pid');
const leasesOf = (dir) => join(dir, 'leases');
const logFileOf = (dir) => join(dir, 'service.log');

function ensureDirs(dir) {
  mkdirSync(leasesOf(dir), { recursive: true, mode: 0o700 });
}

function writeLease(dir) {
  writeAtomic(join(leasesOf(dir), `${process.pid}.json`), JSON.stringify(identity(process.pid)));
}

function removeLease(dir) {
  try { unlinkSync(join(leasesOf(dir), `${process.pid}.json`)); } catch { /* already gone */ }
}

// Counts the leases of live processes and removes the others (dead processes and recycled pids).
function liveLeases(dir) {
  let live = 0;
  for (const name of readdirSync(leasesOf(dir))) {
    const file = join(leasesOf(dir), name);
    if (lives(readJson(file))) {
      live += 1;
      continue;
    }
    try { unlinkSync(file); } catch { /* removed by another process */ }
  }
  return live;
}

// True when the URL answers with a 2xx status within PROBE_TIMEOUT_MS.
function probe(url) {
  return new Promise((done) => {
    const client = new URL(url).protocol === 'https:' ? https : http;
    const req = client.get(url, { timeout: PROBE_TIMEOUT_MS }, (res) => {
      res.resume();
      done(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(false));
  });
}

// The last TAIL_LINES masked lines of the server stderr, for the message of a failed start.
function tailOf(dir) {
  let text = '';
  try { text = readFileSync(logFileOf(dir), 'utf8'); } catch { return ''; }
  return text.split('\n').filter((line) => line.trim() !== '').slice(-TAIL_LINES).join('\n');
}

// The masked tail of the server stderr: the last LOG_LINES lines and at most LOG_BYTES bytes. Each line is masked before it is kept.
function serviceLog(file) {
  const lines = [];
  let partial = '';
  const add = (text) => {
    lines.push(mask(text).slice(0, LINE_CHARS));
    while (lines.length > LOG_LINES) lines.shift();
    while (lines.length > 1 && Buffer.byteLength(lines.join('\n')) > LOG_BYTES) lines.shift();
  };
  const save = () => writeAtomic(file, `${lines.join('\n')}\n`);
  return {
    write(chunk) {
      const parts = `${partial}${chunk.toString('utf8')}`.split('\n');
      partial = parts.pop();
      if (partial.length > LINE_CHARS) {
        parts.push(partial);
        partial = '';
      }
      if (parts.length === 0) return;
      for (const line of parts) add(line);
      save();
    },
    line(text) {
      add(text);
      save();
    },
  };
}

// Starts the supervisor detached and records it, not ready, before the caller releases the slot lock.
function startSupervisor(profile, env, dir) {
  const child = spawn(process.execPath, [SUPERVISOR, 'run'], {
    detached: true,
    stdio: 'ignore',
    env: { ...env, OMC_PROVIDER_PROFILE: profile.name, OMC_PROVIDER_PROFILES_FILE: profile.file },
  });
  child.unref();
  if (!child.pid) throw new Error('the service supervisor did not start');
  writeAtomic(pidFileOf(dir), JSON.stringify({ runner: identity(child.pid), server: null, ready: false, ts: Date.now() }));
}

// The failure mark of a record that is still fresh, or null.
function freshFailure(record) {
  const failed = record?.failed;
  return failed && Date.now() - failed.ts < FAILURE_HOLD_MS ? failed : null;
}

// A record is stale when its supervisor is gone, or when it never became ready within readyTimeoutMs of its start. A live service
// that is ready is never stale here: one failed probe does not make it so, and the supervisor stops a service that stays unreachable.
function staleRecord(record, service) {
  if (!record || !lives(record.runner)) return true;
  return !record.ready && Date.now() - record.ts >= service.readyTimeoutMs;
}

// Under the slot lock. A record that is not stale (a supervisor that is booting, or a ready service) is left alone: the caller polls the
// health URL. A stale record is ended together with its server, and a new supervisor starts. Returns true (undefined from underSlotLock
// means the lock was busy).
function startUnderLock(profile, env, dir) {
  const record = readJson(pidFileOf(dir));
  if (record && !staleRecord(record, profile.localService)) return true;
  terminate(record?.runner);
  terminate(record?.server);
  try { unlinkSync(pidFileOf(dir)); } catch { /* none */ }
  startSupervisor(profile, env, dir);
  return true;
}

// Makes the service answer on its health URL and takes a lease for this process. The lease is taken first, so an idle stop cannot end
// the service under a start that is still waiting. Each round that finds the URL silent starts a service only when there is none or its
// record is stale (a busy lock is retried in the next round), so a service that died during the wait is replaced within the deadline.
// Returns { ok: true }, or { ok: false, reason, tail } with the last masked stderr lines of the server. The caller gives the lease
// back with release() whatever the outcome.
async function acquire(profile, env) {
  const service = profile.localService;
  try {
    const dir = dirOf(profile, env);
    ensureDirs(dir);
    writeLease(dir);
    const deadline = Date.now() + service.readyTimeoutMs + READY_SLACK_MS;
    for (;;) {
      const healthy = await probe(service.healthUrl);
      const record = readJson(pidFileOf(dir));
      // A record marked stopping belongs to a server that is going away: its answer is not ready. The next round starts a new service once
      // the supervisor has removed the record. A healthy server whose recorded supervisor is dead is not supervised either: recover it
      // under the slot lock before accepting its answer, so idle shutdown and health monitoring come back.
      if (healthy && record?.stopping !== true) {
        if (!record || lives(record.runner)) return { ok: true };
      } else {
        const failed = freshFailure(record);
        if (failed) {
          return { ok: false, reason: `the model service exited before it was ready (${failed.code})`, tail: tailOf(dir) };
        }
      }
      if (Date.now() >= deadline) {
        return { ok: false, reason: `the model service does not answer at ${service.healthUrl} within ${service.readyTimeoutMs} ms`, tail: tailOf(dir) };
      }
      underSlotLock(dir, () => startUnderLock(profile, env, dir));
      await sleep(PROBE_INTERVAL_MS);
    }
  } catch (e) {
    return { ok: false, reason: `the model service cannot be started (${e.code || e.message})`, tail: '' };
  }
}

// Gives back the lease of this process (the child of the session or worker has ended, or the start failed).
function release(profile, env) {
  removeLease(dirOf(profile, env));
}

// The supervisor's decisions, apart from the process that carries them out: the clock, the lease count, the server signal and the exit are
// injected (supervise passes the real ones, the unit test passes fakes). The record is written here, so the mark that a launcher reads (see
// acquire) is the one the decision made. A server that ends before it was ready, and was not stopped by the supervisor, leaves its failure
// mark in the record (see FAILURE_HOLD_MS); any other end removes the record of this supervisor.
function supervisorControl({ dir, pidFile, ownPid, service, record, now, leases, signalServer, log, exit }) {
  const save = () => writeAtomic(pidFile, JSON.stringify(record));
  const readyDeadline = record.ts + service.readyTimeoutMs;
  let stopping = false;
  let finished = false;
  let idleSince = null;
  let lastAnswer = now();
  // The record is marked stopping before any signal, so a launcher that probes the draining server does not take its answer as ready (see
  // acquire). An idle stop gives way to a lease taken since its decision: the launcher that took the lease reads the mark after it probes.
  const stopServer = (note, { unlessLeased = false } = {}) => {
    if (stopping || finished) return false;
    record.stopping = true;
    save();
    if (unlessLeased && leases(dir) > 0) {
      record.stopping = false;
      save();
      return false;
    }
    stopping = true;
    log.line(`stopping the server: ${note}`);
    signalServer();
    return true;
  };
  const finish = (note, failedCode) => {
    if (finished) return;
    finished = true;
    log.line(`service stopped: ${note}`);
    if (readJson(pidFile)?.runner?.pid === ownPid) {
      if (failedCode !== undefined && !record.ready && !stopping) {
        record.failed = { code: failedCode, ts: now() };
        save();
      } else {
        try { unlinkSync(pidFile); } catch { /* already gone */ }
      }
    }
    exit(0);
  };
  // The first answer of the health URL marks the service ready; an answer after that refreshes the time it was last reachable.
  const answered = (ok) => {
    if (!ok || stopping || finished) return;
    lastAnswer = now();
    if (record.ready) return;
    record.ready = true;
    idleSince = now();
    save();
  };
  // Every tick: a service that is not ready by its deadline is stopped; a ready one that has not answered for readyTimeoutMs is stopped, so the
  // next start replaces it (one failed probe does not stop it); with no lease for idleStopMs it is stopped, unless a lease arrives first.
  const tick = () => {
    if (stopping || finished) return;
    const t = now();
    if (!record.ready && t >= readyDeadline) {
      stopServer(`not ready at ${service.healthUrl} within ${service.readyTimeoutMs} ms`);
      return;
    }
    if (!record.ready) return;
    if (t - lastAnswer >= service.readyTimeoutMs) {
      stopServer(`no answer at ${service.healthUrl} for ${service.readyTimeoutMs} ms`);
      return;
    }
    if (leases(dir) > 0) idleSince = t;
    else if (service.idleStopMs > 0 && t - idleSince >= service.idleStopMs) stopServer(`idle for ${service.idleStopMs} ms without leases`, { unlessLeased: true });
  };
  return {
    answered,
    tick,
    stopServer,
    finish,
    active: () => !stopping && !finished,
    isStopping: () => stopping,
  };
}

// The supervisor: starts the server, marks it ready, stops it when idle or signalled, and removes its record when it ends. A server that
// ends before it was ready leaves its failure mark in the record instead (see FAILURE_HOLD_MS).
function supervise(profile, env) {
  const service = profile.localService;
  const dir = dirOf(profile, env);
  ensureDirs(dir);
  const log = serviceLog(logFileOf(dir));
  const ts = readJson(pidFileOf(dir))?.ts ?? Date.now();
  const record = { runner: identity(process.pid), server: null, ready: false, ts };
  // Detached: the server leads its own process group, so a start script that does not exec the model ends with the model (see groupAlive).
  const server = spawn(service.command, service.args, {
    cwd: service.cwd ?? undefined,
    env: executorEnv(env, { explicit: service.env, profile }),
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let timer = null;
  let killTimer = null;
  let groupTimer = null;
  let serverClosed = null;
  const control = supervisorControl({
    dir,
    pidFile: pidFileOf(dir),
    ownPid: process.pid,
    service,
    record,
    now: () => Date.now(),
    leases: liveLeases,
    signalServer: () => {
      if (server.pid) signalTree(server.pid, 'SIGTERM');
      killTimer = setTimeout(() => { if (server.pid) signalTree(server.pid, 'SIGKILL'); }, TERM_WAIT_MS);
    },
    log,
    exit: (code) => process.exit(code),
  });
  if (server.pid) record.server = identity(server.pid);
  writeAtomic(pidFileOf(dir), JSON.stringify(record));
  server.stderr.on('data', (chunk) => log.write(chunk));
  const finish = (note, failedCode) => {
    clearInterval(timer);
    clearTimeout(killTimer);
    if (groupTimer) clearInterval(groupTimer);
    control.finish(note, failedCode);
  };
  // The wrapper command can exit while a member of its server process group still runs (a child that redirected stderr or delayed
  // SIGTERM). Keep the record, the escalation timer and the supervisor alive until the whole group has ended, not merely the wrapper.
  const maybeFinish = () => {
    if (serverClosed === null) return;
    if (server.pid && groupAlive(server.pid)) return;
    const { code, signal } = serverClosed;
    finish(`server ended (${code ?? signal})`, code ?? signal);
  };
  server.on('error', (e) => finish(`cannot start ${service.command}: ${e.code || e.message}`, e.code || e.message));
  // close, not exit: the stderr lines that the server wrote last are in the log before the supervisor ends.
  server.on('close', (code, signal) => {
    serverClosed = { code, signal };
    maybeFinish();
    if (serverClosed !== null && server.pid && groupAlive(server.pid) && groupTimer === null) {
      groupTimer = setInterval(maybeFinish, 100);
    }
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => control.stopServer(`signal ${signal}`));

  // The health URL is probed every tick, one probe at a time; each tick runs after its probe answers, so a healthy service with a
  // readyTimeoutMs of one tick or less is marked ready before the timeout check can stop it. The first probe starts at once.
  let probing = false;
  const poll = () => {
    if (probing || !control.active()) return;
    probing = true;
    probe(service.healthUrl).then((ok) => {
      probing = false;
      control.answered(ok);
      control.tick();
    });
  };
  timer = setInterval(poll, TICK_MS);
  poll();
}

// Ends the service: the supervisor first (it stops its server), then whatever of the record is still alive. The record is removed under the
// slot lock, and only while it still names the pid that was ended: a start that ran after the terminate may have put a new supervisor's
// record in its place, and that record is not this stop's to remove. A busy lock leaves the record: a start judges a record whose
// supervisor is dead as stale and replaces it under the lock.
function stop(profile, env) {
  const dir = dirOf(profile, env);
  const record = readJson(pidFileOf(dir));
  terminate(record?.runner);
  terminate(record?.server);
  if (existsSync(pidFileOf(dir))) {
    underSlotLock(dir, () => {
      if (readJson(pidFileOf(dir))?.runner?.pid !== record?.runner?.pid) return;
      try { unlinkSync(pidFileOf(dir)); } catch { /* none */ }
    });
  }
  return { stopped: true };
}

async function status(profile, env) {
  const dir = dirOf(profile, env);
  const record = readJson(pidFileOf(dir));
  return {
    healthy: await probe(profile.localService.healthUrl),
    supervisor: lives(record?.runner) ? 'running' : 'stopped',
    server: ours(record?.server) ? 'running' : 'stopped',
    leases: existsSync(leasesOf(dir)) ? liveLeases(dir) : 0,
  };
}

function logText(profile, env) {
  try {
    return readFileSync(logFileOf(dirOf(profile, env)), 'utf8');
  } catch {
    return '';
  }
}

module.exports = { acquire, release, supervise, supervisorControl, stop, status, logText };

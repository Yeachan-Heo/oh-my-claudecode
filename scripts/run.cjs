#!/usr/bin/env node
'use strict';
/**
 * OMC Cross-platform hook runner (run.cjs).
 *
 * Uses process.execPath (the Node binary already running this script) to spawn
 * ordinary hooks. The trusted prompt hooks (UserPromptSubmit and UserPromptExpansion) run in a Worker so the
 * runner retains ownership of their synchronous timeout boundary.
 */

const { spawn, spawnSync } = require('child_process');
const { PassThrough, Writable } = require('stream');
const { existsSync, lstatSync, readFileSync, realpathSync, writeSync } = require('fs');
const { createHash } = require('crypto');
const path = require('path');
const { join, basename, dirname } = path;
const { pathToFileURL } = require('url');
const { Worker } = require('worker_threads');
const { hardenWindowsExeSearch } = require('./lib/windows-search.cjs');
const {
  resolveInnerTimeoutMs,
  resolveTimeoutCushionMs,
  desiredTimeoutCushionMs,
  platformTimeoutCushionMs,
  DEFAULT_GENERIC_TIMEOUT_MS,
  TIMEOUT_CUSHION_MS,
  WINDOWS_TIMEOUT_CUSHION_MS,
  MIN_HOOK_INNER_MS,
  MIN_HOOK_INNER_FRACTION,
  WINDOWS_GENERIC_STARTUP_MS,
  NESTED_OPERATION_TIMEOUT_MS,
  NESTED_OPERATION_MARGIN_MS,
  NESTED_INNER_FLOOR_MS,
  MAX_DECLARED_GENERIC_TIMEOUT_MS,
} = require('./lib/hook-timeout.cjs');

hardenWindowsExeSearch();


function isPluginRoot(pluginRoot) {
  return existsSync(join(pluginRoot, 'hooks', 'hooks.json')) &&
    existsSync(join(pluginRoot, 'scripts', 'run.cjs')) &&
    existsSync(join(pluginRoot, 'scripts'));
}

function canonicalPluginRoot(pluginRoot) {
  try {
    const canonicalRoot = path.resolve(realpathSync(pluginRoot));
    return isPluginRoot(canonicalRoot) ? canonicalRoot : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the hook script target path, handling stale CLAUDE_PLUGIN_ROOT.
 *
 * A direct target remains valid for the generic child path even without a
 * trusted plugin root. Worker eligibility receives only independently proven
 * configured-root or selected-cache-version provenance.
 */
function resolveTarget(targetPath) {
  const configuredRoot = canonicalPluginRoot(process.env.CLAUDE_PLUGIN_ROOT);

  try {
    if (existsSync(targetPath)) {
      return {
        targetPath: path.resolve(realpathSync(targetPath)),
        entryPath: path.resolve(targetPath),
        trustedPluginRoot: configuredRoot,
      };
    }
  } catch {
    // Continue to stale-cache recovery.
  }

  try {
    const configuredPath = process.env.CLAUDE_PLUGIN_ROOT;
    if (!configuredPath) return null;

    const cacheBase = dirname(configuredPath);
    const scriptRelative = targetPath.slice(configuredPath.length);
    if (!scriptRelative || !existsSync(cacheBase)) return null;

    const { readdirSync } = require('fs');
    const entries = readdirSync(cacheBase).filter(version => /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version));
    entries.sort((a, b) => {
      const pa = a.split('.').map(Number);
      const pb = b.split('.').map(Number);
      for (let index = 0; index < 3; index++) {
        if ((pa[index] || 0) !== (pb[index] || 0)) return (pb[index] || 0) - (pa[index] || 0);
      }
      return 0;
    });

    for (const version of entries) {
      const selectedRoot = join(cacheBase, version);
      const candidate = selectedRoot + scriptRelative;
      if (!existsSync(candidate)) continue;
      const trustedPluginRoot = canonicalPluginRoot(selectedRoot);
      return {
        targetPath: path.resolve(realpathSync(candidate)),
        entryPath: path.resolve(candidate),
        trustedPluginRoot,
      };

    }
  } catch {
    // Any stale-cache recovery error remains fail-open.
  }

  return null;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function flattenHookEntries(rawHooks) {
  if (!rawHooks || typeof rawHooks !== 'object') return [];
  return Object.entries(rawHooks).flatMap(([event, entries]) => {
    if (!Array.isArray(entries)) return [];
    return entries.map((entry) => ({ event, entry }));
  });
}

function isDebugHooksEnabled() {
  return process.env.OMC_DEBUG_HOOKS === '1' ||
    process.env.OMC_DEBUG === '1' ||
    process.env.OMC_DEBUG === 'true';
}

const WINDOWS_REAP_TIMEOUT_MS = 400;
const PROTOCOL_STDIO_SETTLE_MS = 150;
// Empty source→tap→writer pipelines identify leaked descendant handles after
// the leader exits. Legitimate buffered bytes are exempt from this idle bound.
const PROTOCOL_SOURCE_IDLE_MS = 80;


// Call only after resolveWorkerTarget has verified an exact canonical trusted target.
// These hooks run synchronous git probes that a Worker cannot interrupt, so they are deliberately
// absent and stay on the killable child path: budget-guard.mjs, workflow-drift-guard.mjs,
// code-simplifier.mjs, persistent-mode.mjs, session-start.mjs, subagent-tracker.mjs and
// post-tool-use-failure.mjs. budget-gate.mjs is included: its state-root resolution reaches the
// same bounded synchronous git probe (5 s) as git-guardrails.mjs and pre-tool-enforcer.mjs,
// which already run as Workers.
const TRUSTED_WORKER_HOOKS = new Map([
  ['keyword-detector.mjs', { event: 'UserPromptSubmit', timeoutCapMs: 8000 }],
  // The media step of skill-injector (OMC_MEDIA_UNDERSTANDING=1) can run for its whole media deadline, so the cap is lifted
  // to the manifest budget while that switch is on.
  ['skill-injector.mjs', { event: 'UserPromptSubmit', timeoutCapMs: 12000, timeoutCapLiftedBy: 'OMC_MEDIA_UNDERSTANDING' }],
  ['git-guardrails.mjs', { event: 'PreToolUse' }],
  ['pre-tool-enforcer.mjs', { event: 'PreToolUse' }],
  ['budget-gate.mjs', { event: 'PreToolUse' }],
  ['post-tool-verifier.mjs', { event: 'PostToolUse' }],
  ['project-memory-posttool.mjs', { event: 'PostToolUse' }],
  ['post-tool-rules-injector.mjs', { event: 'PostToolUse' }],
  ['context-guard-stop.mjs', { event: 'Stop' }],
  ['text-toolcall-guard.mjs', { event: 'Stop' }],
  ['pre-compact.mjs', { event: 'PreCompact' }],
  ['permission-handler.mjs', { event: 'PermissionRequest' }],
  ['computer-guard.mjs', { event: 'PreToolUse' }],
  ['skill-state-expansion.mjs', { event: 'UserPromptExpansion' }],
]);

function resolveTrustedWorkerTimeoutMs(targetPath, manifestHook) {
  const calculatedTimeoutMs = resolveInnerTimeoutMs(manifestHook);
  const trusted = TRUSTED_WORKER_HOOKS.get(basename(targetPath));
  const lifted = trusted?.timeoutCapLiftedBy !== undefined && process.env[trusted.timeoutCapLiftedBy] === '1';
  const capMs = lifted ? undefined : trusted?.timeoutCapMs;
  return capMs ? Math.min(calculatedTimeoutMs, capMs) : calculatedTimeoutMs;
}

function resolveGenericTimeoutMs(manifestHook, platform = process.platform) {
  return manifestHook
    ? resolveInnerTimeoutMs(manifestHook, platform)
    : MAX_DECLARED_GENERIC_TIMEOUT_MS - platformTimeoutCushionMs(platform);
}

function resolveHookTimeoutMsFromRoot(pluginRoot, targetPath, extraArgs) {
  const hooksJsonPath = join(pluginRoot, 'hooks', 'hooks.json');
  if (!existsSync(hooksJsonPath)) return null;

  try {
    const hooksJson = JSON.parse(readFileSync(hooksJsonPath, 'utf-8'));
    const scriptName = basename(targetPath);
    const scriptPattern = new RegExp(`[/\\\\]scripts[/\\\\]${escapeRegex(scriptName)}(?:\\s|$)`);
    const argNeedles = extraArgs.filter(arg => typeof arg === 'string' && arg.length > 0);

    for (const { event, entry } of flattenHookEntries(hooksJson?.hooks)) {
      const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
      for (const hook of hooks) {
        const command = typeof hook?.command === 'string' ? hook.command : '';
        const hookArgs = Array.isArray(hook?.args) ? hook.args.filter(arg => typeof arg === 'string') : [];
        const invocation = [command, ...hookArgs].join(' ');
        const timeout = Number(hook?.timeout);
        if (!scriptPattern.test(invocation)) continue;
        if (!Number.isFinite(timeout) || timeout <= 0) continue;
        if (!argNeedles.every(arg => new RegExp(`\\s${escapeRegex(arg)}(?=\\s|$)`).test(invocation))) continue;
        return { event, timeoutMs: Math.floor(timeout * 1000) };
      }
    }
  } catch {
    return null;
  }

  return null;
}

function resolveHookTimeoutMs(targetPath, extraArgs) {
  return resolveHookTimeoutMsFromRoot(dirname(dirname(targetPath)), targetPath, extraArgs);
}

function normalizedComparisonPath(value) {
  const canonical = path.resolve(realpathSync(value));
  return process.platform === 'win32'
    ? path.win32.normalize(canonical).toLowerCase()
    : path.normalize(canonical);
}

function isContainedBy(root, targetPath) {
  const pathApi = process.platform === 'win32' ? path.win32 : path;
  const relative = pathApi.relative(root, targetPath);
  return relative !== '' && !pathApi.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${pathApi.sep}`);
}

function resolveWorkerTarget(resolution, extraArgs) {
  const trustedRoot = resolution.trustedPluginRoot;
  if (!trustedRoot || extraArgs.length !== 0) return null;

  try {
    const canonicalRoot = normalizedComparisonPath(trustedRoot);
    const canonicalTarget = normalizedComparisonPath(resolution.targetPath);
    if (!isContainedBy(canonicalRoot, canonicalTarget)) return null;

    const scriptName = basename(resolution.targetPath);
    const trustedHook = TRUSTED_WORKER_HOOKS.get(scriptName);
    if (!trustedHook) return null;
    const expectedTarget = normalizedComparisonPath(join(trustedRoot, 'scripts', scriptName));
    if (canonicalTarget !== expectedTarget) return null;

    const manifestHook = resolveHookTimeoutMsFromRoot(trustedRoot, resolution.targetPath, []);
    if (manifestHook?.event !== trustedHook.event) return null;
    return manifestHook;
  } catch {
    return null;
  }
}

function resolveTrustedSessionEndTarget(resolution, extraArgs) {
  const trustedRoot = resolution.trustedPluginRoot;
  if (!trustedRoot || extraArgs.length !== 0) return null;
  try {
    const canonicalTarget = normalizedComparisonPath(resolution.targetPath);
    const canonicalRoot = normalizedComparisonPath(trustedRoot);
    if (!isContainedBy(canonicalRoot, canonicalTarget)) return null;
    const expectedTargets = ['session-end.mjs']
      .map(script => normalizedComparisonPath(join(trustedRoot, 'scripts', script)));
    if (!expectedTargets.includes(canonicalTarget)) return null;
    const manifestHook = resolveHookTimeoutMsFromRoot(trustedRoot, resolution.targetPath, []);
    return manifestHook?.event === 'SessionEnd' ? manifestHook : null;
  } catch {
    return null;
  }
}


// The session id in the head of a hook payload (Claude Code's JSON on stdin). A regex, not a parse: the head may be cut short.
const PAYLOAD_TAP_BYTES = 64 * 1024;
function sessionIdOf(text) {
  const match = /"session_id"\s*:\s*"([^"\\]{1,256})"/.exec(text);
  return match ? match[1] : undefined;
}

// Crash journal (opt-in, OMC_CRASH_LOG=1). The module is loaded only when the switch is on; a failure to record never changes
// the hook outcome. A run.cjs exit with code 2 is the legal block of the hook protocol and is not a crash.
function recordHookCrash(entry) {
  if (process.env.OMC_CRASH_LOG !== '1') return;
  try {
    require('./lib/crash-log.cjs').recordCrash(entry);
  } catch { /* fail-open */ }
}

// A hook killed by a signal has no exit code: exitCode is null and the message names the signal.
function recordExitNonzero(targetPath, exitCode, error, stderrTail, signal, sessionId) {
  if (process.env.OMC_CRASH_LOG !== '1') return;
  if (exitCode === 0 || exitCode === 2) return;
  const stack = (error && error.stack) || stderrTail || '';
  recordHookCrash({
    hook: basename(targetPath),
    kind: 'exit-nonzero',
    exitCode,
    message: error ? error.message : signal ? `killed by ${signal}` : '',
    stack: String(stack),
    sessionId,
  });
}

function writeTimeoutDiagnostic(targetPath, manifestHook, timeoutMs, sink, sessionId) {
  recordHookCrash({ hook: basename(targetPath), kind: 'timeout', exitCode: 0, message: `timed out after ${timeoutMs}ms`, sessionId });
  const message = `[run.cjs] Hook ${basename(targetPath)} timed out after ${timeoutMs}ms; exiting fail-open.\n`;
  if (manifestHook?.event !== 'UserPromptSubmit' || isDebugHooksEnabled()) {
    if (sink) return sink.write(process.stderr, Buffer.from(message));
    try { process.stderr.write(message); } catch { /* protocol dest may already be closed */ }
  }
  return Promise.resolve();
}

function captureProcessStartIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) return null;
      const fields = stat.substring(closeParen + 2).split(' ');
      const startTime = parseInt(fields[19], 10);
      return isNaN(startTime) ? null : String(startTime);
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    try {
      // lstart carries no zone and is read in the local zone; run ps in UTC and parse the text as UTC, so the identity does not
      // change across DST transitions (a time in the repeated hour of a fall-back reads the same text twice).
      const { status, stdout } = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='],
        { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 2000, windowsHide: true });
      if (status !== 0) return null;
      const time = new Date(`${stdout.trim()} UTC`).getTime();
      return isNaN(time) ? null : `mac:${time}`;
    } catch {
      return null;
    }
  }
  return null;
}

function processIdentityMatches(pid, expectedIdentity) {
  if (!expectedIdentity) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return captureProcessStartIdentity(pid) === expectedIdentity;
}

function leaderPresence(pid, expectedIdentity) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error && error.code === 'ESRCH' ? 'absent' : 'unknown';
  }
  if (!expectedIdentity) return 'alive';
  return captureProcessStartIdentity(pid) === expectedIdentity ? 'alive' : 'mismatch';
}

function reapTree(child, childIdentity) {
  // Identity-safe reap: only signal a live PID we spawned, or a confirmed-dead
  // detached leader's leftover process group. A live identity mismatch is PID
  // reuse — fail closed. Unknown (EPERM/identity-read failure) also fail closed.
  if (!Number.isInteger(child.pid) || child.pid <= 0) return;
  const presence = leaderPresence(child.pid, childIdentity);
  if (presence === 'mismatch' || presence === 'unknown') return;
  if (presence === 'absent') {
    if (process.platform === 'win32') return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already empty */ }
    return;
  }
  if (process.platform === 'win32') {
    // Protocol stdout/stderr are owned by run.cjs pipes, so a descendant that
    // outlives this process cannot retain Claude Code's handles (#3920).
    // Do not spawnSync here: Node waits for the killer even after its timeout,
    // which can hold the runner past the declared host fuse. Fire-and-forget
    // taskkill with stdio ignored after protocol detach is the fail-open path.
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.unref();
    } catch {
      // best-effort; child.unref() still guarantees the runner exits
    }
    return;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      // best-effort; child.unref() still guarantees the runner exits
    }
  }
}

const RUNNER_TERMINATION_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
function resolveGenericChildCommand(targetPath, extraArgs, platform = process.platform) {
  return platform === 'win32'
    ? [__filename, '--generic-child-supervisor', targetPath, ...extraArgs]
    : [targetPath, ...extraArgs];
}

function resolveGenericChildStdio(platform = process.platform) {
  // stdin inherit: hook JSON payload from Claude Code.
  // stdout/stderr pipe: run.cjs owns the protocol handles so a descendant that
  // outlives the runner cannot keep Claude Code blocked on EOF (#3920).
  // ipc: Windows supervisor parent-death reap.
  return platform === 'win32'
    ? ['inherit', 'pipe', 'pipe', 'ipc']
    : ['inherit', 'pipe', 'pipe'];
}

function isClosedDestinationError(error) {
  const code = error && error.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END';
}


let processDestGuardsInstalled = false;
function ensureProcessDestGuards() {
  if (processDestGuardsInstalled) return;
  processDestGuardsInstalled = true;
  const guard = (error) => {
    if (isClosedDestinationError(error)) return;
    try {
      writeSync(2, `[run.cjs] protocol stream error: ${error.code || error.message}\n`);
    } catch { /* both destinations dead */ }
  };
  process.stdout.on('error', guard);
  process.stderr.on('error', guard);
}

function createProtocolSink(hooks = {}) {
  const destinations = {
    stdout: hooks.stdout || process.stdout,
    stderr: hooks.stderr || process.stderr,
  };
  const discarded = { stdout: false, stderr: false };
  const closedDest = { stdout: false, stderr: false };
  const bindings = { stdout: [], stderr: [] };
  const discardedSources = { stdout: [], stderr: [] };
  let installed = false;
  let pendingWrites = 0;
  let uninstallRequested = false;
  const onStdoutError = (error) => handleDestError('stdout', destinations.stdout, error);
  const onStderrError = (error) => handleDestError('stderr', destinations.stderr, error);

  function teardownChannel(name) {
    discarded[name] = true;
    const snapshot = bindings[name];
    bindings[name] = [];
    for (const binding of snapshot) {
      try { binding.source.unpipe(binding.tap); } catch { /* already unpiped */ }
      try { binding.tap.unpipe(binding.writer); } catch { /* already unpiped */ }
      try { binding.tap.destroy(); } catch { /* already destroyed */ }
      try { binding.writer.destroy(); } catch { /* already destroyed */ }
    }
    if (typeof hooks.beforeSourceDestroy === 'function') hooks.beforeSourceDestroy();
    for (const binding of snapshot) {
      try { binding.source.destroy(); } catch { /* already destroyed */ }
    }
  }

  function discardChannel(name) {
    discarded[name] = true;
    const snapshot = bindings[name];
    bindings[name] = [];
    for (const binding of snapshot) {
      try { binding.source.unpipe(binding.tap); } catch { /* already unpiped */ }
      try { binding.tap.unpipe(binding.writer); } catch { /* already unpiped */ }
      try { binding.tap.destroy(); } catch { /* already destroyed */ }
      try { binding.writer.destroy(); } catch { /* already destroyed */ }
      discardedSources[name].push(binding.source);
      try { binding.source.resume(); } catch { /* already flowing or destroyed */ }
    }
  }

  function destroyDiscardedSources() {
    for (const name of ['stdout', 'stderr']) {
      const sources = discardedSources[name];
      discardedSources[name] = [];
      for (const source of sources) {
        try { source.destroy(); } catch { /* already destroyed */ }
      }
    }
  }

  function handleDestError(name, dest, error) {
    if (discarded[name]) return;
    if (isClosedDestinationError(error)) closedDest[name] = true;
    // Close only the failed protocol channel first. Keep its child pipe
    // draining while the sibling channel remains available; reaping here can
    // race sibling bytes that the hook has not written yet.
    discardChannel(name);
    if (typeof hooks.onDestinationClose === 'function') hooks.onDestinationClose(name);
    if (!isClosedDestinationError(error) && name === 'stdout') {
      void write(process.stderr, Buffer.from(`[run.cjs] protocol stream error: ${error.code || error.message}\n`));
    }
  }

  function install() {
    ensureProcessDestGuards();
    if (installed) return;
    installed = true;
    destinations.stdout.on('error', onStdoutError);
    destinations.stderr.on('error', onStderrError);
  }

  function flushUninstall() {
    if (!uninstallRequested || pendingWrites > 0 || !installed) return;
    installed = false;
    destinations.stdout.removeListener('error', onStdoutError);
    destinations.stderr.removeListener('error', onStderrError);
    // Process-lifetime closed-dest guards remain so a late write callback
    // EPIPE after finish() cannot crash the runner.
  }

  function uninstall() {
    uninstallRequested = true;
    flushUninstall();
  }

  function abandonOutputs() {
    teardownChannel('stdout');
    teardownChannel('stderr');
    destroyDiscardedSources();
  }

  function closeDestinations() {
    for (const dest of [destinations.stdout, destinations.stderr]) {
      try { dest.destroy(); } catch { /* already closed */ }
    }
  }

  function write(dest, data) {
    install();
    const name = dest === destinations.stderr ? 'stderr' : 'stdout';
    if (discarded[name] || !dest || dest.destroyed || !dest.writable) return Promise.resolve();
    if (dest.writableNeedDrain) {
      discarded[name] = true;
      return Promise.resolve();
    }
    pendingWrites += 1;
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const completeWrite = (error) => {
        if (writeCompleted) {
          if (error) handleDestError(name, dest, error);
          return;
        }
        writeCompleted = true;
        pendingWrites = Math.max(0, pendingWrites - 1);
        if (error) handleDestError(name, dest, error);
        clearTimeout(timer);
        done();
        flushUninstall();
      };
      let writeCompleted = false;
      const timer = setTimeout(done, PROTOCOL_STDIO_SETTLE_MS);
      try {
        const ok = dest.write(data, (error) => completeWrite(error));
        if (!ok) completeWrite();
      } catch (error) {
        completeWrite(error);
      }
    });
  }

  function attachChild(child) {
    install();
    const bind = (source, dest, name) => {
      if (!source) return;
      const tap = new PassThrough();
      const binding = {
        source,
        tap,
        dest,
        writer: null,
        completed: false,
        lastProgressAt: Date.now(),
      };
      const writer = new Writable({
        write(chunk, _encoding, callback) {
          let offset = 0;
          const writeNext = () => {
            if (discarded[name] || !dest || dest.destroyed || !dest.writable) {
              callback();
              return;
            }
            if (offset >= chunk.length) {
              callback();
              return;
            }
            const end = Math.min(offset + 1024, chunk.length);
            const slice = chunk.subarray(offset, end);
            offset = end;
            try {
              dest.write(slice, (error) => {
                if (error) {
                  handleDestError(name, dest, error);
                  callback();
                  return;
                }
                binding.lastProgressAt = Date.now();
                writeNext();
              });
            } catch (error) {
              handleDestError(name, dest, error);
              callback();
            }
          };
          writeNext();
        },
      });
      binding.writer = writer;
      bindings[name].push(binding);
      source.on('data', () => { binding.lastProgressAt = Date.now(); });
      source.pipe(tap);
      tap.pipe(writer);
      tap.on('error', (error) => handleDestError(name, dest, error));
      writer.on('finish', () => { binding.completed = true; });
      writer.on('error', (error) => handleDestError(name, dest, error));
    };
    bind(child.stdout, destinations.stdout, 'stdout');
    bind(child.stderr, destinations.stderr, 'stderr');
  }

  function settleOutputs(timeoutMs, idleMs = PROTOCOL_SOURCE_IDLE_MS, reapIdleSources = true) {
    const active = [...bindings.stdout, ...bindings.stderr];
    if (active.length === 0) return Promise.resolve(true);
    const deadline = Date.now() + Math.max(1, timeoutMs);
    return new Promise(resolve => {
      let settled = false;
      const finish = (complete) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        resolve(complete);
      };
      const inspect = () => {
        if (Date.now() >= deadline) {
          abandonOutputs();
          finish(false);
          return;
        }
        if (active.every(binding => (binding.completed && !binding.dest.writableNeedDrain) || binding.writer.destroyed)) {
          finish(true);
          return;
        }
        if (!reapIdleSources) return;
        const now = Date.now();
        for (const binding of active) {
          if (binding.completed || binding.writer.destroyed) continue;
          if (now - binding.lastProgressAt < idleMs) continue;
          const sourceEnded = binding.source.readableEnded || binding.source.destroyed;
          const bufferedBytes = binding.source.readableLength + binding.tap.readableLength +
            binding.writer.writableLength + (binding.dest.writableLength || 0);
          // An open source with an empty pipeline after the leader exited is a
          // leaked descendant handle. Buffered bytes, by contrast, are valid
          // protocol output and retain the remaining declared hook budget.
          if (!sourceEnded && bufferedBytes === 0) {
            teardownChannel(binding.dest === process.stderr ? 'stderr' : 'stdout');
          }
        }
      };
      const timer = setInterval(inspect, Math.max(5, Math.floor(idleMs / 4)));
      inspect();
    });
  }

  return {
    install,
    uninstall,
    write,
    attachChild,
    settleOutputs,
    abandonOutputs,
    closeDestinations,
    hasClosedDestination: () => closedDest.stdout || closedDest.stderr,
  };
}

function detachProtocolStdio(child) {
  if (!child) return;
  for (const [stream, dest] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    if (!stream) continue;
    try { stream.unpipe(dest); } catch { /* already detached */ }
    try {
      if (typeof stream.pause === 'function') stream.pause();
      const destWritable = dest && !dest.destroyed && dest.writable && !dest.writableNeedDrain;
      if (typeof stream.read === 'function' && destWritable) {
        let chunk;
        while ((chunk = stream.read()) !== null) dest.write(chunk);
      }
    } catch { /* remaining buffered bytes are best-effort */ }
    try { stream.destroy(); } catch { /* already destroyed */ }
  }
}

function releaseGenericChild(child) {
  detachProtocolStdio(child);
  try {
    if (child.connected) child.disconnect();
  } catch {
    // The child may already have exited or closed its IPC channel.
  }
  try { child.unref(); } catch { /* handle already released */ }
}

// Node's compile cache for a hook: the Worker of a trusted hook and the child of a generic hook get NODE_COMPILE_CACHE, a private
// directory under the user's OMC home, so the modules a hook loads are compiled once per Node version. It is set only in the env of
// that Worker or child, never in run.cjs's own process.env. Programs the hook starts inherit it (git and claude ignore it; a user's
// `node` script uses it). A value the user set, NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE, is kept as it is. Node 20 ignores
// the variable. Node creates the directory itself; when it cannot, the hook runs without a cache and nothing is printed.
// Under the integrity check (warn or enforce) the cache is off for the hook even when the user set NODE_COMPILE_CACHE: the check reads
// and hashes the source, while Node would run compiled code from the cache, which the check does not cover.
function hookCompileCacheEnv(env = process.env) {
  if (hookIntegrityMode(env) !== null) return { NODE_DISABLE_COMPILE_CACHE: '1' };
  if ('NODE_COMPILE_CACHE' in env || 'NODE_DISABLE_COMPILE_CACHE' in env) return {};
  const { homedir } = require('os');
  return { NODE_COMPILE_CACHE: join(homedir(), '.omc', 'compile-cache') };
}

function superviseGenericChild(targetPath, extraArgs) {
  let terminal = false;
  const child = spawn(process.execPath, [targetPath, ...extraArgs], {
    stdio: 'inherit',
    env: {
      ...process.env,
      OMC_SESSION_OWNER_PID: process.env.OMC_SESSION_OWNER_PID || String(process.ppid),
    },
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const childIdentity = child.pid ? captureProcessStartIdentity(child.pid) : null;
  const finish = (status) => {
    if (terminal) return;
    terminal = true;
    process.exitCode = status;
    if (process.connected) process.disconnect();
  };

  // The supervisor is a detached Windows child of run.cjs. Its IPC channel is
  // closed by the OS even when run.cjs is externally terminated without JS
  // cleanup, so it can reap only the hook tree that it created.
  process.once('disconnect', () => {
    if (terminal) return;
    terminal = true;
    reapTree(child, childIdentity);
    try { child.unref(); } catch { /* handle already released */ }
  });
  child.once('exit', code => finish(typeof code === 'number' ? code : 0));
  child.once('error', () => finish(0));
}

function runGenericChild(targetPath, extraArgs, timeoutMs, manifestHook, options = {}) {
  let child;
  let childIdentity = null;
  let reaped = false;
  const reapOnce = () => {
    if (reaped || !child) return;
    reaped = true;
    reapTree(child, childIdentity);
  };
  let destinationClosed = false;
  let startClosedDestinationCleanup = () => {};
  const sink = createProtocolSink({
    stdout: options.stdout,
    stderr: options.stderr,
    beforeSourceDestroy: reapOnce,
    onDestinationClose: () => {
      destinationClosed = true;
      startClosedDestinationCleanup();
    },
  });
  sink.install();
  return new Promise(resolve => {
    const protocolDeadline = Date.now() + timeoutMs;
    let terminal = false;
    let settling = false;
    let timer;
    let closeCleanupStarted = false;
    let closeCleanupTimer;
    const closeGraceMs = Math.min(timeoutMs, WINDOWS_GENERIC_STARTUP_MS + PROTOCOL_STDIO_SETTLE_MS);
    let detachHandlers = () => {};
    const finish = (status) => {
      if (closeCleanupTimer) {
        clearTimeout(closeCleanupTimer);
        closeCleanupTimer = undefined;
      }
      sink.uninstall();
      resolve(status);
    };
    const finishClosedDestination = () => {
      if (terminal) return;
      terminal = true;
      settling = false;
      if (closeCleanupTimer) {
        clearTimeout(closeCleanupTimer);
        closeCleanupTimer = undefined;
      }
      detachHandlers();
      reapOnce();
      sink.abandonOutputs();
      detachProtocolStdio(child);
      releaseGenericChild(child);
      finish(0);
    };
    startClosedDestinationCleanup = () => {
      if (closeCleanupStarted || terminal) return;
      closeCleanupStarted = true;
      closeCleanupTimer = setTimeout(finishClosedDestination, closeGraceMs);
      if (settling) return;
      settling = true;
      // Do not apply the leaked-descendant idle heuristic while the leader may
      // still be cold-starting. The close timer provides the bounded fallback;
      // normal post-exit settling retains the 80ms orphan detection.
      void sink.settleOutputs(closeGraceMs, PROTOCOL_SOURCE_IDLE_MS, false).then(() => {
        settling = false;
        finishClosedDestination();
      });
    };
    child = spawn(process.execPath, resolveGenericChildCommand(targetPath, extraArgs), {
      stdio: resolveGenericChildStdio(),
      env: {
        ...process.env,
        OMC_SESSION_OWNER_PID: process.env.OMC_SESSION_OWNER_PID || String(process.ppid),
        // Internal, not a user setting: the process that started this runner, for the SessionStart host reader (session-recover.mjs).
        OMC_HOOK_RUNNER_PARENT_PID: String(process.ppid),
        ...hookCompileCacheEnv(),
      },
      windowsHide: true,
      detached: true,
    });
    sink.attachChild(child);
    let stderrTail = Buffer.alloc(0);
    if (process.env.OMC_CRASH_LOG === '1') {
      child.stderr?.on('data', (chunk) => { stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-4096); });
    }
    childIdentity = child.pid ? captureProcessStartIdentity(child.pid) : null;

    // The generic child is detached into its own process group (POSIX). If the
    // runner is terminated or cancelled BEFORE the inner timer fires (outer
    // hooks.json timeout, Ctrl-C, parent kill), reap the tree so the detached
    // hook cannot be orphaned — the exact failure class #3493 must not leave open.
    detachHandlers = () => {
      clearTimeout(timer);
      for (const signal of RUNNER_TERMINATION_SIGNALS) process.off(signal, onRunnerSignal);
      process.off('exit', onRunnerExit);
    };
    function onRunnerSignal() {
      if (terminal && !settling) return;
      terminal = true;
      settling = false;
      detachHandlers();
      reapOnce();
      sink.abandonOutputs();
      detachProtocolStdio(child);
      sink.uninstall();
      process.exit(0);
    }
    function onRunnerExit() {
      if (terminal && !settling) return;
      terminal = true;
      settling = false;
      reapOnce();
      sink.abandonOutputs();
      detachProtocolStdio(child);
    }

    timer = setTimeout(() => {
      if (terminal) return;
      terminal = true;
      detachHandlers();
      reapOnce();
      void writeTimeoutDiagnostic(targetPath, manifestHook, timeoutMs, sink).finally(() => {
        sink.abandonOutputs();
        detachProtocolStdio(child);
        releaseGenericChild(child);
        if (require.main === module) {
          sink.closeDestinations();
        }
        finish(0);
      });
    }, timeoutMs);

    child.once('exit', (code, signal) => {
      if (terminal) return;
      if (destinationClosed) return;
      settling = true;
      clearTimeout(timer);
      // Drain then close even on a clean hook exit. A detached descendant that
      // inherited the child's stdout/stderr keeps the pipe readableEnded=false;
      // leaving the forwarders attached would pin process.stdout and wedge EOF
      // (#3920 success-path hang, outer harness timeout 124).
      const remainingProtocolMs = Math.max(1, protocolDeadline - Date.now());
      void sink.settleOutputs(remainingProtocolMs).then((complete) => {
        settling = false;
        if (terminal) return;
        if (destinationClosed) {
          finishClosedDestination();
          return;
        }
        detachHandlers();
        reapOnce();
        if (!complete && require.main === module) {
          sink.closeDestinations();
          releaseGenericChild(child);
          return process.exit(1);
        }
        releaseGenericChild(child);
        const childStatus = typeof code === 'number' ? code : 0;
        if (complete && !sink.hasClosedDestination()) {
          recordExitNonzero(targetPath, typeof code === 'number' ? code : null, null, stderrTail.toString('utf8'), signal);
        }
        finish(complete ? (sink.hasClosedDestination() ? 0 : childStatus) : 1);
      });
    });
    child.once('error', () => {
      if (terminal) return;
      terminal = true;
      detachHandlers();
      detachProtocolStdio(child);
      finish(0);
    });

    for (const signal of RUNNER_TERMINATION_SIGNALS) process.on(signal, onRunnerSignal);
    process.on('exit', onRunnerExit);
  });
}

// A Worker created with `stdin: true` owns a stdio MessagePort that stays
// referenced until its stdin reaches EOF, and the parent cannot release it from
// the outside: ending or destroying `worker.stdin` leaves the worker-side
// readable open, so the worker never exits. A hook that returns before touching
// stdin — every `OMC_SKIP_HOOKS` / `DISABLE_OMC=1` early return — therefore
// idled until the manifest budget expired and was reported as a bogus timeout
// while the payload sat unread (#4086).
//
// This bootstrap runs the hook unchanged and, once its module evaluation has
// settled, resumes stdin only when the hook provably never looked at it: not
// flowing and no reader attached. Resuming drains the already-delivered payload
// to EOF, which releases the port; destroying the stream instead would break
// the EOF path and pin the worker forever. A hook that does read stdin attaches
// its listeners synchronously inside `main()` before its first await, so it is
// always observed as a consumer and keeps the untouched behaviour. Only
// 'data'/'readable' count as a reader: Node attaches its own internal 'end'
// listener to a worker stdin.
//
// `process.argv[1]` is restored to the hook path so entry guards of the form
// `import.meta.url === pathToFileURL(process.argv[1]).href` still fire.
//
// A hook that gives up on stdin under its own deadline (the readSessionEndFrame
// 25ms/100ms deadlines and the readStdin timeout destroy the stream without
// EOF) cannot release the worker stdio MessagePort: destroying the worker-side
// stream leaves the port referenced, so the thread idled until the runner
// budget expired, the hook's protocol output was discarded, and a bogus
// timeout was reported. Once the stream is destroyed the hook has provably
// given up on stdin; unreferencing the port then hands the thread's lifetime
// back to the hook itself and the worker exits naturally, with its own output
// and exit code, as soon as the hook finishes. The poll is unref'd so it
// never extends the worker's lifetime on its own.
const WORKER_STDIN_BOOTSTRAP = `
const { workerData, MessagePort } = require('node:worker_threads');
const { fileURLToPath } = require('node:url');
const targetUrl = workerData.omcWorkerTarget;
process.argv[1] = fileURLToPath(targetUrl);
function drainUnreadStdin() {
  const stdin = process.stdin;
  if (!stdin || stdin.destroyed || stdin.readableEnded) return;
  if (stdin.readableFlowing === true) return;
  if (stdin.listenerCount('data') > 0 || stdin.listenerCount('readable') > 0) return;
  try { stdin.resume(); } catch { /* already closed */ }
}
function unrefGivenUpStdinPort() {
  const stdin = process.stdin;
  if (!stdin || stdin.readableEnded) return true;
  if (!stdin.destroyed) return false;
  // Node internals, not public API: found under a symbol on process.stdin.
  // Verified on Node 20.19.2, 20.20.2 and 22.18. If a future Node moves it,
  // portSymbol is undefined and the port stays referenced: no crash, but the
  // worker waits for the runner budget to expire, as before the fix.
  const portSymbol = Object.getOwnPropertySymbols(stdin).find((s) => stdin[s] instanceof MessagePort);
  if (portSymbol) {
    try { stdin[portSymbol].unref(); } catch { /* already released */ }
  }
  return true;
}
const stdinPortPoll = setInterval(() => {
  if (unrefGivenUpStdinPort()) clearInterval(stdinPortPoll);
}, 10);
stdinPortPoll.unref();
import(targetUrl).then(
  () => { setImmediate(drainUnreadStdin); },
  (error) => {
    setImmediate(() => {
      drainUnreadStdin();
      throw error;
    });
  },
);
`;

/**
 * git-guardrails.mjs is a no-op when explicitly disabled (OMC_GIT_GUARDRAILS=0); skip
 * starting its worker entirely. Two cases still start it: a team worker under the PR flow
 * (OMC_TEAM_PR_FLOW=1 with OMC_TEAM_WORKER set), whose enforcement applies whatever
 * OMC_GIT_GUARDRAILS says, and the shared checkout guard (OMC_SHARED_CHECKOUT_GUARD=1),
 * which is independent of OMC_GIT_GUARDRAILS and refuses branch changes on its own.
 * Returns 0 to exit, or null to run the worker.
 */
function gitGuardrailsPreCheck() {
  if (process.env.OMC_TEAM_PR_FLOW === '1' && process.env.OMC_TEAM_WORKER) return null;
  if (process.env.OMC_SHARED_CHECKOUT_GUARD === '1') return null;
  if (process.env.OMC_GIT_GUARDRAILS === '0') return 0;
  return null;
}

// DISABLE_OMC=1|true turns off every hook started through run.cjs. Two hooks
// keep running: git-guardrails has its own switch (OMC_GIT_GUARDRAILS), and the
// two hooks that release agent pool reservations still run under DISABLE_OMC
// while OMC_JEV_POOL=1 (their own skip guards then skip everything but the release).
// Returns 0 to exit without starting the hook, or null to run it.
const JEV_POOL_RELEASE_HOOKS = new Set(['subagent-tracker.mjs', 'post-tool-use-failure.mjs']);
// The account notice prints only inside an account session. Outside one (OMC_ACCOUNTS_STATE_DIR unset or blank) it exits here, so the notice's own node process does not start.
// The runner's node process has already started for these hooks in every session: that process is the cost the registration in hooks/hooks.json adds for every user.
function accountsNoticePreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'accounts-notice.mjs') return null;
  return String(env.OMC_ACCOUNTS_STATE_DIR ?? '').trim() === '' ? 0 : null;
}

// The delivery check does nothing while OMC_DELIVERY_CHECK_COMMAND is unset (the hook reads it first): it exits here, before its own node process starts.
function deliveryCheckPreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'delivery-check-hook.mjs') return null;
  return env.OMC_DELIVERY_CHECK_COMMAND ? null : 0;
}

// hooks/hooks.json registers vision-bridge.mjs for every Read. Without OMC_VISION_BRIDGE=1 the runner ends here, so no child starts.
function visionBridgePreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'vision-bridge.mjs') return null;
  return env.OMC_VISION_BRIDGE === '1' ? null : 0;
}

// code-simplifier.mjs does nothing unless the global config sets codeSimplifier.enabled. With the switch off its main only answers
// { continue: true } (its stdin read and state-root probe write nothing), so run.cjs writes that same line and starts no child.
// The paths match readGlobalOmcConfig in scripts/lib/global-omc-config.mjs; that module is ESM and cannot be required here (sync decision).
const CONTINUE_LINE = `${JSON.stringify({ continue: true })}\n`;
function getGlobalOmcConfigCandidates(env = process.env) {
  const { homedir } = require('os');
  const explicitRoot = String(env.OMC_HOME ?? '').trim();
  const home = process.platform === 'win32' ? env.USERPROFILE || env.HOME || homedir() : env.HOME || homedir();
  const legacy = join(home, '.omc', 'config.json');
  if (explicitRoot) return [join(explicitRoot, 'config.json')];
  if (process.platform === 'win32' || process.platform === 'darwin') return [legacy];
  return [...new Set([join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'omc', 'config.json'), legacy])];
}

function readGlobalOmcConfigSync(env = process.env) {
  const configPath = getGlobalOmcConfigCandidates(env).find((candidate) => existsSync(candidate));
  if (configPath === undefined) return null;
  try {
    return JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch {
    return null;
  }
}

function codeSimplifierPreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'code-simplifier.mjs') return null;
  return readGlobalOmcConfigSync(env)?.codeSimplifier?.enabled === true ? null : 0;
}

// budget-guard.mjs keeps the usage ledger and enforces OMC_RUN_BUDGET_TOKENS. Returns 0 to exit without starting it, or null to run it:
// - OMC_STOP_PRIMARY=1: it runs; it answers continue first (yieldToDispatcher) and the dispatcher starts it again as a child.
// - OMC_BUDGET_ENFORCE=off: it exits at once (its own first check, before it reads stdin).
// - persistent-mode or stop-continuation in OMC_SKIP_HOOKS: persistent-mode does not run, so budget-guard keeps the ledger.
// - a finite positive OMC_RUN_BUDGET_TOKENS: it enforces the limit.
// Otherwise it exits here, and persistent-mode.mjs keeps the ledger instead (see the scan there).
function budgetGuardPreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'budget-guard.mjs') return null;
  if (env.OMC_STOP_PRIMARY === '1') return null;
  if (env.OMC_BUDGET_ENFORCE === 'off') return 0;
  const skipHooks = String(env.OMC_SKIP_HOOKS ?? '').split(',').map((hook) => hook.trim());
  if (skipHooks.includes('persistent-mode') || skipHooks.includes('stop-continuation')) return null;
  const budget = Number(env.OMC_RUN_BUDGET_TOKENS);
  return Number.isFinite(budget) && budget > 0 ? null : 0;
}

function disableOmcPreCheck(targetPath, env = process.env) {
  if (env.DISABLE_OMC !== '1' && env.DISABLE_OMC !== 'true') return null;
  const name = basename(targetPath);
  if (name === 'git-guardrails.mjs') return null;
  if (JEV_POOL_RELEASE_HOOKS.has(name) && String(env.OMC_JEV_POOL ?? '').trim() === '1') return null;
  return 0;
}

// post-tool-grep-context.mjs is off unless OMC_GREP_CONTEXT=1. Returns 0 to exit without starting it, or null to run it.
// The Stop hook pr-watch-wake.mjs is registered for every Stop, and it reads OMC_PR_WATCH and OMC_EVENT_WATCH only after its own
// process starts. With both switches off (anything but exactly 1) no child process is started for it.
function prWatchWakePreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'pr-watch-wake.mjs') return null;
  return env.OMC_PR_WATCH === '1' || env.OMC_EVENT_WATCH === '1' ? null : 0;
}

// The hook is registered for every Bash and Grep call, so with the switch off no child process is started for it.
function grepContextPreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'post-tool-grep-context.mjs') return null;
  return String(env.OMC_GREP_CONTEXT ?? '').trim() === '1' ? null : 0;
}

// channel-stream-hook.mjs does nothing unless OMC_CHANNEL_STREAM is set (the same test the script makes). Returns 0 to exit
// without starting it, or null to run it. It is registered for StopFailure and Interrupt, so with the switch off only
// run.cjs itself starts, not the script. The check reads the script path only, so it applies to both events alike.
function channelStreamPreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'channel-stream-hook.mjs') return null;
  return env.OMC_CHANNEL_STREAM ? null : 0;
}

// stop-failure-record.mjs runs when OMC_JEV_STOP_FAILURE is 1 (the same test the script makes), or when a team worker reports its
// provider error: OMC_TEAM_WORKER is set and OMC_TEAM_WORKER_REPORTS is exactly 1 (scripts/lib/team-worker-reports.mjs). Returns 0 to
// exit without starting it, or null to run it. It is registered for StopFailure, so with both off only run.cjs itself starts.
function stopFailureRecordPreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'stop-failure-record.mjs') return null;
  if (String(env.OMC_JEV_STOP_FAILURE ?? '').trim() === '1') return null;
  if (String(env.OMC_TEAM_WORKER ?? '') !== '' && env.OMC_TEAM_WORKER_REPORTS === '1') return null;
  return 0;
}

// The Claude Code configuration directory as getClaudeConfigDir() in src/utils/config-dir.ts reads it: CLAUDE_CONFIG_DIR, then
// OMC_CLAUDE_CONFIG_DIR (a blank value counts as unset), with ~ and ~/ expanded to the home directory, else ~/.claude.
// run.cjs loads no build output, so the rule is repeated here; keep the two in step.
function claudeConfigDirOf(env) {
  const configured = String(env.CLAUDE_CONFIG_DIR ?? '').trim() || String(env.OMC_CLAUDE_CONFIG_DIR ?? '').trim();
  if (!configured) return join(userHomeDir(env), '.claude');
  if (configured === '~') return userHomeDir(env);
  if (configured.startsWith('~/') || configured.startsWith('~\\')) return join(userHomeDir(env), configured.slice(2));
  return configured;
}

// Whether notify() would send turn-failed for these variables: the sections and the hook-file rule of sessionStopSwitchedOn
// (scripts/persistent-mode.mjs), with events['turn-failed'] in place of session-stop. A missing or unreadable file counts as off.
function turnFailedEntryOn(env) {
  const { readFileSync } = require('fs');
  const readJson = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return undefined;
    }
  };
  const configDir = claudeConfigDirOf(env);
  const config = readJson(join(configDir, '.omc-config.json'));
  const profiles = config?.notificationProfiles;
  const profileName = String(env.OMC_NOTIFY_PROFILE ?? '').trim();
  let candidates;
  if (profileName) {
    candidates = [profiles?.[profileName] || config?.notifications];
  } else {
    candidates = [config?.notifications];
    const active = String(env.OMC_PRESENCE_PROFILE_ACTIVE ?? '').trim();
    const away = String(env.OMC_PRESENCE_PROFILE_AWAY ?? '').trim();
    if (active && away) candidates.push(profiles?.[active], profiles?.[away]);
  }
  const enabled = candidates.filter((section) => section?.enabled === true);
  if (enabled.length === 0) return false;
  const hook = readJson(env.OMC_HOOK_CONFIG || join(configDir, 'omc_config.hook.json'));
  const hookValue = hook?.enabled ? hook?.events?.['turn-failed']?.enabled : undefined;
  return enabled.some((section) => (typeof hookValue === 'boolean' ? hookValue : section.events?.['turn-failed']?.enabled) === true);
}

// turn-failed-notify.mjs (StopFailure) sends the alert only when OMC_NOTIFY is not 0, the session is not an account worker, a chat
// switch is 1 and events.turn-failed is enabled. The switch is read from the environment with OMC_WORKER_ALERT_ENV applied
// (scripts/lib/worker-alert-env.cjs: a team worker's chat settings). Returns 0 to exit without starting it, or null to run it.
// Without a switch, or without the entry, only run.cjs itself starts. turn-failed-notify.mjs calls this function too (through
// require), so a direct run is gated the same way.
function turnFailedPreCheck(targetPath, env = process.env) {
  if (basename(targetPath) !== 'turn-failed-notify.mjs') return null;
  const { CHAT_SWITCHES, withWorkerAlertEnv } = require('./lib/worker-alert-env.cjs');
  const alertEnv = withWorkerAlertEnv(env);
  if (alertEnv.OMC_NOTIFY === '0') return 0;
  if (String(alertEnv.OMC_ACCOUNTS_WORKER_ID ?? '').trim() !== '') return 0;
  if (!CHAT_SWITCHES.some((name) => alertEnv[name] === '1')) return 0;
  return turnFailedEntryOn(alertEnv) ? null : 0;
}

// The memory hooks are registered on every prompt, compaction and stop. With their switch off they exit here, before
// node starts the script: memory-recall.mjs runs unless memorySwitch('recall') is off, memory-capture.mjs when
// memorySwitch('capture') is on, memory-utility-posttool.mjs (after tool calls) for OMC_MEMORY_UTILITY=1.
// The switch module is loaded here, not at startup, so the other hooks do not depend on it.
function memoryHookPreCheck(targetPath, env = process.env) {
  const name = basename(targetPath);
  if (name === 'memory-recall.mjs') return require('./lib/memory-switch.cjs').memorySwitch('recall', env) === 'off' ? 0 : null;
  if (name === 'memory-capture.mjs') return require('./lib/memory-switch.cjs').memorySwitch('capture', env) ? null : 0;
  if (name === 'memory-utility-posttool.mjs') return env.OMC_MEMORY_UTILITY === '1' ? null : 0;
  return null;
}

// observation-capture.mjs and memory-bridge-pretool.mjs are off unless OMC_OBSERVATIONS=1; observation-capture.mjs also runs for
// the remote spool (OMC_MEMORY_REMOTE_INGEST=1). They are registered for every tool call, so with the switches off run.cjs exits
// here and starts no child for them. Returns 0 to exit, or null to run the hook.
const OBSERVATION_HOOKS = new Set(['observation-capture.mjs', 'memory-bridge-pretool.mjs']);
function observationsPreCheck(targetPath, env = process.env) {
  const name = basename(targetPath);
  if (!OBSERVATION_HOOKS.has(name)) return null;
  if (name === 'observation-capture.mjs' && String(env.OMC_MEMORY_REMOTE_INGEST ?? '').trim() === '1') return null;
  return String(env.OMC_OBSERVATIONS ?? '').trim() === '1' ? null : 0;
}

// check-queue-hook.mjs waits for a check-queue slot only with OMC_CHECK_QUEUE=1, outside CI, off Windows and not under a command that holds
// a slot (the same tests the script makes).
// Returns 0 to exit without starting it, or null to run it.
function checkQueuePreCheck(targetPath, env = process.env, platform = process.platform) {
  if (basename(targetPath) !== 'check-queue-hook.mjs') return null;
  const enabled = env.OMC_CHECK_QUEUE === '1' && env.OMC_CHECK_QUEUE_HELD !== '1' && (env.CI ?? '') === '' && platform !== 'win32';
  return enabled ? null : 0;
}

// The home directory as userHomeDir in scripts/lib/global-state-root.mjs reads it: USERPROFILE, then HOME, on Windows; HOME elsewhere.
function userHomeDir(env) {
  const { homedir } = require('os');
  if (process.platform === 'win32') return env.USERPROFILE || env.HOME || homedir();
  return env.HOME || homedir();
}

// The check-queue directory: getGlobalOmcStateRoot() in scripts/lib/global-state-root.mjs, computed here so run.cjs loads no ESM module.
function checkQueueDir(env = process.env) {
  const { homedir } = require('os');
  const explicitRoot = String(env.OMC_HOME ?? '').trim();
  if (explicitRoot) return join(explicitRoot, 'state', 'check-queue');
  if (process.platform === 'win32' || process.platform === 'darwin') return join(userHomeDir(env), '.omc', 'state', 'check-queue');
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'omc', 'check-queue');
}

// Whether the background limit may be set: OMC_MAX_BACKGROUND_TASKS is not blank, or the project or user config file names
// maxBackgroundTasks. The limit rule is the one of backgroundTaskLimit in scripts/lib/background-limit.mjs; run.cjs loads no ESM module,
// so it only names the key, and the script reads the limit exactly. The project file is read from CLAUDE_PROJECT_DIR and the process
// directory, as the script reads it when the payload names no other directory.
function backgroundLimitNamedOf(env = process.env) {
  if (String(env.OMC_MAX_BACKGROUND_TASKS ?? '').trim() !== '') return true;
  const { homedir } = require('os');
  const { readFileSync } = require('fs');
  const configDir = process.platform === 'win32'
    ? env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const files = [env.CLAUDE_PROJECT_DIR, process.cwd()].filter(Boolean).map((dir) => join(dir, '.claude', 'omc.jsonc'));
  files.push(join(configDir, 'claude-omc', 'config.jsonc'));
  return files.some((file) => {
    try {
      return readFileSync(file, 'utf8').includes('maxBackgroundTasks');
    } catch {
      return false;
    }
  });
}

// check-queue-release.mjs frees tool tickets only when the queue holds a tool ticket file (tool-*.json). Without one it exits here, except
// for the PermissionDenied entry (its argument names the event, see hooks/hooks.json) while the background limit may be set: the script
// then drops the reservation of the denied call (scripts/lib/background-limit.mjs), and it exits at once when there is none.
// Returns 0 to exit without starting it, or null to run it.
function checkQueueReleasePreCheck(targetPath, env = process.env, extraArgs = []) {
  if (basename(targetPath) !== 'check-queue-release.mjs') return null;
  if (extraArgs[0] === 'PermissionDenied' && backgroundLimitNamedOf(env)) return null;
  const { readdirSync } = require('fs');
  try {
    return readdirSync(checkQueueDir(env)).some((name) => name.startsWith('tool-')) ? null : 0;
  } catch {
    return 0;
  }
}

async function runWorker(targetPath, manifestHook, timeoutMs) {
  let worker;
  let terminal = false;
  let timer;
  let discardOutput = false;
  const stdout = [];
  const stderr = [];
  const sink = createProtocolSink();
  // The head of the payload piped to the worker is kept only when the crash journal is on, to name the session of a crash row.
  const payloadHead = [];
  let payloadBytes = 0;
  const tapPayload = chunk => {
    if (payloadBytes >= PAYLOAD_TAP_BYTES) return;
    payloadHead.push(chunk);
    payloadBytes += chunk.length;
  };
  const payloadSession = () => sessionIdOf(Buffer.concat(payloadHead).toString('utf8'));
  hookTimingSession = payloadSession;
  sink.install();

  const cleanupInput = () => {
    if (!worker) return;
    process.stdin.unpipe(worker.stdin);
    process.stdin.off('data', tapPayload);
    worker.stdin.destroy();
  };
  const waitForOutputEnd = stream => stream.readableEnded
    ? Promise.resolve()
    : new Promise(resolve => stream.once('end', resolve));
  const forwardBuffers = async (workerError) => {
    if (stdout.length) await sink.write(process.stdout, Buffer.concat(stdout));
    if (stderr.length) await sink.write(process.stderr, Buffer.concat(stderr));
    if (workerError) {
      const diagnostic = workerError.stack || workerError.message || String(workerError);
      await sink.write(process.stderr, Buffer.from(`${diagnostic}\n`));
    }
  };
  const waitForWorkerOutput = () => Promise.all([
    waitForOutputEnd(worker.stdout),
    waitForOutputEnd(worker.stderr),
  ]);

  try {
    return await new Promise((resolve) => {
      const finish = async (status, workerError) => {
        if (terminal) return;
        terminal = true;
        if (process.env.OMC_CRASH_LOG === '1') recordExitNonzero(targetPath, status, workerError, Buffer.concat(stderr).subarray(-4096).toString('utf8'), undefined, payloadSession());
        clearTimeout(timer);
        cleanupInput();
        if (worker) await waitForWorkerOutput();
        await forwardBuffers(workerError);
        sink.uninstall();
        resolve(status);
      };

      const deadlineAt = Date.now() + timeoutMs;
      timer = setTimeout(async () => {
        if (terminal) return;
        discardOutput = true;
        terminal = true;
        cleanupInput();
        try {
          await worker.terminate();
        } catch {
          // Termination is best-effort; the hook must still fail open.
        }
        await writeTimeoutDiagnostic(targetPath, manifestHook, timeoutMs, sink, payloadSession());
        sink.uninstall();
        resolve(0);
      }, Math.max(0, deadlineAt - Date.now()));

      try {
        worker = new Worker(WORKER_STDIN_BOOTSTRAP, {
          eval: true,
          stdin: true,
          stdout: true,
          stderr: true,
          env: { ...process.env, OMC_HOOK_DEADLINE_MS: String(deadlineAt), ...hookCompileCacheEnv() },
          workerData: { omcWorkerTarget: pathToFileURL(targetPath).href },
        });
        if (process.stdin.readableEnded) worker.stdin.end();
        else {
          if (process.env.OMC_CRASH_LOG === '1') process.stdin.on('data', tapPayload);
          else if (hookTimingSession && process.env.OMC_TRACE_EVENTS === '1') process.stdin.on('data', tapPayload);
          process.stdin.pipe(worker.stdin);
        }
        worker.stdout.on('data', chunk => { if (!discardOutput) stdout.push(chunk); });
        worker.stderr.on('data', chunk => { if (!discardOutput) stderr.push(chunk); });
        worker.once('error', error => {
          void finish(1, error);
        });
        worker.once('exit', code => {
          void finish(code ?? 0);
        });
      } catch (error) {
        void finish(1, error);
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

let hookTimingSession;

// Hook timing (opt-in): with OMC_HOOK_TIMING=1 (only the value 1) every hook run appends one row {ts, hook, ms} to hook-timing.jsonl
// in the Jev log directory (OMC_JEV_LOG_DIR, default ~/.omc/state/jev). The write is synchronous in the 'exit' handler, so it covers
// every way out that runs 'exit' handlers (worker, session end, generic child, timeout, process.exit, and on the generic path
// SIGTERM, SIGINT and SIGHUP, which that path handles). A process the OS kills (SIGKILL), and a SIGTERM, SIGINT or SIGHUP that reaches
// the worker or session-end path (no signal handler there), end without an 'exit' event and leave no row. ms is the uptime of the
// whole run.cjs process, node start included; hook is the script name plus its arguments (run.cjs does not read the hook event).
// A failed write is swallowed: nothing is printed and the exit code is never changed. Rotation follows OMC_JEV_LOG_MAX_MB like the
// other Jev logs (a canonical positive integer of MiB, otherwise off): a larger file is renamed to
// hook-timing-YYYYMMDD-HHmmss-<pid>.jsonl (UTC) before the append, and only the newest two renamed files are kept. Not called at all
// when the switch is off. With OMC_TRACE_EVENTS=1 the row also gets session (the payload session of a worker hook, when known), owner
// (process.ppid, the Claude Code process) and code (the exit code), so the rows can be joined with the Jev trace.
function startHookTiming(targetPath, args) {
  process.once('exit', code => {
    try {
      const ms = Math.round(process.uptime() * 1000);
      const hook = Array.from([basename(targetPath), ...args].join(' ').replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, 200).join(''); // 200 code points, never a lone surrogate
      const fs = require('fs');
      const { homedir } = require('os');
      const dir = process.env.OMC_JEV_LOG_DIR || join(homedir(), '.omc', 'state', 'jev');
      fs.mkdirSync(dir, { recursive: true });
      const file = join(dir, 'hook-timing.jsonl');
      const rawMb = process.env.OMC_JEV_LOG_MAX_MB;
      const maxMb = typeof rawMb === 'string' && /^[1-9]\d*$/.test(rawMb) ? Number(rawMb) : 0;
      if (Number.isSafeInteger(maxMb) && maxMb > 0 && maxMb <= Math.floor(Number.MAX_SAFE_INTEGER / 1048576)) {
        try {
          if (fs.statSync(file).size > maxMb * 1048576) {
            const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
            const rotated = join(dir, `hook-timing-${stamp}-${process.pid}.jsonl`);
            if (!existsSync(rotated)) fs.renameSync(file, rotated);
            const old = fs.readdirSync(dir).filter((f) => /^hook-timing-\d{8}-\d{6}-\d+\.jsonl$/.test(f)).sort().slice(0, -2);
            for (const f of old) fs.unlinkSync(join(dir, f));
          }
        } catch { /* no file yet, a lost rename race or a failed delete: append anyway */ }
      }
      const row = { ts: new Date().toISOString(), hook, ms };
      if (process.env.OMC_TRACE_EVENTS === '1') {
        const session = hookTimingSession?.();
        if (session) row.session = session;
        row.owner = process.ppid;
        row.code = code;
      }
      fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    } catch { /* fail-open: a timing row never changes the hook outcome */ }
  });
}

// Hook integrity (OMC_HOOK_INTEGRITY=warn|enforce): the target is compared with its baseline by scripts/lib/hook-integrity.mjs in a
// child process, since that module is ESM. `entryPath` is the hook path as invoked, with only its symbolic links in the directory
// resolved: a symbolic link to the script itself stays in the path, so the gate sees it as Tampered and does not follow it.
// Returns null when the hook runs. A tampered hook gives one of two outcomes: under warn a
// stderr line and the hook still runs; under enforce a PreToolUse hook is refused with a permission decision, and any other hook is
// skipped with a systemMessage. A failed check runs the hook (fail-open).
// The gate imports the checker (scripts/lib/hook-integrity.mjs) and every relative module it imports before it checks anything, so run.cjs
// compares that import closure with the baseline first. A symbolic link, a non-regular file or a changed file gives its plugin-relative path
// (Tampered); a missing baseline entry gives no verdict (NoBaseline). The source of each module is read, never run.
const CHECKER_REL = 'scripts/lib/hook-integrity.mjs';
// A relative module specifier in a static import, a re-export or a dynamic import.
const RELATIVE_SPECIFIER_RE = /\b(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"\n]+)['"]/g;

// The version of the plugin manifest, '' when it is missing or unreadable (the checker reads it the same way).
function manifestVersion(pluginRoot) {
  try {
    const manifest = JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
    return typeof manifest?.version === 'string' ? manifest.version : '';
  } catch {
    return '';
  }
}

function closureTampered(pluginRoot) {
  // The record is read here, in this process, at the path integrityStateDir and baselinePath give in scripts/lib/hook-integrity.mjs (the
  // store writes the same file): no state-root resolver, no child process.
  let record;
  try {
    const stateDir = process.env.OMC_STATE_DIR || join(require('os').homedir(), '.omc');
    const key = createHash('sha256').update(realpathSync(pluginRoot)).digest('hex').slice(0, 16);
    record = JSON.parse(readFileSync(join(stateDir, 'hook-integrity', `${key}.json`), 'utf8'));
  } catch {
    return null;
  }
  try {
    const version = manifestVersion(pluginRoot);
    if (version && record?.version !== version) return null;
    const expected = record?.files ?? {};
    if (typeof expected[CHECKER_REL] !== 'string') return null;
    const queue = [CHECKER_REL];
    const seen = new Set(queue);
    while (queue.length) {
      const rel = queue.shift();
      if (rel.startsWith('../')) return rel;
      const abs = join(pluginRoot, ...rel.split('/'));
      let file;
      try { file = lstatSync(abs); } catch {
        // A module the record names and that is gone is a violation. One it does not name fails its import, and the gate gives no verdict.
        if (typeof expected[rel] === 'string') return rel;
        continue;
      }
      if (!file.isFile()) return rel;
      const bytes = readFileSync(abs);
      if (typeof expected[rel] === 'string' && createHash('sha256').update(bytes).digest('hex') !== expected[rel]) return rel;
      for (const match of bytes.toString('utf8').matchAll(RELATIVE_SPECIFIER_RE)) {
        const next = path.relative(pluginRoot, join(dirname(abs), match[1])).split(path.sep).join('/');
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

// A hook script named in a shell command; the same rule as COMMAND_SCRIPT_RE in scripts/lib/hook-integrity.mjs.
const COMMAND_SCRIPT_RE = /"?\$\{CLAUDE_PLUGIN_ROOT\}"?\/(scripts\/[^\s"']+\.(?:mjs|cjs|js))(?=["'\s]|$)/g;

// The event of the hook in hooks.json that runs entryPath, or null (the listing hook-integrity.mjs reads).
function hookEventOf(pluginRoot, entryPath) {
  const rel = path.relative(pluginRoot, entryPath).split(path.sep).join('/');
  let hooks;
  try { hooks = JSON.parse(readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8')); } catch { return null; }
  for (const [event, groups] of Object.entries(hooks?.hooks ?? {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        for (const arg of Array.isArray(hook?.args) ? hook.args : []) {
          if (String(arg).endsWith(`/${rel}`)) return event;
        }
        for (const match of String(hook?.command ?? '').matchAll(COMMAND_SCRIPT_RE)) {
          if (match[1] === rel) return event;
        }
      }
    }
  }
  return null;
}

// The checker runs without the compile cache even when the user set one (this runs only under warn or enforce): it decides the integrity,
// and a cache entry is compiled code that the check does not read.
function gateVerdict(pluginRoot, entryPath) {
  const gate = spawnSync(process.execPath, [join(__dirname, 'lib', 'hook-integrity.mjs'), '--gate', pluginRoot, entryPath], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true,
    env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
  });
  if (gate.status !== 0) return null;
  try { return JSON.parse(gate.stdout); } catch { return null; }
}

// The mode of the hook integrity check: 'warn', 'enforce', or null for any other value (the same rule as hookIntegrityMode in
// scripts/lib/hook-integrity.mjs, which run.cjs cannot import: that module is ESM).
function hookIntegrityMode(env = process.env) {
  const value = String(env.OMC_HOOK_INTEGRITY ?? '').trim();
  return value === 'warn' || value === 'enforce' ? value : null;
}

function hookIntegrityOutcome(entryPath) {
  const mode = hookIntegrityMode();
  if (mode === null) return null;
  const pluginRoot = dirname(dirname(entryPath));
  const tampered = closureTampered(pluginRoot);
  const verdict = tampered
    ? { state: 'Tampered', tampered, event: hookEventOf(pluginRoot, entryPath) }
    : gateVerdict(pluginRoot, entryPath);
  if (verdict?.state !== 'Tampered') return null;
  const name = basename(entryPath);
  if (mode === 'warn') return { stderr: `[run.cjs] hook ${name} differs from its baseline (hook-integrity): ${verdict.tampered}\n` };
  if (verdict.event === 'PreToolUse') {
    return { stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `hook-integrity: ${name} refused (${verdict.tampered} differs from its baseline). The user must run omc hook-integrity verify in a terminal, then restore the file or run omc hook-integrity store` } })}\n` };
  }
  return { stdout: `${JSON.stringify({ continue: true, systemMessage: `hook-integrity: ${name} skipped (${verdict.tampered} differs from its baseline); run omc hook-integrity verify, then restore the file or run omc hook-integrity store` })}\n` };
}

if (require.main === module) {
  const hookTiming = process.env.OMC_HOOK_TIMING === '1' || process.env.OMC_TRACE_EVENTS === '1';
  ensureProcessDestGuards();
  const target = process.argv[2];
  if (target === '--generic-child-supervisor') {
    const supervisedTarget = process.argv[3];
    if (supervisedTarget) superviseGenericChild(supervisedTarget, process.argv.slice(4));
    else process.exitCode = 0;
  } else if (!target) {
    process.exit(0);
  } else if (disableOmcPreCheck(target) === 0 || grepContextPreCheck(target) === 0 || channelStreamPreCheck(target) === 0 || stopFailureRecordPreCheck(target) === 0 || accountsNoticePreCheck(target) === 0 || deliveryCheckPreCheck(target) === 0 || visionBridgePreCheck(target) === 0 || memoryHookPreCheck(target) === 0 || observationsPreCheck(target) === 0 || prWatchWakePreCheck(target) === 0 || budgetGuardPreCheck(target) === 0 || checkQueuePreCheck(target) === 0 || checkQueueReleasePreCheck(target, process.env, process.argv.slice(3)) === 0 || turnFailedPreCheck(target) === 0) {
    process.exitCode = 0;
  } else if (codeSimplifierPreCheck(target) === 0) {
    process.stdout.write(CONTINUE_LINE);
    process.exitCode = 0;
  } else {
    const resolution = resolveTarget(target);
    if (!resolution) {
      process.exitCode = 0;
    } else {
      const extraArgs = process.argv.slice(3);
      const integrity = hookIntegrityOutcome(resolution.entryPath);
      if (integrity?.stdout) {
        process.stdout.write(integrity.stdout);
        process.exitCode = 0;
        return;
      }
      if (integrity?.stderr) process.stderr.write(integrity.stderr);
      const workerManifestHook = resolveWorkerTarget(resolution, extraArgs);
      if (workerManifestHook) {
        // Pre-check for git-guardrails: exit immediately if guard is disabled
        if (basename(resolution.targetPath) === 'git-guardrails.mjs') {
          const preCheckResult = gitGuardrailsPreCheck();
          if (preCheckResult === 0) {
            process.exitCode = 0;
            return;
          }
        }
        if (hookTiming) startHookTiming(resolution.targetPath, extraArgs);
        const workerTimeoutMs = resolveTrustedWorkerTimeoutMs(resolution.targetPath, workerManifestHook);
        runWorker(resolution.targetPath, workerManifestHook, workerTimeoutMs).then(status => {
          process.exitCode = status;
        });
      } else {
        const sessionEndManifestHook = resolveTrustedSessionEndTarget(resolution, extraArgs);
        if (sessionEndManifestHook) {
          // Reserve half the manifest budget, with at least 1000ms for Node cold start
          // when the declared timeout permits it. Only tests may override this budget.
          const manifestTimeoutMs = resolveGenericTimeoutMs(sessionEndManifestHook);
          const MIN_SESSION_END_BUDGET_MS = 1000;
          const requestedTestTimeout = process.env.NODE_ENV === 'test'
            ? Number(process.env.OMC_SESSION_END_TEST_FOREGROUND_TIMEOUT_MS)
            : NaN;
          const budgetMs = Number.isFinite(requestedTestTimeout) && requestedTestTimeout > 0
            ? requestedTestTimeout
            : Math.max(MIN_SESSION_END_BUDGET_MS, Math.floor(manifestTimeoutMs * 0.5));
          const timeoutMs = Math.min(manifestTimeoutMs, budgetMs);
          if (hookTiming) startHookTiming(resolution.targetPath, extraArgs);
          runWorker(resolution.targetPath, sessionEndManifestHook, timeoutMs).then(status => {
            process.exitCode = status;
          });
        } else {
          const manifestHook = resolveHookTimeoutMs(resolution.targetPath, extraArgs);
          const timeoutMs = resolveGenericTimeoutMs(manifestHook);
          if (hookTiming) startHookTiming(resolution.targetPath, extraArgs);
          runGenericChild(resolution.targetPath, extraArgs, timeoutMs, manifestHook).then(status => {
            process.exitCode = status;
          });
        }
      }
    }
  }
}

module.exports = {
  resolveInnerTimeoutMs,
  resolveTrustedWorkerTimeoutMs,
  resolveWorkerTarget,
  resolveHookTimeoutMs,
  resolveGenericTimeoutMs,
  resolveTimeoutCushionMs,
  desiredTimeoutCushionMs,
  platformTimeoutCushionMs,
  runGenericChild,
  runWorker,
  resolveGenericChildCommand,
  resolveGenericChildStdio,
  disableOmcPreCheck,
  grepContextPreCheck,
  channelStreamPreCheck,
  stopFailureRecordPreCheck,
  accountsNoticePreCheck,
  deliveryCheckPreCheck,
  visionBridgePreCheck,
  memoryHookPreCheck,
  observationsPreCheck,
  prWatchWakePreCheck,
  budgetGuardPreCheck,
  codeSimplifierPreCheck,
  checkQueuePreCheck,
  checkQueueReleasePreCheck,
  turnFailedPreCheck,
  releaseGenericChild,
  isClosedDestinationError,
  DEFAULT_GENERIC_TIMEOUT_MS,
  TIMEOUT_CUSHION_MS,
  WINDOWS_TIMEOUT_CUSHION_MS,
  WINDOWS_REAP_TIMEOUT_MS,
  MIN_HOOK_INNER_MS,
  MIN_HOOK_INNER_FRACTION,
  WINDOWS_GENERIC_STARTUP_MS,
  NESTED_OPERATION_TIMEOUT_MS,
  NESTED_OPERATION_MARGIN_MS,
  NESTED_INNER_FLOOR_MS,
  MAX_DECLARED_GENERIC_TIMEOUT_MS,
  resolveTrustedSessionEndTarget,
};

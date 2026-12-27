import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { getRuntimeDir } from '../paths.js';
import { getBridgeSpawnOptions } from '../bridge-manager.js';

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

describe('Windows python_repl bridge parity (#5715)', () => {
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;

  afterEach(() => {
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    }
    if (originalLocalAppData === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = originalLocalAppData;
    }
    if (originalXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
    }
  });

  it('keeps the runtime directory in the shared temp dir on Windows', () => {
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
      writable: originalPlatformDescriptor?.writable ?? false,
      enumerable: originalPlatformDescriptor?.enumerable ?? true,
    });
    delete process.env.XDG_RUNTIME_DIR;
    process.env.LOCALAPPDATA = path.join(os.tmpdir(), 'omc-private-localappdata');

    expect(getRuntimeDir()).toBe(path.join(os.tmpdir(), 'omc', 'runtime'));
  });

  it('spawns the bridge non-detached and hidden on Windows, detached elsewhere', () => {
    expect(getBridgeSpawnOptions('win32')).toEqual({
      detached: false,
      windowsHide: true,
    });
    expect(getBridgeSpawnOptions('linux')).toEqual({
      detached: true,
      windowsHide: true,
    });
    expect(getBridgeSpawnOptions('darwin')).toEqual({
      detached: true,
      windowsHide: true,
    });
  });
});

function runBridgePythonRegressionScript(): Record<string, unknown> {
  const bridgePath = fileURLToPath(new URL('../gyoshu_bridge.py', import.meta.url));
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'omc-bridge-5715-'));
  const scriptPath = path.join(tmpDir, 'check.py');
  const script = [
    'import importlib.util, json, signal, threading, time',
    `spec = importlib.util.spec_from_file_location("gyoshu_bridge", ${JSON.stringify(bridgePath)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'results = {}',
    '',
    '# Force the non-SIGALRM (Windows) timeout path on every platform.',
    'mod._HAS_SIGALRM = False',
    'ns = mod.ExecutionState().namespace',
    'timed_out = mod.execute_code("while True:\\n    pass", ns, timeout=0.2)',
    'results["timeoutType"] = timed_out["exception_type"]',
    'results["timeoutSuccess"] = timed_out["success"]',
    'after = mod.execute_code("value = 41\\nprint(value + 1)", ns, timeout=1)',
    'results["afterSuccess"] = after["success"]',
    'results["afterStdout"] = after["stdout"].strip()',
    'results["sigintRestored"] = signal.getsignal(signal.SIGINT) is signal.default_int_handler',
    '',
    '# A timer firing right as code finishes must never leak an exception.',
    'race_ok = True',
    'for _ in range(50):',
    '    try:',
    '        r = mod.execute_code("x = sum(range(500))", ns, timeout=0.0002)',
    '        if not (r["success"] or r["exception_type"] == "TimeoutError"):',
    '            race_ok = False',
    '    except BaseException:',
    '        race_ok = False',
    'results["raceOk"] = race_ok',
    '',
    '# A __str__ that outlives the limit runs after execution has ended, so it must not be interrupted.',
    'class SlowStr(Exception):',
    '    def __str__(self):',
    '        time.sleep(2)',
    '        return "slow"',
    'ns["SlowStr"] = SlowStr',
    'slow = mod.execute_code("keep = 7\\nraise SlowStr()", ns, timeout=1)',
    'results["slowStrType"] = slow["exception_type"]',
    'results["slowStrKeep"] = ns.get("keep")',
    '',
    '# Windows parent watchdog logic via an injected kernel32 shim.',
    'mod.PARENT_WATCH_INTERVAL_S = 0.001',
    'class FakeKernel32:',
    '    def __init__(self, handle, waits):',
    '        self.handle = handle',
    '        self.waits = list(waits)',
    '        self.opened = []',
    '        self.closed = []',
    '    def OpenProcess(self, access, inherit, pid):',
    '        self.opened.append((access, inherit, pid))',
    '        return self.handle',
    '    def WaitForSingleObject(self, handle, timeout):',
    '        return self.waits.pop(0)',
    '    def CloseHandle(self, handle):',
    '        self.closed.append(handle)',
    'ev = threading.Event()',
    'alive_then_exit = FakeKernel32(123, [mod._WIN_WAIT_TIMEOUT, 0x00000000])',
    'results["windowsExitDetected"] = mod._watch_parent_windows(4242, ev, alive_then_exit)',
    'results["windowsOpenProcessArgs"] = alive_then_exit.opened',
    'results["windowsHandleClosed"] = alive_then_exit.closed',
    'open_failed = FakeKernel32(0, [])',
    'results["windowsOpenFailedTreatedAsExit"] = mod._watch_parent_windows(4242, ev, open_failed)',
    'stop_ev = threading.Event()',
    'stop_ev.set()',
    'stopped = FakeKernel32(55, [])',
    'results["windowsStopReturnsFalse"] = mod._watch_parent_windows(4242, stop_ev, stopped)',
    'results["windowsStopClosedHandle"] = stopped.closed',
    'results["posixMismatchDetected"] = mod._watch_parent_posix(99999999, ev)',
    'stop_ev2 = threading.Event()',
    'stop_ev2.set()',
    'results["posixStopReturnsFalse"] = mod._watch_parent_posix(99999999, stop_ev2)',
    'print(json.dumps(results))',
  ].join('\n');
  writeFileSync(scriptPath, script, 'utf-8');
  try {
    const output = execFileSync('python3', [scriptPath], {
      encoding: 'utf-8',
      timeout: 30000,
    });
    return JSON.parse(output.trim()) as Record<string, unknown>;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe('gyoshu bridge Windows behavior (#5715)', () => {
  it('timers execution timeouts without SIGALRM and detects parent exit', () => {
    const results = runBridgePythonRegressionScript();

    expect(results.timeoutSuccess).toBe(false);
    expect(results.timeoutType).toBe('TimeoutError');
    expect(results.afterSuccess).toBe(true);
    expect(results.afterStdout).toBe('42');
    expect(results.sigintRestored).toBe(true);
    expect(results.raceOk).toBe(true);
    expect(results.slowStrType).toBe('SlowStr');
    expect(results.slowStrKeep).toBe(7);

    expect(results.windowsExitDetected).toBe(true);
    expect(results.windowsOpenProcessArgs).toEqual([[0x00100000, 0, 4242]]);
    expect(results.windowsHandleClosed).toEqual([123]);
    expect(results.windowsOpenFailedTreatedAsExit).toBe(true);
    expect(results.windowsStopReturnsFalse).toBe(false);
    expect(results.windowsStopClosedHandle).toEqual([55]);
    expect(results.posixMismatchDetected).toBe(true);
    expect(results.posixStopReturnsFalse).toBe(false);
  });
});

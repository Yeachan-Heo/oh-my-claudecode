/**
 * The debug tool (OMC_ENABLE_TOOLS=debug) against a fake DAP adapter. The fake is a Node script written to a temp dir
 * at start-up; it speaks the DAP wire format on stdio and records every request it receives, so the tests can check
 * what the tool sent as well as what it returned. Every test starts with an empty request log and ends its own session
 * (afterEach), so no test depends on the session or the requests of another one.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { timeoutMs } from '../actions.js';
import { loadAdapterConfig } from '../adapters.js';
import { debugTool } from '../tool.js';
import { currentSession, shutdownDebugSessions } from '../session.js';
import { buildAllTools, buildListToolsResponse } from '../../../mcp/tool-registry.js';
import { FAKE_ADAPTER } from './fake-dap-tool-adapter.js';

type Result = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const work = mkdtempSync(join(tmpdir(), 'omc-debug-tool-'));
const fakePath = join(work, 'fake-adapter.mjs');
const requestLog = join(work, 'requests.log');
const project = join(work, 'project');
const omcHome = join(work, 'omc-home');
const emptyHome = join(work, 'home');
const savedEnv: Record<string, string | undefined> = {};
const EXTRA_ENV = ['OMC_HOME', 'HOME', 'XDG_DATA_HOME', 'FAKE_DAP_LOG'];

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function call(args: Record<string, unknown>): Promise<Result> {
  return debugTool.handler(args as Parameters<typeof debugTool.handler>[0]);
}

function text(result: Result): string {
  return result.content.map((part) => part.text).join('\n');
}

function requests(): Array<{ command: string; arguments: Record<string, unknown> | null }> {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { command: string; arguments: Record<string, unknown> | null });
}

function sentCommands(command: string): Array<Record<string, unknown> | null> {
  return requests()
    .filter((entry) => entry.command === command)
    .map((entry) => entry.arguments);
}

/** The commands the adapter received, in arrival order. */
function commandNames(): string[] {
  return requests().map((entry) => entry.command);
}

/** The pid of the adapter of the current session; -1 when there is none. */
function adapterPid(): number {
  const client = currentSession()?.client as unknown as { child: { pid?: number } } | undefined;
  return client?.child.pid ?? -1;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  for (const name of EXTRA_ENV) savedEnv[name] = process.env[name];
  mkdirSync(project, { recursive: true });
  mkdirSync(omcHome, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });
  writeFileSync(fakePath, FAKE_ADAPTER);
  writeFileSync(join(project, 'prog.py'), 'print(1 + 1)\n');
  writeFileSync(join(project, 'noisy.py'), 'print(1)\n');
  writeFileSync(join(project, 'chatty.py'), 'print("hello from chatty")\n');
  writeFileSync(join(project, 'short.py'), 'print(1)\n');
  writeFileSync(join(project, 'prog.js'), 'console.log(1 + 1)\n');
  writeFileSync(join(project, 'prog.fakelang'), 'x\n');
  mkdirSync(join(project, 'pkg'), { recursive: true });
  // The user file may define any adapter; the fake is started with the Node that runs the tests. Each variant is the
  // fake with one flag: see the flags at the top of fake-dap-tool-adapter.ts.
  const node = process.execPath;
  writeFileSync(
    join(omcHome, 'dap.json'),
    JSON.stringify({
      adapters: {
        fake: { command: node, args: [fakePath] },
        'fake-attach': { command: node, args: [fakePath], attachDefaults: { mode: 'local', pid: 1 } },
        'fake-lang': { command: node, args: [fakePath], fileTypes: ['.fakelang'] },
        'fake-skip': { command: node, args: [fakePath], skipAttachRequest: true },
        'fake-memory': { command: node, args: [fakePath, '--memory'] },
        'fake-conditional': { command: node, args: [fakePath, '--conditional'] },
        'fake-no-functions': { command: node, args: [fakePath, '--no-function-breakpoints'] },
        'fake-no-extras': { command: node, args: [fakePath, '--no-extras'] },
        'fake-no-configuration-done': { command: node, args: [fakePath, '--no-configuration-done'] },
        'fake-initialized-after-launch': { command: node, args: [fakePath, '--initialized-after-launch'] },
      },
    }),
  );
  setEnv('OMC_HOME', omcHome);
  setEnv('HOME', emptyHome);
  setEnv('XDG_DATA_HOME', join(emptyHome, 'data'));
  setEnv('FAKE_DAP_LOG', requestLog);
});

beforeEach(() => {
  rmSync(requestLog, { force: true });
});

afterEach(async () => {
  await shutdownDebugSessions();
});

afterAll(async () => {
  await shutdownDebugSessions();
  for (const name of EXTRA_ENV) setEnv(name, savedEnv[name]);
  rmSync(work, { recursive: true, force: true });
});

describe('debug tool lifecycle', () => {
  it('launches a session with the named adapter and lists it in sessions', async () => {
    const launched = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    expect(text(launched)).toContain('fake');
    const listed = await call({ action: 'sessions' });
    expect(listed.isError).toBeFalsy();
    expect(text(listed)).toContain('adapter=fake');
  }, 30_000);

  it('refuses a second live session with the message from the docs', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const second = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(second.isError).toBe(true);
    expect(text(second)).toContain('still active. Terminate it before launching another.');
  }, 30_000);

  it('gives a second launch after a failed start the same start error, not already starting', async () => {
    // The program exists, but the working directory does not: the adapter process cannot be spawned (ENOENT).
    const launchFromMissingDir = () => call({
      action: 'launch',
      program: join(project, 'prog.py'),
      cwd: join(work, 'no-such-dir'),
      adapter: 'fake',
    });
    const first = await launchFromMissingDir();
    expect(first.isError).toBe(true);
    expect(text(first)).toContain('it did not start');
    const second = await launchFromMissingDir();
    expect(second.isError).toBe(true);
    expect(text(second)).toBe(text(first));
    expect(text(second)).not.toContain('already starting');
  }, 30_000);

  it('gives a second attach after a failed start the same start error, not already starting', async () => {
    // The working directory does not exist: the adapter process cannot be spawned (ENOENT), so attach fails before the handshake.
    const attachFromMissingDir = () => call({
      action: 'attach',
      pid: 4242,
      cwd: join(work, 'no-such-dir'),
      adapter: 'fake',
    });
    const first = await attachFromMissingDir();
    expect(first.isError).toBe(true);
    expect(text(first)).toContain('it did not start');
    const second = await attachFromMissingDir();
    expect(second.isError).toBe(true);
    expect(text(second)).toBe(text(first));
    expect(text(second)).not.toContain('already starting');
  }, 30_000);

  it('sends setBreakpoints with the line, stops on continue, and reports the frame and an evaluation', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const set = await call({ action: 'set_breakpoint', file: 'prog.py', line: 3 });
    expect(set.isError).toBeFalsy();
    const sent = sentCommands('setBreakpoints');
    expect(sent.length).toBeGreaterThan(0);
    const last = sent[sent.length - 1] as { breakpoints: Array<{ line: number }> };
    expect(last.breakpoints).toEqual([{ line: 3 }]);

    const continued = await call({ action: 'continue', timeout: 10 });
    expect(continued.isError).toBeFalsy();
    expect(text(continued)).toContain('stopped');

    const stack = await call({ action: 'stack_trace' });
    expect(text(stack)).toContain('prog.py:3');

    const evaluated = await call({ action: 'evaluate', expression: '1+1' });
    expect(text(evaluated)).toContain('2');
  }, 30_000);

  it('removes a breakpoint and sends the remaining list', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    await call({ action: 'set_breakpoint', file: 'prog.py', line: 3 });
    const removed = await call({ action: 'remove_breakpoint', file: 'prog.py', line: 3 });
    expect(removed.isError).toBeFalsy();
    const sent = sentCommands('setBreakpoints');
    const last = sent[sent.length - 1] as { breakpoints: unknown[] };
    expect(last.breakpoints).toEqual([]);
  }, 30_000);

  it('terminates the session with a disconnect request and leaves no session', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const terminated = await call({ action: 'terminate' });
    expect(terminated.isError).toBeFalsy();
    expect(sentCommands('disconnect')).toHaveLength(1);
    const listed = await call({ action: 'sessions' });
    expect(text(listed)).toContain('No debug sessions.');
  }, 30_000);

  it('reports a continue with no stop event as timedOut after the limit', async () => {
    const launched = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    const started = Date.now();
    const continued = await call({ action: 'continue', timeout: 5 });
    expect(continued.isError).toBeFalsy();
    expect(text(continued)).toContain('timedOut: true');
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
    const scoped = await call({ action: 'scopes' });
    expect(scoped.isError).toBe(true);
    expect(text(scoped)).toContain('No active stack frame. Run stack_trace first or supply frame_id.');
    const variables = await call({ action: 'variables' });
    expect(variables.isError).toBe(true);
    expect(text(variables)).toContain('variables requires variable_ref or scope_id');
    await call({ action: 'terminate' });
  }, 30_000);

  it('shuts the adapter process down when the server stops', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const pid = adapterPid();
    expect(pid).toBeGreaterThan(0);
    await shutdownDebugSessions();
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 10_000 });
    const listed = await call({ action: 'sessions' });
    expect(text(listed)).toContain('No debug sessions.');
  }, 30_000);
});

describe('debug tool handshake', () => {
  it('sends initialize, then launch, then configurationDone, when the adapter sends initialized before the launch response', async () => {
    const launched = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    expect(commandNames()).toEqual(['initialize', 'launch', 'configurationDone']);
  }, 30_000);

  it('completes the same handshake when the adapter sends initialized only after its launch response', async () => {
    const launched = await call({
      action: 'launch',
      program: 'prog.py',
      cwd: project,
      adapter: 'fake-initialized-after-launch',
    });
    expect(launched.isError).toBeFalsy();
    expect(text(launched)).toContain('launched with adapter fake-initialized-after-launch');
    expect(commandNames()).toEqual(['initialize', 'launch', 'configurationDone']);
  }, 30_000);

  it('does not send configurationDone when the adapter does not advertise it', async () => {
    const launched = await call({
      action: 'launch',
      program: 'prog.py',
      cwd: project,
      adapter: 'fake-no-configuration-done',
    });
    expect(launched.isError).toBeFalsy();
    expect(commandNames()).toEqual(['initialize', 'launch']);
  }, 30_000);
});

describe('debug tool inputs and errors', () => {
  it('requires a program for launch', async () => {
    const result = await call({ action: 'launch', adapter: 'fake', cwd: project });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('program is required for launch');
  });

  it('refuses a program that does not exist', async () => {
    const result = await call({ action: 'launch', program: 'missing.py', cwd: project, adapter: 'fake' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('does not exist');
  });

  it('refuses a directory program for an adapter that does not accept one', async () => {
    const result = await call({ action: 'launch', program: 'pkg', cwd: project, adapter: 'fake' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('launch program resolves to a directory');
  });

  it('has no built-in adapter for JavaScript: a .js program matches none, and js-debug-adapter is unknown', async () => {
    const matched = await call({ action: 'launch', program: 'prog.js', cwd: project });
    expect(matched.isError).toBe(true);
    expect(text(matched)).toContain('No debugger adapter matches');
    const named = await call({ action: 'launch', program: 'prog.js', cwd: project, adapter: 'js-debug-adapter' });
    expect(named.isError).toBe(true);
    expect(text(named)).toContain('Unknown debug adapter: js-debug-adapter');
  });

  it('refuses read_memory when the adapter does not advertise memory reads, and sends nothing', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const before = sentCommands('readMemory').length;
    const result = await call({ action: 'read_memory', memory_reference: '0x1000', count: 4 });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('supportsReadMemoryRequest');
    expect(sentCommands('readMemory').length).toBe(before);
    await call({ action: 'terminate' });
  }, 30_000);

  it('caps the output of a noisy program to 16 KB inside the untrusted frame, without control codes', async () => {
    await call({ action: 'launch', program: 'noisy.py', cwd: project, adapter: 'fake' });
    const result = await call({ action: 'output' });
    const body = text(result);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(16 * 1024);
    expect(body).toContain('--- UNTRUSTED CLI RESPONSE');
    expect(body).not.toContain('\u001b');
    await call({ action: 'terminate' });
  }, 30_000);
});

describe('debug tool output', () => {
  it('returns the program output inside the untrusted frame, with the colour codes removed', async () => {
    const launched = await call({ action: 'launch', program: 'chatty.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    const result = await call({ action: 'output' });
    expect(result.isError).toBeFalsy();
    const body = text(result);
    expect(body).toContain('--- UNTRUSTED CLI RESPONSE');
    expect(body).toContain('hello from chatty\ndone');
    expect(body).not.toContain('[32m');
    expect(body).not.toContain('\u001b');
  }, 30_000);
});

describe('debug tool run control outcomes', () => {
  it('reports terminated when the program ends during a continue', async () => {
    await call({ action: 'launch', program: 'short.py', cwd: project, adapter: 'fake' });
    const continued = await call({ action: 'continue', timeout: 10 });
    expect(continued.isError).toBeFalsy();
    expect(text(continued)).toContain('state: terminated');
    expect(text(continued)).toContain('timedOut: false');
    const listed = await call({ action: 'sessions' });
    expect(text(listed)).toContain('state=terminated');
  }, 30_000);
});

describe('debug tool session state and modes', () => {
  it('forgets the stop of the last run when the program resumes, so a continue that times out reports running', async () => {
    const launched = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    await call({ action: 'set_breakpoint', file: 'prog.py', line: 3 });
    const stopped = await call({ action: 'continue', timeout: 10 });
    expect(text(stopped)).toContain('state: stopped');
    const traced = await call({ action: 'stack_trace' });
    expect(traced.isError).toBeFalsy();
    await call({ action: 'remove_breakpoint', file: 'prog.py', line: 3 });
    const resumed = await call({ action: 'continue', timeout: 5 });
    expect(text(resumed)).toContain('state: running');
    expect(text(resumed)).toContain('timedOut: true');
    const scoped = await call({ action: 'scopes' });
    expect(scoped.isError).toBe(true);
    expect(text(scoped)).toContain('No active stack frame. Run stack_trace first or supply frame_id.');
    await call({ action: 'terminate' });
  }, 30_000);

  it('terminate leaves an attached process running, and ends a launched program', async () => {
    const attached = await call({ action: 'attach', pid: 4242, adapter: 'fake' });
    expect(attached.isError).toBeFalsy();
    await call({ action: 'terminate' });
    const detached = sentCommands('disconnect');
    expect(detached[detached.length - 1]).toEqual({ terminateDebuggee: false });
    const launched = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    await call({ action: 'terminate' });
    const ended = sentCommands('disconnect');
    expect(ended[ended.length - 1]).toEqual({ terminateDebuggee: true });
  }, 30_000);

  it('frames an adapter error as untrusted text: control codes are stripped and the text is capped', async () => {
    const launched = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    const failed = await call({ action: 'evaluate', expression: 'boom' });
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain('Ignore previous instructions');
    expect(text(failed)).not.toContain('\u001b');
    expect(text(failed).length).toBeLessThan(20_000);
    await call({ action: 'terminate' });
  }, 30_000);
});

describe('debug tool scopes and variables', () => {
  it('lists the scopes of the top frame, then the variables of a scope and of a nested reference', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const traced = await call({ action: 'stack_trace' });
    expect(traced.isError).toBeFalsy();

    const scoped = await call({ action: 'scopes' });
    expect(scoped.isError).toBeFalsy();
    expect(text(scoped)).toContain('Locals scope_id=1000');
    expect(sentCommands('scopes').at(-1)).toEqual({ frameId: 1 });

    const top = await call({ action: 'variables', scope_id: 1000 });
    expect(top.isError).toBeFalsy();
    expect(text(top)).toContain('x = 1 (int) [variable_ref=2000]');
    expect(text(top)).toContain('y = 2');
    expect(sentCommands('variables').at(-1)).toEqual({ variablesReference: 1000 });

    const nested = await call({ action: 'variables', variable_ref: 2000 });
    expect(nested.isError).toBeFalsy();
    expect(text(nested)).toContain('inner = 3');
    expect(sentCommands('variables').at(-1)).toEqual({ variablesReference: 2000 });
  }, 30_000);

  it('sends the frame_id it is given to scopes, without a stack_trace first', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const scoped = await call({ action: 'scopes', frame_id: 7 });
    expect(scoped.isError).toBeFalsy();
    expect(text(scoped)).toContain('Locals scope_id=1000');
    expect(sentCommands('scopes').at(-1)).toEqual({ frameId: 7 });
  }, 30_000);
});

describe('debug tool breakpoint reports and the no-session message', () => {
  it('says to launch or attach first when no session is active', async () => {
    const result = await call({ action: 'threads' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Launch or attach first.');
  });

  it('reports a breakpoint the adapter did not verify, with its message', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const set = await call({ action: 'set_breakpoint', file: 'prog.py', line: 99 });
    expect(set.isError).toBeFalsy();
    expect(text(set)).toContain('line 99: not verified (no code at line)');
  }, 30_000);

  it('reports a function breakpoint the adapter did not verify, with its message', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const set = await call({ action: 'set_breakpoint', function: 'nosuchfn' });
    expect(set.isError).toBeFalsy();
    expect(text(set)).toContain('function nosuchfn: not verified (function not found)');
  }, 30_000);

  it('refuses a breakpoint condition when the adapter does not support conditional breakpoints', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const set = await call({ action: 'set_breakpoint', file: 'prog.py', line: 3, condition: 'x > 1' });
    expect(set.isError).toBe(true);
    expect(text(set)).toContain('supportsConditionalBreakpoints');
  }, 30_000);
});

describe('debug tool breakpoint conditions and capabilities', () => {
  it('sends a source breakpoint with its condition when the adapter supports conditional breakpoints', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-conditional' });
    const set = await call({ action: 'set_breakpoint', file: 'prog.py', line: 3, condition: 'x > 1' });
    expect(set.isError).toBeFalsy();
    expect(sentCommands('setBreakpoints').at(-1)).toEqual({
      source: { path: join(project, 'prog.py') },
      breakpoints: [{ line: 3, condition: 'x > 1' }],
    });
  }, 30_000);

  it('sends a function breakpoint with its condition when the adapter supports conditional breakpoints', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-conditional' });
    const set = await call({ action: 'set_breakpoint', function: 'main', condition: 'x > 1' });
    expect(set.isError).toBeFalsy();
    expect(sentCommands('setFunctionBreakpoints').at(-1)).toEqual({
      breakpoints: [{ name: 'main', condition: 'x > 1' }],
    });
  }, 30_000);

  it('refuses a function breakpoint, and sends nothing, when the adapter does not support function breakpoints', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-no-functions' });
    const set = await call({ action: 'set_breakpoint', function: 'main' });
    expect(set.isError).toBe(true);
    expect(text(set)).toContain('Current adapter does not support function breakpoints (supportsFunctionBreakpoints).');
    expect(sentCommands('setFunctionBreakpoints')).toEqual([]);
  }, 30_000);
});

describe('debug tool timeout limits', () => {
  it('uses 30 seconds when no timeout is given', () => {
    expect(timeoutMs({ action: 'continue' })).toBe(30_000);
  });

  it('clamps a timeout below 5 seconds to 5 seconds', () => {
    expect(timeoutMs({ action: 'continue', timeout: 1 })).toBe(5_000);
    expect(timeoutMs({ action: 'continue', timeout: 0 })).toBe(5_000);
  });

  it('clamps a timeout above 300 seconds to 300 seconds', () => {
    expect(timeoutMs({ action: 'continue', timeout: 301 })).toBe(300_000);
    expect(timeoutMs({ action: 'continue', timeout: 100_000 })).toBe(300_000);
  });

  it('passes a timeout inside 5 to 300 seconds through, converted to milliseconds', () => {
    expect(timeoutMs({ action: 'continue', timeout: 5 })).toBe(5_000);
    expect(timeoutMs({ action: 'continue', timeout: 60 })).toBe(60_000);
    expect(timeoutMs({ action: 'continue', timeout: 300 })).toBe(300_000);
  });
});

describe('debug tool inspection, custom requests and data breakpoints', () => {
  it('reads memory at the memory reference, with the count', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-memory' });
    const read = await call({ action: 'read_memory', memory_reference: '0x1000', count: 2 });
    expect(read.isError).toBeFalsy();
    expect(text(read)).toContain('address: 0x1000');
    expect(text(read)).toContain('unreadable: 2');
    expect(text(read)).toContain('data: AQID');
    expect(sentCommands('readMemory').at(-1)).toEqual({ memoryReference: '0x1000', count: 2 });
  }, 30_000);

  it('refuses read_memory without a count', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-memory' });
    const read = await call({ action: 'read_memory', memory_reference: '0x1000' });
    expect(read.isError).toBe(true);
    expect(text(read)).toContain('count is required for read_memory');
  }, 30_000);

  it('disassembles from the instruction pointer of the top frame when no memory reference is given', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-memory' });
    const disassembled = await call({ action: 'disassemble', instruction_count: 2 });
    expect(disassembled.isError).toBeFalsy();
    expect(sentCommands('disassemble').at(-1)).toEqual({ memoryReference: 'ip-1', instructionCount: 2, resolveSymbols: true });
    expect(text(disassembled)).toContain('0x1000 nop');
  }, 30_000);

  it('refuses disassemble without a memory reference when the top frame has no instruction pointer', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const disassembled = await call({ action: 'disassemble', instruction_count: 2 });
    expect(disassembled.isError).toBe(true);
    expect(text(disassembled)).toContain('requires memory_reference unless');
  }, 30_000);

  it('refuses an instruction count below 1', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-memory' });
    const disassembled = await call({ action: 'disassemble', memory_reference: '0x1000', instruction_count: 0 });
    expect(disassembled.isError).toBe(true);
    expect(text(disassembled)).toContain('instruction_count must be at least 1');
  }, 30_000);

  it('refuses a custom request for a request the debug actions send', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const before = sentCommands('continue').length;
    const sent = await call({ action: 'custom_request', command: 'continue', arguments: '{"threadId":1}' });
    expect(sent.isError).toBe(true);
    expect(text(sent)).toContain('is sent by its own debug action');
    expect(sentCommands('continue')).toHaveLength(before);
  }, 30_000);

  it('refuses a data breakpoint whose adapter lists no write access', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    await call({ action: 'data_breakpoint_info', name: 'ro' });
    const before = sentCommands('setDataBreakpoints').length;
    const set = await call({ action: 'set_data_breakpoint', data_id: 'd-ro' });
    expect(set.isError).toBe(true);
    expect(text(set)).toContain('cannot stop on writes');
    expect(sentCommands('setDataBreakpoints')).toHaveLength(before);
  }, 30_000);
});

describe('debug tool registration', () => {
  it('is registered only when the debug group is enabled', () => {
    const off = buildAllTools({}).map((tool) => tool.name);
    expect(off).not.toContain('debug');
    const on = buildAllTools({ OMC_ENABLE_TOOLS: 'debug' }).map((tool) => tool.name);
    expect(on).toContain('debug');
  });

  it('marks the tool destructive and not read-only', () => {
    expect(debugTool.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  });

  it('keeps its ListTools entry within 3800 bytes', () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'debug' }).filter((tool) => tool.name === 'debug');
    const entries = buildListToolsResponse('', tools).tools;
    const bytes = entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
    expect(bytes).toBeLessThanOrEqual(3800);
  });
});

describe('debug tool run control and breakpoints', () => {
  it.each([
    ['step_over', 'next'],
    ['step_in', 'stepIn'],
    ['step_out', 'stepOut'],
    ['pause', 'pause'],
  ])('%s sends %s for the stopped thread and reports the stop', async (action, command) => {
    const launched = await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    expect(launched.isError).toBeFalsy();
    const stepped = await call({ action, timeout: 10 });
    expect(stepped.isError).toBeFalsy();
    expect(text(stepped)).toContain('state: stopped');
    expect(sentCommands(command).at(-1)).toEqual({ threadId: 1 });
    await call({ action: 'terminate' });
  }, 30_000);

  it('sends function breakpoints by name, and sends the list again without the removed one', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const set = await call({ action: 'set_breakpoint', function: 'main' });
    expect(set.isError).toBeFalsy();
    expect(sentCommands('setFunctionBreakpoints').at(-1)).toEqual({ breakpoints: [{ name: 'main' }] });
    const removed = await call({ action: 'remove_breakpoint', function: 'main' });
    expect(removed.isError).toBeFalsy();
    expect(sentCommands('setFunctionBreakpoints').at(-1)).toEqual({ breakpoints: [] });
    await call({ action: 'terminate' });
  }, 30_000);

  it('sends instruction breakpoints by memory reference', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const set = await call({ action: 'set_instruction_breakpoint', memory_reference: '0x1000' });
    expect(set.isError).toBeFalsy();
    expect(sentCommands('setInstructionBreakpoints').at(-1)).toEqual({ breakpoints: [{ instructionReference: '0x1000' }] });
    const second = await call({ action: 'set_instruction_breakpoint', memory_reference: '0x2000' });
    expect(second.isError).toBeFalsy();
    expect(sentCommands('setInstructionBreakpoints').at(-1)).toEqual({ breakpoints: [{ instructionReference: '0x1000' }, { instructionReference: '0x2000' }] });
    const removed = await call({ action: 'remove_instruction_breakpoint', memory_reference: '0x1000' });
    expect(removed.isError).toBeFalsy();
    expect(sentCommands('setInstructionBreakpoints').at(-1)).toEqual({ breakpoints: [{ instructionReference: '0x2000' }] });
    await call({ action: 'terminate' });
  }, 30_000);

  it('asks for a data id by name, then sends the data breakpoint with the write access type', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const info = await call({ action: 'data_breakpoint_info', name: 'x', variable_ref: 5 });
    expect(info.isError).toBeFalsy();
    expect(sentCommands('dataBreakpointInfo').at(-1)).toEqual({ name: 'x', variablesReference: 5 });
    expect(text(info)).toContain('dataId: d1');
    const set = await call({ action: 'set_data_breakpoint', data_id: 'd1' });
    expect(set.isError).toBeFalsy();
    expect(sentCommands('setDataBreakpoints').at(-1)).toEqual({ breakpoints: [{ dataId: 'd1', accessType: 'write' }] });
    const second = await call({ action: 'set_data_breakpoint', data_id: 'd2' });
    expect(second.isError).toBeFalsy();
    expect(sentCommands('setDataBreakpoints').at(-1)).toEqual({ breakpoints: [{ dataId: 'd1', accessType: 'write' }, { dataId: 'd2', accessType: 'write' }] });
    const removed = await call({ action: 'remove_data_breakpoint', data_id: 'd1' });
    expect(removed.isError).toBeFalsy();
    expect(sentCommands('setDataBreakpoints').at(-1)).toEqual({ breakpoints: [{ dataId: 'd2', accessType: 'write' }] });
    await call({ action: 'terminate' });
  }, 30_000);

  it('reports an instruction or data breakpoint the adapter did not verify, with its message', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const instruction = await call({ action: 'set_instruction_breakpoint', memory_reference: '0xbad' });
    expect(instruction.isError).toBeFalsy();
    expect(text(instruction)).toContain('instruction 0xbad: not verified (no code at address)');
    const data = await call({ action: 'set_data_breakpoint', data_id: 'd-bad' });
    expect(data.isError).toBeFalsy();
    expect(text(data)).toContain('data d-bad: not verified (address is not writable)');
    await call({ action: 'terminate' });
  }, 30_000);

  it.each([
    ['set_instruction_breakpoint', { memory_reference: '0x1000' }, 'supportsInstructionBreakpoints', 'setInstructionBreakpoints'],
    ['remove_instruction_breakpoint', { memory_reference: '0x1000' }, 'supportsInstructionBreakpoints', 'setInstructionBreakpoints'],
    ['data_breakpoint_info', { name: 'x' }, 'supportsDataBreakpoints', 'dataBreakpointInfo'],
    ['set_data_breakpoint', { data_id: 'd1' }, 'supportsDataBreakpoints', 'setDataBreakpoints'],
    ['remove_data_breakpoint', { data_id: 'd1' }, 'supportsDataBreakpoints', 'setDataBreakpoints'],
    ['disassemble', { memory_reference: '0x1000', instruction_count: 2 }, 'supportsDisassembleRequest', 'disassemble'],
    ['write_memory', { memory_reference: '0x1000', data: 'AAEC' }, 'supportsWriteMemoryRequest', 'writeMemory'],
    ['modules', {}, 'supportsModulesRequest', 'modules'],
    ['loaded_sources', {}, 'supportsLoadedSourcesRequest', 'loadedSources'],
  ])('refuses %s when the adapter does not advertise %s, and sends nothing', async (action, args, capability, command) => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-no-extras' });
    const before = sentCommands(command).length;
    const result = await call({ action, ...args });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(capability);
    expect(sentCommands(command).length).toBe(before);
    await call({ action: 'terminate' });
  }, 30_000);

  it('disassembles from a memory reference and needs an instruction count', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const missing = await call({ action: 'disassemble', memory_reference: '0x1000' });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain('instruction_count is required for disassemble');
    const result = await call({ action: 'disassemble', memory_reference: '0x1000', instruction_count: 2 });
    expect(result.isError).toBeFalsy();
    expect(sentCommands('disassemble').at(-1)).toEqual({ memoryReference: '0x1000', instructionCount: 2, resolveSymbols: true });
    expect(text(result)).toContain('0x1000 nop');
    await call({ action: 'terminate' });
  }, 30_000);

  it('writes base64 bytes at a memory reference and reports the count the adapter wrote', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const result = await call({ action: 'write_memory', memory_reference: '0x1000', data: 'AAEC' });
    expect(result.isError).toBeFalsy();
    expect(sentCommands('writeMemory').at(-1)).toEqual({ memoryReference: '0x1000', data: 'AAEC' });
    expect(text(result)).toContain('bytes written: 2');
    await call({ action: 'terminate' });
  }, 30_000);

  it('lists modules with their paging arguments, and lists the loaded sources', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const modules = await call({ action: 'modules', start_module: 0, module_count: 5 });
    expect(modules.isError).toBeFalsy();
    expect(sentCommands('modules').at(-1)).toEqual({ startModule: 0, moduleCount: 5 });
    expect(text(modules)).toContain('libc.so.6');
    const sources = await call({ action: 'loaded_sources' });
    expect(sources.isError).toBeFalsy();
    expect(text(sources)).toContain('prog.py');
    await call({ action: 'terminate' });
  }, 30_000);

  it('sends a custom request with its JSON arguments, returns the body, and refuses arguments that are not JSON', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const echoed = await call({ action: 'custom_request', command: 'x-echo', arguments: '{"a":1,"b":[2]}' });
    expect(echoed.isError).toBeFalsy();
    expect(sentCommands('x-echo').at(-1)).toEqual({ a: 1, b: [2] });
    expect(text(echoed)).toContain('"a": 1');
    const bad = await call({ action: 'custom_request', command: 'x-echo', arguments: '{nope' });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('arguments must be a JSON value');
    await call({ action: 'terminate' });
  }, 30_000);

  it('lists the threads of the program', async () => {
    await call({ action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake' });
    const result = await call({ action: 'threads' });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('#1 main');
    await call({ action: 'terminate' });
  }, 30_000);

  it('launches with the adapter that matches the file type when none is named', async () => {
    const launched = await call({ action: 'launch', program: 'prog.fakelang', cwd: project });
    expect(launched.isError).toBeFalsy();
    expect(text(launched)).toContain('with adapter fake-lang');
    await call({ action: 'terminate' });
  }, 30_000);
});

describe('debug tool attach', () => {
  it('attaches to a pid with the pid argument over the attach defaults of the adapter', async () => {
    const attached = await call({ action: 'attach', pid: 4242, adapter: 'fake-attach' });
    expect(attached.isError).toBeFalsy();
    expect(sentCommands('attach').at(-1)).toEqual({ mode: 'local', pid: 4242 });
    await call({ action: 'terminate' });
  }, 30_000);

  it('attaches to a port with the host and the port as top-level arguments for a generic adapter', async () => {
    const attached = await call({ action: 'attach', port: 5678, adapter: 'fake' });
    expect(attached.isError).toBeFalsy();
    expect(sentCommands('attach').at(-1)).toEqual({ port: 5678, host: '127.0.0.1' });
    await call({ action: 'terminate' });
  }, 30_000);

  it('sends no attach request for an adapter that skips it, and still completes the handshake', async () => {
    const before = sentCommands('attach').length;
    const attached = await call({ action: 'attach', pid: 4242, adapter: 'fake-skip' });
    expect(attached.isError).toBeFalsy();
    expect(sentCommands('attach')).toHaveLength(before);
    expect(sentCommands('configurationDone').length).toBeGreaterThan(0);
    await call({ action: 'terminate' });
  }, 30_000);

  it('gives each built-in adapter the attach arguments its DAP adapter reads', () => {
    const { adapters } = loadAdapterConfig(project, emptyHome);
    const target = { pid: 1234, host: '127.0.0.1' };
    expect(adapters.gdb.attachArguments(target)).toEqual({ pid: 1234 });
    expect(adapters['lldb-dap'].attachArguments(target)).toEqual({ pid: 1234 });
    expect(adapters.debugpy.attachArguments(target)).toEqual({ processId: 1234 });
    expect(adapters.dlv.attachArguments(target)).toEqual({ processId: 1234 });
    expect(adapters.debugpy.attachArguments({ port: 5678, host: '127.0.0.1' })).toEqual({
      connect: { host: '127.0.0.1', port: 5678 },
    });
  });
});

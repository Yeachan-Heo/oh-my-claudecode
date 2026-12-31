import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { recoverResumeCommand } from '../commands/recover.js';
import { hostnameNow, machineIdNow } from '../../../scripts/lib/session-recover.mjs';
import type { ProcessLookup } from '../../features/session-recovery/scan.js';

const BOOT = 5000;
const GONE: ProcessLookup = () => null;
const COMSPEC = 'C:\\Windows\\System32\\cmd.exe';

const roots: string[] = [];
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const savedEnv = {
  COMSPEC: process.env.COMSPEC,
  MSYSTEM: process.env.MSYSTEM,
  MINGW_PREFIX: process.env.MINGW_PREFIX,
};

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** Makes omc see `platform`. A native Windows host has no MSYS2 markers and a known cmd.exe. */
function asPlatform(platform: 'win32' | 'linux'): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  if (platform === 'win32') {
    process.env.COMSPEC = COMSPEC;
    delete process.env.MSYSTEM;
    delete process.env.MINGW_PREFIX;
  }
}

/** One interrupted session (a ralph run whose host is gone) with the given recover record fields. */
function interruptedSession(record: Record<string, unknown>): { globalRoot: string } {
  const base = mkdtempSync(join(tmpdir(), 'omc-recover-win-command-'));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(globalRoot, 'recover', 'projects.jsonl'),
    `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`,
  );
  writeFileSync(
    join(omcRoot, 'state', 'runs', 'ledger.jsonl'),
    `${JSON.stringify({ ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: 'abc', event: 'start' })}\n`,
  );
  const dir = join(omcRoot, 'state', 'sessions', 'abc');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, current_phase: 'execution' }));
  const transcript = join(project, 'abc.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } })}\n`);
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: project,
    transcript_path: transcript,
    bootTime: 1000,
    permission_mode: 'default',
    pluginRoot: null,
    hostPid: 4242,
    hostStart: 'HOST',
    machineId: machineIdNow(),
    hostname: hostnameNow(),
    ...record,
  }));
  return { globalRoot };
}

/** The output of `omc recover resume abc --dry-run` on `platform`: the tmux command line the resume would start. */
async function resumeLines(platform: 'win32' | 'linux', record: Record<string, unknown>): Promise<string[]> {
  // The fixture is written before the platform is faked, so the temp folder and the paths are the host's own.
  const { globalRoot } = interruptedSession(record);
  asPlatform(platform);
  const lines: string[] = [];
  const code = await recoverResumeCommand(
    ['abc'],
    { globalRoot, bootTime: BOOT, processInfo: GONE, dryRun: true, prompt: 'go on' },
    (line) => lines.push(line),
  );
  expect(code).toBe(0);
  return lines;
}

describe('omc recover resume command on native Windows', () => {
  it('joins the CLAUDE_CONFIG_DIR unset with & and wraps the whole command in the cmd shell, as launch does', async () => {
    const lines = await resumeLines('win32', {});
    expect(lines).toContain(
      `abc: ${COMSPEC} /d /s /c "set ""NoDefaultCurrentDirectoryInExePath=1"" && set ""CLAUDE_CONFIG_DIR="" & set ""OMC_RECOVER=1"" && claude --resume abc ""go on"""`,
    );
  });

  it('with a saved config dir there is no unset, and the saved dir is set before claude starts', async () => {
    const lines = await resumeLines('win32', { configDir: '/srv/claude-config' });
    expect(lines).toContain(
      `abc: ${COMSPEC} /d /s /c "set ""NoDefaultCurrentDirectoryInExePath=1"" && set ""OMC_RECOVER=1"" && set ""CLAUDE_CONFIG_DIR=/srv/claude-config"" && claude --resume abc ""go on"""`,
    );
  });
});

describe('omc recover resume command on POSIX', () => {
  it('unsets CLAUDE_CONFIG_DIR through env and sends the command unwrapped', async () => {
    const lines = await resumeLines('linux', {});
    expect(lines).toContain(`abc: 'env' '-u' 'CLAUDE_CONFIG_DIR' 'OMC_RECOVER=1' 'claude' '--resume' 'abc' 'go on'`);
  });

  it('with a saved config dir sets it through env and sends the command unwrapped', async () => {
    const lines = await resumeLines('linux', { configDir: '/srv/claude-config' });
    expect(lines).toContain(
      `abc: 'env' 'OMC_RECOVER=1' 'CLAUDE_CONFIG_DIR=/srv/claude-config' 'claude' '--resume' 'abc' 'go on'`,
    );
  });
});

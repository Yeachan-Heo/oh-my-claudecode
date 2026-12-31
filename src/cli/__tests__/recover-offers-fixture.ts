import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessLookup } from '../../features/session-recovery/scan.js';
import { hostnameNow, machineIdNow } from '../../../scripts/lib/session-recover.mjs';

// Shared by recover-offers.test.ts and recover-auto-age.test.ts. Each test file keeps its own `roots` cleanup and env restore hooks.
export const roots: string[] = [];
export const savedEnv = { PATH: process.env.PATH, OMC_FAKE_LOG: process.env.OMC_FAKE_LOG, OMC_RECOVER: process.env.OMC_RECOVER };

export interface Fixture {
  globalRoot: string;
  project: string;
  omcRoot: string;
  bin: string;
  failBin: string;
  log: string;
}

/** A fake command: appends its argv, tab-separated, to the log; it exits 1 when the argv holds `failOn`, else 0. */
function tool(failOn?: string): string {
  const refuse = failOn ? [`for a in "$@"; do if [ "$a" = ${failOn} ]; then exit 1; fi; done`] : [];
  return [
    '#!/bin/sh',
    '{ printf "%s" "$(basename "$0")"; for a in "$@"; do printf "\\t%s" "$a"; done; printf "\\n"; } >> "$OMC_FAKE_LOG"',
    ...refuse,
    'exit 0',
    '',
  ].join('\n');
}

export function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'omc-recover-offers-'));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  const bin = join(base, 'bin');
  const failBin = join(base, 'fail-bin');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
  for (const dir of [bin, failBin]) {
    mkdirSync(dir, { recursive: true });
    for (const name of ['tmux', 'claude']) {
      const file = join(dir, name);
      writeFileSync(file, tool(dir === failBin && name === 'tmux' ? 'new-session' : undefined));
      chmodSync(file, 0o755);
    }
  }
  writeFileSync(join(globalRoot, 'recover', 'projects.jsonl'), `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`);
  return { globalRoot, project, omcRoot, bin, failBin, log: join(base, 'calls.log') };
}

export function useFake(f: Fixture, bin = f.bin): void {
  process.env.PATH = `${bin}:${savedEnv.PATH ?? ''}`;
  process.env.OMC_FAKE_LOG = f.log;
}

// The host process of the sessions: pid 4242 with start 'HOST', gone. Any other pid is a live process of start 'OWNER'.
export const GONE: ProcessLookup = () => null;
export const BOOT = 5000;

/** One session with an open ralph mode, a recover record (boot 1000, host 4242) and a transcript; returns the transcript path. */
export function sessionRow(f: Fixture, sid: string, record: Record<string, unknown> = {}, mtimeSec?: number): string {
  const runs = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
  const start = { ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: sid, event: 'start' };
  writeFileSync(runs, `${existsSync(runs) ? readFileSync(runs, 'utf-8') : ''}${JSON.stringify(start)}\n`);
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, current_phase: 'execution' }));
  const transcript = join(f.project, `${sid}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } })}\n`);
  if (mtimeSec !== undefined) utimesSync(transcript, mtimeSec, mtimeSec);
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: f.project,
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
  return transcript;
}

// tmuxExec prepends its global flags, so the subcommand is searched for in the argv.
export function calls(f: Fixture): string[][] {
  if (!existsSync(f.log)) return [];
  return readFileSync(f.log, 'utf-8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'))
    .filter((argv) => argv[0] === 'tmux' && argv.includes('new-session'));
}

/** The tmux sessions `resume` started, sorted by name. */
export function startedSessions(f: Fixture): string[] {
  return calls(f).map((argv) => argv[argv.indexOf('-s') + 1]).sort();
}

export function captured(): { lines: string[]; out: (line: string) => void } {
  const lines: string[] = [];
  return { lines, out: (line: string) => lines.push(line) };
}

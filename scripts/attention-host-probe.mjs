#!/usr/bin/env node
/* global console, performance, process */
// Host probe of the attention queue. Run it on a machine where Claude Code is logged in, after starting these sessions:
//   1. an interactive session in tmux in a git repository, asking for permission to run Bash;
//   2. a second interactive session in the same repository, asking a question with AskUserQuestion;
//   3. a background session (claude --bg) in the same repository, asking a question.
// The script starts no session itself. It runs `claude agents --json --all` once, times it, and prints the rows it got.
//   node scripts/attention-host-probe.mjs [--json]
// Reading the output:
//   opens:  both interactive rows have status "waiting" with waitingFor "permission prompt" and "input needed";
//           the background row has state "blocked"; the call takes under 1 s.
//   closes: no interactive rows are listed, or they lack waitingFor. The attention queue then falls back to the hook
//           variant of the step, which this script does not cover.
// The script only reads the host list. It prints it and writes nothing.

import { spawnSync } from 'node:child_process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const TIMEOUT_MS = 30_000;
const asJson = process.argv.includes('--json');

const started = performance.now();
const run = spawnSync('claude', ['agents', '--json', '--all'], { encoding: 'utf8', timeout: TIMEOUT_MS });
const elapsedMs = Math.round(performance.now() - started);

if (run.error || run.status !== 0) {
  const reason = run.error ? String(run.error.code || run.error.message) : `exit ${run.status}`;
  console.error(`claude agents --json --all failed: ${reason}`);
  process.exitCode = 1;
} else {
  let data;
  try {
    data = JSON.parse(run.stdout);
  } catch {
    console.error('claude agents --json --all printed output that is not JSON');
    process.exitCode = 1;
  }
  if (data !== undefined) {
    const rows = Array.isArray(data) ? data : (data?.agents ?? data?.sessions ?? []);
    const interactive = rows.filter((row) => row?.kind === 'interactive');
    const withWaitingFor = interactive.filter((row) => typeof row.waitingFor === 'string' && row.waitingFor !== '');
    const background = rows.filter((row) => row?.kind === 'background');
    const verdict = interactive.length > 0 && withWaitingFor.length > 0
      ? 'host-lists-interactive-waiting'
      : 'host-omits-interactive-waiting';

    if (asJson) {
      console.log(JSON.stringify({ elapsedMs, rows: rows.length, interactive: interactive.length, background: background.length, verdict, rowsRaw: rows }, null, 2));
    } else {
      console.log(`elapsed: ${elapsedMs} ms`);
      console.log(`rows: ${rows.length} (interactive ${interactive.length}, background ${background.length})`);
      for (const row of rows) {
        console.log(`  ${row?.kind ?? '-'} status=${row?.status ?? '-'} state=${row?.state ?? '-'} waitingFor=${row?.waitingFor ?? '-'}`);
      }
      console.log(`verdict: ${verdict}`);
    }
  }
}

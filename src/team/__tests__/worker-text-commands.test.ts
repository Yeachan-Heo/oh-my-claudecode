import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildV2TaskInstruction } from '../runtime-v2.js';
import { generateWorkerOverlay } from '../worker-bootstrap.js';

// The free text of a report, a completion and a stop report reaches `omc team api` through a quoted here-document. Each command is
// copied from its instruction with its placeholder replaced by text that has shell syntax in it, then run in bash against a stub
// `omc`: the stub's standard input must be that text, byte for byte, and nothing in it may run.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const REPORTS_MODULE = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'team-worker-reports.mjs')).href;

const TEAM = 'team-alpha';
const WORKER = 'worker-1';
const TOKEN = '6f1d2c3e-9a8b-4c7d-8e9f-0a1b2c3d4e5f';
const TASK = { subject: 'Fix the parser', description: 'test fixture' };
const OVERLAY_PARAMS = {
  teamName: TEAM,
  workerName: WORKER,
  agentType: 'claude' as const,
  tasks: [{ id: '1', ...TASK }],
  cwd: '/tmp',
};
// Expanded by a shell, this text would create `pwned` in the working directory and run `id`.
const HAZARD = `$(touch pwned) \`id\` it's \\bfoo`;

// Keeps the arguments and the standard input of each call, and answers with an ok envelope.
const OMC_STUB = [
  '#!/bin/sh',
  'printf \'%s\\n\' "$*" > "$TEXT_COMMAND_CAPTURE/args"',
  'cat > "$TEXT_COMMAND_CAPTURE/stdin"',
  'echo \'{"ok":true,"data":{"ok":true}}\'',
  '',
].join('\n');

interface WorkerReports {
  workerStopReport: (data: Record<string, unknown>, env: NodeJS.ProcessEnv) => string | null;
}

interface TextSource {
  name: string;
  /** The instruction text that holds the command. */
  text: () => string;
  /** A text that marks the bash block of the command. */
  anchor: string;
  /** The placeholder the worker replaces with its own text. */
  placeholder: string;
}

let dir = '';
let workerStopReport: WorkerReports['workerStopReport'];

/** The body of the first fenced bash block of a text that contains `anchor`: the command as a worker copies it. */
function bashBlockWith(text: string, anchor: string): string {
  const block = [...text.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(match => match[1]!).find(body => body.includes(anchor));
  if (block === undefined) throw new Error(`no bash block contains ${anchor}`);
  return block;
}

/** The Stop text of a worker whose claimed task still runs: its stop report, with the finish command among its options. */
function stopReport(env: NodeJS.ProcessEnv = {}): string {
  const root = mkdtempSync(join(dir, 'team-'));
  mkdirSync(join(root, 'workers', WORKER), { recursive: true });
  mkdirSync(join(root, 'tasks'));
  writeFileSync(join(root, 'config.json'), JSON.stringify({ name: TEAM, lifecycle_state: 'active' }));
  writeFileSync(join(root, 'tasks', 'task-1.json'), JSON.stringify({
    id: '1',
    ...TASK,
    status: 'in_progress',
    owner: WORKER,
    claim: { owner: WORKER, token: TOKEN, leased_until: new Date(Date.now() + 15 * 60_000).toISOString() },
  }));
  const text = workerStopReport({}, {
    OMC_TEAM_WORKER_REPORTS: '1',
    OMC_TEAM_WORKER: `${TEAM}/${WORKER}`,
    OMC_TEAM_STATE_ROOT: root,
    ...env,
  });
  if (text === null) throw new Error('the Stop was released, so no stop report was written');
  return text;
}

const SOURCES: TextSource[] = [
  {
    name: 'the report of the worker overlay',
    text: () => generateWorkerOverlay(OVERLAY_PARAMS),
    anchor: '<message>',
    placeholder: '<message>',
  },
  {
    name: 'the completion of the worker overlay',
    text: () => generateWorkerOverlay(OVERLAY_PARAMS),
    anchor: '--text-stdin result',
    placeholder: '<what changed>',
  },
  {
    name: 'the completion of buildV2TaskInstruction',
    text: () => buildV2TaskInstruction(TEAM, WORKER, TASK, '1', 'claude'),
    anchor: '--text-stdin result',
    placeholder: '<what changed>',
  },
  {
    name: 'the completion of workerStopReport',
    text: stopReport,
    anchor: '--text-stdin result',
    placeholder: '<what changed>',
  },
];

/** Runs a command the way a worker does, with `omc` replaced by the stub, and returns what the stub received. */
function runAsWorker(command: string): { stdin: string; args: string } {
  const capture = mkdtempSync(join(dir, 'capture-'));
  const result = spawnSync('bash', ['-c', command], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      TEXT_COMMAND_CAPTURE: capture,
    },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return {
    stdin: readFileSync(join(capture, 'stdin'), 'utf8'),
    args: readFileSync(join(capture, 'args'), 'utf8'),
  };
}

describe.skipIf(process.platform === 'win32')('worker text commands run in bash', () => {
  beforeAll(async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'worker-text-commands-')));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'omc'), OMC_STUB);
    chmodSync(join(dir, 'bin', 'omc'), 0o755);
    ({ workerStopReport } = (await import(/* @vite-ignore */ REPORTS_MODULE)) as WorkerReports);
  });

  beforeEach(() => {
    // The prefix of every command is `omc` unless a plugin root is set and omc is missing from PATH.
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  for (const source of SOURCES) {
    it(`delivers the text of ${source.name} unchanged and runs nothing in it`, () => {
      const command = bashBlockWith(source.text(), source.anchor).replace(source.placeholder, () => HAZARD);
      // The text is the body of the here-document: the lines between its first line and the closing OMC_TEXT line.
      const text = command.split('\n').slice(1, -1).join('\n');
      expect(text).toContain(HAZARD);

      const received = runAsWorker(command);

      expect(received.args).toContain('--text-stdin');
      expect(received.stdin).toBe(`${text}\n`);
      expect(existsSync(join(dir, 'pwned'))).toBe(false);
    });
  }

  it('names the plugin bridge in every command of a stop report when omc is not on PATH', () => {
    const noOmc = join(dir, 'no-omc');
    mkdirSync(noOmc, { recursive: true });
    const text = stopReport({ CLAUDE_PLUGIN_ROOT: '/plugin-root', PATH: noOmc });
    const blocks = [...text.matchAll(/```bash\n([\s\S]*?)\n```/g)].map(match => match[1]!);

    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block.split('\n')[0]).toMatch(/^node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs team api /);
    }
  });
});

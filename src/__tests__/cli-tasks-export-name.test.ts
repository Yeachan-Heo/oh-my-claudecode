/**
 * Reproduction of the cli:tasks finding (review range 72-104, s5959-n2): `omc tasks export` without a name overwrites a
 * hand-written TODO.md. The correct behavior is a refusal that leaves the file as it was.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as L from '../../scripts/lib/jev-task-list.mjs';
import { tasksCommand } from '../cli/commands/tasks.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';

let TMP: string;
let LOGS: string;
let CWD: string;
let counter = 0;

const env = () => ({ OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS });
const todo = () => join(CWD, 'TODO.md');

function saveList(sid: string, items: Array<Record<string, unknown>>) {
  return L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { items } }, env());
}

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-s5959n2-tasks-'));
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  const dir = join(TMP, `case-${++counter}`);
  LOGS = join(dir, 'logs');
  CWD = join(dir, 'project');
  mkdirSync(CWD, { recursive: true });
});

describe('omc tasks export without a name', () => {
  it('refuses to overwrite a TODO.md that is not in OMC list format and leaves it unchanged', async () => {
    const sid = `s5959n2-tasks-${process.pid}-${counter}`;
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    const handWritten = 'Moje notatki z rozmowy\nNie nadpisuj mnie\n';
    writeFileSync(todo(), handWritten);

    const result = await tasksCommand(['export'], { cwd: CWD, processEnv: env(), settings: {}, session: sid });

    expect(result.code).toBe(1);
    expect(readFileSync(todo(), 'utf8')).toBe(handWritten);
  });

  it('overwrites a hand-written TODO.md when force is set', async () => {
    const sid = `s5959n2-tasks-force-${process.pid}-${counter}`;
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    writeFileSync(todo(), 'Moje notatki\n');

    const result = await tasksCommand(['export'], { cwd: CWD, processEnv: env(), settings: {}, session: sid, force: true });

    expect(result.code).toBe(0);
    expect(readFileSync(todo(), 'utf8')).toContain('Alpha');
    expect(readFileSync(todo(), 'utf8')).not.toContain('Moje notatki');
  });

  it('overwrites a hand-written TODO.md through the CLI parser when --force is given', async () => {
    const sid = `s5959n2-tasks-cli-${process.pid}-${counter}`;
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    writeFileSync(todo(), 'Moje notatki\n');

    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../cli/index.js');
    vi.unstubAllEnvs();
    vi.stubEnv('OMC_TASK_LIST', '1');
    vi.stubEnv('OMC_TASK_LIST_LOG_DIR', LOGS);
    vi.spyOn(process, 'cwd').mockReturnValue(CWD);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['node', 'omc', 'tasks', 'export', '--force', '-s', sid], { from: 'node' });
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }

    expect(readFileSync(todo(), 'utf8')).toContain('Alpha');
    expect(readFileSync(todo(), 'utf8')).not.toContain('Moje notatki');
  });
});

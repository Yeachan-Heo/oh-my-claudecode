/**
 * Tool error class in the session trace (OMC_TOOL_ERROR_TRACE=1): classifyToolError() in scripts/lib/tool-error-class.mjs
 * and the tool_error replay event that post-tool-use-failure.mjs writes. Without the variable the hook writes no event.
 * The hook imports the built flow tracer from dist/, so the run that executes this file needs `npm run build` first.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const EOF_TEXT = "/usr/bin/bash: -c: line 60: unexpected EOF while looking for matching `''";

describe('classifyToolError', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let lib: any;
  beforeAll(async () => {
    lib = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'tool-error-class.mjs')).href);
  });

  it('classes the failures of the built-in tools by their text', () => {
    expect(lib.classifyToolError('Read', 'File does not exist.')).toEqual({ error_class: 'not_found' });
    expect(lib.classifyToolError('Bash', 'Command timed out after 120000ms')).toEqual({ error_class: 'timeout' });
    expect(lib.classifyToolError('Edit', 'EACCES: permission denied, open /x')).toEqual({ error_class: 'permission_denied' });
    expect(lib.classifyToolError('Write', "The user doesn't want to proceed with this tool use. The tool use was rejected.")).toEqual({ error_class: 'user_rejected' });
    expect(lib.classifyToolError('Grep', 'pattern is invalid: missing required parameter')).toEqual({ error_class: 'invalid_input' });
    expect(lib.classifyToolError('Bash', 'Exit code 2\nsomething went wrong')).toEqual({ error_class: 'exit_nonzero' });
  });

  it('classes MCP tools and anything else', () => {
    expect(lib.classifyToolError('mcp__plugin__search', 'connection refused')).toEqual({ error_class: 'mcp_error' });
    expect(lib.classifyToolError('Glob', 'something odd happened')).toEqual({ error_class: 'other' });
  });

  it('classes an interrupted call as interrupted whatever its text says', () => {
    expect(lib.classifyToolError('Bash', 'Command timed out after 120000ms', { isInterrupt: true })).toEqual({ error_class: 'interrupted' });
  });

  it('keeps a shell-checks class of a Bash result as the subclass', () => {
    expect(lib.classifyToolError('Bash', `Exit code 2\n${EOF_TEXT}`)).toEqual({ error_class: 'exit_nonzero', shell_class: 'unexpected-eof' });
    expect(lib.classifyToolError('Read', `Exit code 2\n${EOF_TEXT}`)).toEqual({ error_class: 'exit_nonzero' });
  });

  it('cuts the excerpt to 200 characters on one line, with secrets masked', () => {
    const key = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const excerpt = lib.toolErrorExcerpt(`first line ${key}\n${'x'.repeat(400)}`);
    expect(excerpt).not.toContain(key);
    expect(excerpt).not.toContain('\n');
    expect(excerpt.length).toBeLessThanOrEqual(200);
    expect(excerpt.startsWith('first line ')).toBe(true);
  });
});

describe('tool_error events from post-tool-use-failure.mjs', () => {
  let cwd: string;
  let counter = 0;
  const session = () => `tool-error-${process.pid}-${++counter}`;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'tool-error-trace-'));
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'ignore' });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  function findFiles(dir: string, name: string): string[] {
    if (!existsSync(dir)) return [];
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) found.push(...findFiles(path, name));
      else if (entry.name === name) found.push(path);
    }
    return found;
  }

  function runFailure(input: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'post-tool-use-failure.mjs')], {
      input: JSON.stringify({ hook_event_name: 'PostToolUseFailure', tool_input: {}, cwd, ...input }),
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: cwd,
        USERPROFILE: cwd,
        XDG_CONFIG_HOME: join(cwd, 'config'),
        CLAUDE_CONFIG_DIR: join(cwd, 'claude'),
        NODE_NO_WARNINGS: '1',
        OMC_DISABLE_MULTIREPO: '1',
        ...extraEnv,
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/"continue":\s*true/);
  }

  function toolErrors(sid: string) {
    const files = findFiles(cwd, `agent-replay-${sid}.jsonl`);
    if (files.length === 0) return [];
    return readFileSync(files[0], 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === 'tool_error');
  }

  const on = { OMC_TOOL_ERROR_TRACE: '1' };

  it('writes one tool_error event with the class, the tool and the excerpt', () => {
    const sid = session();
    runFailure({ tool_name: 'Read', error: 'File does not exist.', session_id: sid }, on);
    const events = toolErrors(sid);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ agent: 'system', tool: 'Read', error_class: 'not_found', error_excerpt: 'File does not exist.' });
  });

  it('classes a Bash timeout as timeout and a Bash result with a shell error with its subclass', () => {
    const sid = session();
    runFailure({ tool_name: 'Bash', tool_input: { command: 'sleep 999' }, error: 'Command timed out after 120000ms', session_id: sid }, on);
    runFailure({ tool_name: 'Bash', tool_input: { command: 'ls' }, error: `Exit code 2\n${EOF_TEXT}`, session_id: sid }, on);
    const events = toolErrors(sid);
    expect(events.map((event) => event.error_class)).toEqual(['timeout', 'exit_nonzero']);
    expect(events[1].shell_class).toBe('unexpected-eof');
  });

  it('classes an interrupt as interrupted and still writes the event', () => {
    const sid = session();
    runFailure({ tool_name: 'Bash', tool_input: { command: 'sleep 999' }, error: 'Command was interrupted', is_interrupt: true, session_id: sid }, on);
    expect(toolErrors(sid).map((event) => event.error_class)).toEqual(['interrupted']);
  });

  it('never puts a secret from the error text into the excerpt', () => {
    const sid = session();
    const key = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    runFailure({ tool_name: 'Read', error: `Request failed with key ${key}`, session_id: sid }, on);
    const events = toolErrors(sid);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain(key);
  });

  it('writes no tool_error event without OMC_TOOL_ERROR_TRACE=1', () => {
    const sid = session();
    runFailure({ tool_name: 'Read', error: 'File does not exist.', session_id: sid });
    runFailure({ tool_name: 'Read', error: 'File does not exist.', session_id: sid }, { OMC_TOOL_ERROR_TRACE: '0' });
    expect(toolErrors(sid)).toEqual([]);
  });
});

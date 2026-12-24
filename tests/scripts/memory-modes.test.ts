import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findBundledModesDir, resolveMode } from '../../scripts/lib/memory-modes.mjs';
import { runObserver } from '../../scripts/lib/observer.mjs';
import {
  appendEvent,
  closeEvents,
  observationRows,
  openEvents,
} from '../../scripts/lib/observation-store.mjs';
import { autoMemoryDir, projectMemoryRootOf } from '../../scripts/lib/auto-memory-store.mjs';
import { runRebuild } from '../../scripts/auto-memory.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const template = (name: string) => JSON.parse(readFileSync(new URL(`../../templates/memory-modes/${name}.json`, import.meta.url), 'utf8'));

const observationXml = (type: string, title: string) =>
  `<observation><type>${type}</type><title>${title}</title><narrative>why</narrative><files>src/a.ts</files><concepts>pattern</concepts></observation>`;

const answer = (text: string) => ({ code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: text }), stderr: '', error: null, timedOut: false });

const noOff = async () => false;

describe('memory modes', () => {
  let root: string;
  let cwd: string;
  let configDir: string;
  let savedStateDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-memory-modes-'));
    cwd = join(root, 'project');
    mkdirSync(cwd);
    configDir = join(root, 'config');
    savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(root, 'state');
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const writeProjectFile = (text: string) => {
    mkdirSync(join(cwd, '.omc'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'memory-mode.json'), text);
  };

  const modesLog = async () => readFileSync(join(await resolveOmcStateRoot(cwd), 'memory', 'modes.log'), 'utf8');

  it('takes the role from code, the types from code--chill and the language from pl', async () => {
    const mode = await resolveMode({ cwd, env: { OMC_MEMORY_MODE: 'code--chill--pl' }, configDir });

    expect(mode).toMatchObject({
      id: 'code--chill--pl',
      source: 'env',
      role: template('code').role,
      types: template('code--chill').types,
      language: 'Polish',
    });
  });

  it('lets the project file win over OMC_MEMORY_MODE', async () => {
    writeProjectFile('{"mode":"knowledge"}');

    const mode = await resolveMode({ cwd, env: { OMC_MEMORY_MODE: 'code' }, configDir });

    expect(mode).toMatchObject({ id: 'knowledge', source: 'project', role: template('knowledge').role });
  });

  it('uses OMC_MEMORY_MODE when the project file is broken, and logs it', async () => {
    writeProjectFile('{');

    const mode = await resolveMode({ cwd, env: { OMC_MEMORY_MODE: 'knowledge' }, configDir });

    expect(mode).toMatchObject({ id: 'knowledge', source: 'env' });
    expect(await modesLog()).toContain('memory-mode.json');
  });

  it('finds the bundled templates from the packaged bridge folder and from scripts/lib', () => {
    // The released package has bridge/cli.cjs one folder below its root, where templates/memory-modes sits.
    const pkg = join(root, 'pkg');
    mkdirSync(join(pkg, 'bridge'), { recursive: true });
    mkdirSync(join(pkg, 'templates', 'memory-modes'), { recursive: true });

    expect(findBundledModesDir(join(pkg, 'bridge'))).toBe(join(pkg, 'templates', 'memory-modes'));
    expect(existsSync(join(findBundledModesDir(fileURLToPath(new URL('../../scripts/lib', import.meta.url))), 'code.json'))).toBe(true);
  });

  it('ignores a user file named as a bundled mode and logs it', async () => {
    mkdirSync(join(configDir, 'memory', 'modes'), { recursive: true });
    writeFileSync(join(configDir, 'memory', 'modes', 'code.json'), JSON.stringify({ role: 'user role', types: ['note'], concepts: ['pattern'] }));

    const mode = await resolveMode({ cwd, env: { OMC_MEMORY_MODE: 'code' }, configDir });

    expect(mode.role).toBe(template('code').role);
    expect(await modesLog()).toContain('code.json');
  });

  it('reads a project file again on the next call, without a restart', async () => {
    writeProjectFile('{"mode":"knowledge"}');
    expect((await resolveMode({ cwd, env: {}, configDir })).id).toBe('knowledge');

    writeProjectFile('{"mode":"code"}');

    expect((await resolveMode({ cwd, env: {}, configDir })).id).toBe('code');
  });

  it('loads a user mode that inherits the bundled code parent', async () => {
    mkdirSync(join(configDir, 'memory', 'modes'), { recursive: true });
    writeFileSync(join(configDir, 'memory', 'modes', 'code--notes.json'), JSON.stringify({ types: ['decision'], concepts: ['pattern'] }));

    const mode = await resolveMode({ cwd, env: { OMC_MEMORY_MODE: 'code--notes' }, configDir });

    expect(mode).toMatchObject({ id: 'code--notes', types: ['decision'], role: template('code').role });
  });

  it('falls back to the default mode when OMC_MEMORY_MODE names no mode, and logs it', async () => {
    const mode = await resolveMode({ cwd, env: { OMC_MEMORY_MODE: 'no-such-mode' }, configDir });

    expect(mode).toMatchObject({ id: 'code', source: 'default' });
    expect(await modesLog()).toContain('no-such-mode');
  });

  describe('observer', () => {
    let omcRoot: string;

    beforeEach(() => {
      omcRoot = join(root, 'omc');
      const db = openEvents(omcRoot)!;
      try {
        appendEvent(db, { session: 's1', ts: 1000, tool: 'Bash', paths: null, command: 'npm test', exit_code: 0, result_tail: '' });
      } finally {
        closeEvents(db);
      }
    });

    const storedTypes = () => {
      const db = openEvents(omcRoot, { create: false })!;
      try {
        return observationRows(db, 50).map((row) => row.type);
      } finally {
        closeEvents(db);
      }
    };

    it('drops an observation whose type the code mode does not list', async () => {
      const runModel = vi.fn(async () => answer(`${observationXml('person', 'Owner')}${observationXml('decision', 'Cache key')}`));

      await runObserver({
        omcRoot,
        directory: cwd,
        env: { OMC_OBSERVATIONS: '1', OMC_MEMORY_MODE: 'code' },
        runModel,
        isOff: noOff,
      });

      expect(storedTypes()).toEqual(['decision']);
      expect(runModel.mock.calls[0][0].role).toContain(template('code').role);
    });

    it('keeps every observation type when no mode is chosen', async () => {
      const runModel = vi.fn(async () => answer(observationXml('person', 'Owner')));

      await runObserver({ omcRoot, directory: cwd, env: { OMC_OBSERVATIONS: '1' }, runModel, isOff: noOff });

      expect(storedTypes()).toEqual(['person']);
    });
  });
});

describe('autonomous memory mode', () => {
  it.skipIf(process.platform === 'win32')('gives the rebuild the role of the chosen mode and names the mode in the summary', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-auto-mode-'));
    const savedStateDir = process.env.OMC_STATE_DIR;
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.OMC_STATE_DIR = join(root, 'state');
    try {
      const project = join(root, 'project');
      mkdirSync(project);
      execFileSync('git', ['init', '--quiet', project]);
      const projectDir = realpathSync(project);
      // An idle session of the project (two days old), in the transcript folder Claude Code uses for it.
      const claudeDir = join(root, 'claude');
      // projectTranscriptDir reads this variable in the test process; the global setup clears it.
      process.env.CLAUDE_CONFIG_DIR = claudeDir;
      const transcripts = join(claudeDir, 'projects', projectDir.replace(/[^A-Za-z0-9]/g, '-'));
      mkdirSync(transcripts, { recursive: true });
      const transcript = join(transcripts, 'session-1.jsonl');
      writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the cache key' }, sessionId: 'session-1' })}\n`);
      const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
      utimesSync(transcript, twoDaysAgo, twoDaysAgo);
      // A fake claude: it appends its arguments and its prompt to a log and answers with one result line.
      const log = join(root, 'calls.log');
      const fake = join(root, 'fake-claude');
      writeFileSync(fake, [
        '#!/bin/sh',
        `printf '%s\\n' "$@" >> '${log}'`,
        `/bin/cat >> '${log}'`,
        'echo \'{"type":"result","is_error":false,"result":"Summary text.","total_cost_usd":0}\'',
      ].join('\n') + '\n', { mode: 0o755 });

      const report = await runRebuild({
        project,
        env: { ...process.env, OMC_AUTO_MEMORY: '1', OMC_MEMORY_MODE: 'code--pl', OMC_CLAUDE_CHILD_BIN: fake, CLAUDE_CONFIG_DIR: claudeDir },
      });

      expect(report).toMatchObject({ status: 'ok', extracted: 1, summary: true });
      // Each call (extraction, then summary) passes the role once, so the phrase is logged twice; a phase without it fails here.
      expect(readFileSync(log, 'utf8').split('Write observations and summaries in Polish.').length - 1).toBe(2);
      const summary = join(autoMemoryDir(await resolveOmcStateRoot(project), projectMemoryRootOf(project)), 'memory_summary.md');
      expect(readFileSync(summary, 'utf8').split('\n')[0]).toBe('Mode: code--pl');
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

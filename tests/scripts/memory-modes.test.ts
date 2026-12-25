import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMode } from '../../scripts/lib/memory-modes.mjs';
import { runObserver } from '../../scripts/lib/observer.mjs';
import {
  appendEvent,
  closeEvents,
  observationRows,
  openEvents,
} from '../../scripts/lib/observation-store.mjs';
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

  it('uses the global mode when the project file is broken, and logs it', async () => {
    writeProjectFile('{');

    const mode = await resolveMode({ cwd, env: {}, configDir });

    expect(mode.id).toBe('code');
    expect(await modesLog()).toContain('memory-mode.json');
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

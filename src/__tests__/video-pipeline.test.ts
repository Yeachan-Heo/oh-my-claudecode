import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitTaskString } from '../cli/commands/team.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = join(REPO_ROOT, 'skills', 'video-pipeline');
const CHECKER = join(SKILL_DIR, 'scripts', 'check-requirements.mjs');
const IS_WINDOWS = process.platform === 'win32';
const STUB_BINARY = IS_WINDOWS ? 'ffmpeg.exe' : 'ffmpeg';

const BRIEF = [
  '# Video Brief — Test',
  '',
  '```yaml',
  'requires:',
  '  env: [ELEVENLABS_API_KEY]',
  '  bin: [ffmpeg]',
  '```',
  '',
].join('\n');

const BLOCK_BRIEF = [
  '# Video Brief — Block',
  '',
  '```yaml',
  'requires:',
  '  env:',
  '    - ELEVENLABS_API_KEY',
  '    - OPENAI_API_KEY',
  '  bin:',
  '    - ffmpeg',
  '    - ffprobe',
  '```',
  '',
].join('\n');

function readSkillFile(relative: string): string {
  return readFileSync(join(SKILL_DIR, relative), 'utf8');
}

describe('video-pipeline requirement check', () => {
  let work: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'omc-video-pipeline-'));
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  function binDirWithBinaries(names: string[]): string {
    const dir = join(work, 'bin');
    mkdirSync(dir, { recursive: true });
    for (const name of names) {
      const stub = join(dir, `${name}${IS_WINDOWS ? '.exe' : ''}`);
      writeFileSync(stub, '');
      if (!IS_WINDOWS) chmodSync(stub, 0o755);
    }
    return dir;
  }

  function binDirWithStub(): string {
    const dir = join(work, 'bin');
    mkdirSync(dir);
    const stub = join(dir, STUB_BINARY);
    writeFileSync(stub, '');
    if (!IS_WINDOWS) chmodSync(stub, 0o755);
    return dir;
  }

  function emptyBinDir(): string {
    const dir = join(work, 'empty-bin');
    mkdirSync(dir);
    return dir;
  }

  function runCheckerWithBrief(brief: string, pathDir: string, env: Record<string, string>) {
    const path = join(work, 'brief.md');
    writeFileSync(path, brief);
    return spawnSync(process.execPath, [CHECKER, path], {
      encoding: 'utf8',
      env: { ...(IS_WINDOWS && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), PATH: pathDir, ...env },
    });
  }

  function runChecker(pathDir: string, env: Record<string, string>) {
    return runCheckerWithBrief(BRIEF, pathDir, env);
  }

  it('runs from a standalone-copied skill directory without the repo scripts tree', () => {
    const copiedSkill = join(work, 'skills', 'video-pipeline');
    cpSync(SKILL_DIR, copiedSkill, { recursive: true });

    const result = spawnSync(process.execPath, [join(copiedSkill, 'scripts', 'check-requirements.mjs')], { encoding: 'utf8' });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('usage: check-requirements.mjs');
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
  });

  it('exits 1 and names the missing env variable when it is unset, without naming present binaries', () => {
    const result = runChecker(binDirWithStub(), {});

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('ELEVENLABS_API_KEY');
    expect(result.stdout).not.toContain('ffmpeg');
  });

  it('exits 0 when the env variable is set, listed for the workers, and the binary is on PATH', () => {
    const result = runChecker(binDirWithStub(), { ELEVENLABS_API_KEY: 'x', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY' });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('requirements ok');
  });

  it('exits 1 and names the missing passthrough when the env variable is set but not listed in OMC_TEAM_WORKER_ENV_PASSTHROUGH', () => {
    const secret = 'secret-value-must-not-appear-passthrough-9d1c';
    const result = runChecker(binDirWithStub(), { ELEVENLABS_API_KEY: secret, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'OTHER_VAR' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('missing passthrough: ELEVENLABS_API_KEY');
    expect(result.stdout).not.toContain('missing env');
    expect(result.stdout).not.toContain(secret);
  });

  it('accepts the passthrough list with spaces around the names', () => {
    const result = runChecker(binDirWithStub(), { ELEVENLABS_API_KEY: 'x', OMC_TEAM_WORKER_ENV_PASSTHROUGH: ' OTHER_VAR , ELEVENLABS_API_KEY ' });

    expect(result.status).toBe(0);
  });

  it('names a missing binary and exits 1 even when the env variable is set and listed', () => {
    const result = runChecker(emptyBinDir(), { ELEVENLABS_API_KEY: 'x', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('ffmpeg');
    expect(result.stdout).not.toContain('ELEVENLABS_API_KEY');
  });

  it('accepts multi-item env and bin block lists when all are present', () => {
    const result = runCheckerWithBrief(BLOCK_BRIEF, binDirWithBinaries(['ffmpeg', 'ffprobe']), {
      ELEVENLABS_API_KEY: 'x', OPENAI_API_KEY: 'y',
      OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY,OPENAI_API_KEY',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('requirements ok');
  });

  it('names every missing env and binary from a multi-item block list', () => {
    const result = runCheckerWithBrief(BLOCK_BRIEF, binDirWithBinaries(['ffmpeg']), {
      ELEVENLABS_API_KEY: 'x',
      OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY',
    });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('missing env: OPENAI_API_KEY');
    expect(result.stdout).toContain('missing bin: ffprobe');
    expect(result.stdout).not.toContain('missing env: ELEVENLABS_API_KEY');
    expect(result.stdout).not.toContain('missing bin: ffmpeg');
  });

  it('skips comment-only lines between requires: and indented entries', () => {
    const brief = BLOCK_BRIEF
      .replace('  env:', '# credential names\n  env:')
      .replace('  bin:', '  # binary names\n  bin:');
    const missing = runCheckerWithBrief(brief, binDirWithBinaries(['ffmpeg']), {
      ELEVENLABS_API_KEY: 'x',
      OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY',
    });
    expect(missing.status, missing.stderr).toBe(1);
    expect(missing.stdout).toContain('missing env: OPENAI_API_KEY');
    expect(missing.stdout).toContain('missing bin: ffprobe');
    expect(missing.stdout).not.toContain('requirements ok');

    const ready = runCheckerWithBrief(brief, binDirWithBinaries(['ffmpeg', 'ffprobe']), {
      ELEVENLABS_API_KEY: 'x', OPENAI_API_KEY: 'y',
      OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY,OPENAI_API_KEY',
    });
    expect(ready.status, ready.stderr).toBe(0);
    expect(ready.stdout).toContain('requirements ok');
  });

  it('rejects malformed block-list entries with exit 2', () => {
    const malformed = [
      [BLOCK_BRIEF.replace('    - OPENAI_API_KEY', '    - 9BAD'), 'env entry 2 is not a variable name'],
      [BLOCK_BRIEF.replace('    - ffprobe', '    - ../ffprobe'), 'bin entry 2 is not a binary name'],
      [BLOCK_BRIEF.replace('    - ffprobe', '    ffprobe'), 'expected "env:", "bin:" or a list item'],
    ];
    for (const [brief, error] of malformed) {
      const result = runCheckerWithBrief(brief, binDirWithBinaries(['ffmpeg']), {
        ELEVENLABS_API_KEY: 'x', OPENAI_API_KEY: 'y',
        OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY,OPENAI_API_KEY',
      });

      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain(error);
      expect(result.stdout).not.toContain('requirements ok');
    }
  });

  it('never prints the value of a set env variable', () => {
    const secret = 'secret-value-must-not-appear-7f3a';
    const result = runChecker(emptyBinDir(), { ELEVENLABS_API_KEY: secret });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('ffmpeg');
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
  });

  it('exits 2 and names the missing block when the brief has no requires: header at column 0', () => {
    writeFileSync(join(work, 'indented.md'), BRIEF.replace('\nrequires:\n', '\n  requires:\n'));
    const result = spawnSync(process.execPath, [CHECKER, join(work, 'indented.md')], {
      encoding: 'utf8',
      env: { PATH: binDirWithStub(), ELEVENLABS_API_KEY: 'x', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY' },
    });

    expect(result.status).toBe(2);
    expect(result.stdout).not.toContain('requirements ok');
    expect(result.stderr).toContain('no requires: block');
  });

  it('reads a requires: header with a trailing comment', () => {
    writeFileSync(join(work, 'commented.md'), BRIEF.replace('requires:', 'requires:   # names only'));
    const result = spawnSync(process.execPath, [CHECKER, join(work, 'commented.md')], {
      encoding: 'utf8',
      env: { PATH: binDirWithStub(), ELEVENLABS_API_KEY: 'x', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'ELEVENLABS_API_KEY' },
    });

    expect(result.status).toBe(0);
  });

  it('tells the director to pass the same passthrough names to the check and to the team start', () => {
    const text = readSkillFile('SKILL.md');
    const check = /OMC_TEAM_WORKER_ENV_PASSTHROUGH=NAME1,NAME2 node /.test(text);
    const start = /OMC_TEAM_WORKER_ENV_PASSTHROUGH=NAME1,NAME2 omc team \d+:claude:executor --json/.test(text);

    expect(check).toBe(true);
    expect(start).toBe(true);
  });

  it('describes the role library with director, renderer and editor and the team and anti-pattern sections', () => {
    const text = readSkillFile('references/role-archetypes.md');

    for (const role of ['director', 'renderer', 'editor']) {
      expect(text).toMatch(new RegExp(`^### ${role}$`, 'm'));
    }
    expect(text).toMatch(/^## Composing teams/m);
    expect(text).toMatch(/^## Anti-patterns/m);
  });

  it('lists every role output file in that role row of the role table', () => {
    const lines = readSkillFile('references/role-archetypes.md').split('\n');
    const outputsByRole = new Map<string, string[]>();
    let currentRole: string | undefined;
    for (const line of lines) {
      const heading = /^### (\S+)$/.exec(line);
      if (heading) {
        currentRole = heading[1];
        continue;
      }
      if (currentRole && line.startsWith('- **Outputs:**')) {
        outputsByRole.set(currentRole, [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]));
      }
    }
    const rowByRole = new Map<string, string>();
    for (const line of lines) {
      const row = /^\| `?([a-z][a-z-]*)`? \|/.exec(line);
      if (row) rowByRole.set(row[1], line);
    }

    expect(outputsByRole.size).toBeGreaterThan(0);
    for (const [role, outputs] of outputsByRole) {
      const row = rowByRole.get(role);
      expect(row, `${role} has a row in the role table`).toBeDefined();
      for (const file of outputs) {
        expect(row, `${role} output ${file} appears in its table row`).toContain(file);
      }
    }
  });

  it('points only at references, assets and scripts files that exist', () => {
    const text = readSkillFile('SKILL.md');
    const paths = new Set([...text.matchAll(/\b((?:references|assets|scripts)\/[A-Za-z0-9._/-]+\.[a-z]+)/g)].map((m) => m[1]));

    expect(paths.size).toBeGreaterThan(0);
    for (const path of paths) {
      expect(existsSync(join(SKILL_DIR, path)), `${path} exists`).toBe(true);
    }
  });

  it('starts each phase with one numbered scope per worker, which the start splits into those scopes', () => {
    const text = readSkillFile('SKILL.md');
    const start = text.slice(text.indexOf('### 5. Start'), text.indexOf('### 6.'));
    const command = /omc team (\d+):claude:executor --json "([^"]*)"/.exec(start);

    expect(command).not.toBeNull();
    const launch = command![2];
    expect(splitTaskString(launch).strategy).toBe('numbered');
    expect(splitTaskString(launch).subtasks).toHaveLength(Number(command![1]));
  });

  it('creates no task after start and names no blocked_by: a worker that exits cannot pick one up', () => {
    for (const file of ['SKILL.md', 'references/monitoring.md', 'references/role-archetypes.md', 'assets/brief.md.tmpl']) {
      const text = readSkillFile(file);
      expect(text, file).not.toContain('create-task');
      expect(text, file).not.toContain('blocked_by');
    }
  });

  it('does not tell a worker that its role file is named by a task it may never receive', () => {
    expect(readSkillFile('SKILL.md')).not.toContain('Your task names your role file');
  });

  it('never starts the writer in the same phase as the renderers that need its script', () => {
    const text = readSkillFile('SKILL.md');
    const start = text.slice(text.indexOf('### 5. Start'), text.indexOf('### 6.'));
    const launch = /omc team \d+:claude:executor --json "([^"]*)"/.exec(start);

    expect(launch).not.toBeNull();
    expect(launch![1].includes('Writer role') && launch![1].includes('Renderer role')).toBe(false);
  });

  it('states the phase order in step 6 and says a renderer line lists every scene it owns', () => {
    const text = readSkillFile('SKILL.md');
    const next = text.slice(text.indexOf('### 6.'), text.indexOf('### 7.'));

    expect(next).toContain('pre-production (writer, storyboarder, visual-designer, music-supervisor)');
    expect(next).toContain('then render and audio');
    expect(next).toMatch(/renderer line lists every scene it owns/);
  });

  it('credits the hermes-agent source of the skill in docs/CREDITS.md with its MIT notice', () => {
    const credits = readFileSync(join(SKILL_DIR, '..', '..', 'docs', 'CREDITS.md'), 'utf8');
    const row = credits.split('\n').find((line) => line.includes('video-pipeline'));

    expect(row).toBeDefined();
    expect(row).toContain('optional-skills/creative/kanban-video-orchestrator');
    expect(row).toContain('MIT');
    expect(row).toContain('Copyright (c) 2025 Nous Research');
  });
});

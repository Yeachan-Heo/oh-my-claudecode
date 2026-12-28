import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
// The CLI runs from the project directory, so the tsx loader is given as an absolute URL.
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx/esm')).href;

function runCli(args: string[], projectDir: string, configHome: string) {
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, ...args], {
    cwd: projectDir,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: configHome,
      OMC_MODEL_PROFILE: '',
      CLAUDE_CONFIG_DIR: join(projectDir, '.claude-home'),
    },
    encoding: 'utf-8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('omc model-profile (CLI)', () => {
  it('lists profiles, marks the active one, and reports the active main model in omc config', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-cli-model-profile-'));
    try {
      const configHome = join(root, 'config');
      mkdirSync(join(configHome, 'claude-omc'), { recursive: true });
      writeFileSync(
        join(configHome, 'claude-omc', 'config.jsonc'),
        '{ "activeModelProfile": "daily", "modelProfiles": { "eco": { "main": "haiku" }, "daily": { "main": "sonnet" } } }',
      );

      const list = runCli(['model-profile', '--list'], root, configHome);
      expect(list.status).toBe(0);
      expect(list.stdout).toContain('* daily (main: sonnet)');
      expect(list.stdout).toContain('  eco (main: haiku)');

      const config = runCli(['config'], root, configHome);
      expect(config.status).toBe(0);
      expect(config.stdout).toContain('Active model profile: daily (main: sonnet)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('--use with an unknown name exits 2 with the names and leaves the config unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-cli-model-profile-use-'));
    try {
      const configHome = join(root, 'config');
      const userConfig = join(configHome, 'claude-omc', 'config.jsonc');
      mkdirSync(join(configHome, 'claude-omc'), { recursive: true });
      const original = '{ "modelProfiles": { "eco": { "main": "haiku" } } }';
      writeFileSync(userConfig, original);

      const result = runCli(['model-profile', 'missing', '--use'], root, configHome);

      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/missing[\s\S]*eco/);
      expect(readFileSync(userConfig, 'utf-8')).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

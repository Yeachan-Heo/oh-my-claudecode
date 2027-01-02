// Tests of the OMC_GIT_NO_PROMPTS defaults in scripts/lib/non-interactive-env.mjs: with the flag set to exactly '1', git and ssh do not
// open a password window or wait for a passphrase. Without the flag the file gets the same lines as before.
// The probe reads a git config file given by GIT_CONFIG_GLOBAL, so the host git configuration does not change the result.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureNonInteractiveEnv, noPromptDefaults } from '../../scripts/lib/non-interactive-env.mjs';

const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `omc-no-prompts-${prefix}-`)));
  created.push(dir);
  return dir;
}

function gitConfig(content: string): string {
  const file = join(tempDir('config'), 'gitconfig');
  writeFileSync(file, content);
  return file;
}

// The environment the hook sees: the flag set to '1', a git configuration file, and the extra names of the case.
// A case that tests another flag value passes it in `extra`; a case without the flag deletes it from the result.
function hookEnv(config: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
    OMC_GIT_NO_PROMPTS: '1',
    ...extra,
  };
}

// A repository whose local configuration holds one setting. The defaults are read for this directory when it is given as cwd.
function repoWithSetting(prefix: string, key: string, value: string): string {
  const repo = join(tempDir(prefix), 'repo');
  const env = hookEnv(gitConfig(''));
  execFileSync('git', ['init', '-q', repo], { env });
  execFileSync('git', ['config', key, value], { cwd: repo, env });
  return repo;
}

const EMPTY_CONFIG = '';
const NO_PROMPT_PAIRS: Array<[string, string]> = [
  ['GIT_TERMINAL_PROMPT', '0'],
  ['GCM_INTERACTIVE', 'never'],
  ['GIT_ASKPASS', ''],
  ['SSH_ASKPASS', ''],
  ['SSH_ASKPASS_REQUIRE', 'force'],
];

describe('noPromptDefaults', () => {
  it.each([{}, { OMC_GIT_NO_PROMPTS: '' }, { OMC_GIT_NO_PROMPTS: '0' }, { OMC_GIT_NO_PROMPTS: 'true' }])(
    'returns no pairs unless OMC_GIT_NO_PROMPTS is exactly 1 (%j)',
    (env) => {
      expect(noPromptDefaults({ PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: gitConfig(EMPTY_CONFIG), ...env })).toEqual([]);
    },
  );

  it('returns the five pairs when the process has none of them', () => {
    expect(noPromptDefaults(hookEnv(gitConfig(EMPTY_CONFIG)))).toEqual(NO_PROMPT_PAIRS);
  });

  it('leaves out GIT_ASKPASS when core.askPass is set', () => {
    const pairs = noPromptDefaults(hookEnv(gitConfig('[core]\n\taskPass = /usr/bin/my-askpass\n')));
    expect(pairs.map(([name]) => name)).toEqual(['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE']);
  });

  it('leaves out GIT_ASKPASS, SSH_ASKPASS and SSH_ASKPASS_REQUIRE when SSH_ASKPASS is set', () => {
    const pairs = noPromptDefaults(hookEnv(gitConfig(EMPTY_CONFIG), { SSH_ASKPASS: '/x' }));
    expect(pairs.map(([name]) => name)).toEqual(['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE']);
  });

  it('counts an empty value as set', () => {
    const pairs = noPromptDefaults(hookEnv(gitConfig(EMPTY_CONFIG), { SSH_ASKPASS: '' }));
    expect(pairs.map(([name]) => name)).toEqual(['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE']);
  });

  it('reads core.askPass of the repository at cwd', () => {
    const repo = repoWithSetting('askpass-repo', 'core.askPass', '/usr/bin/my-askpass');
    const pairs = noPromptDefaults(hookEnv(gitConfig(EMPTY_CONFIG)), repo);
    expect(pairs.map(([name]) => name)).toEqual(['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE']);
  });

  it('leaves out GCM_INTERACTIVE when the user sets it', () => {
    const pairs = noPromptDefaults(hookEnv(gitConfig(EMPTY_CONFIG), { GCM_INTERACTIVE: 'auto' }));
    expect(pairs.map(([name]) => name)).not.toContain('GCM_INTERACTIVE');
    expect(pairs).toHaveLength(4);
  });
});

describe('ensureNonInteractiveEnv with OMC_GIT_NO_PROMPTS', () => {
  it('writes one line for each credential default the process does not have', () => {
    const file = join(tempDir('flag'), 'claude-env');
    ensureNonInteractiveEnv(file, hookEnv(gitConfig(EMPTY_CONFIG)));
    const lines = readFileSync(file, 'utf8').split('\n');
    expect(lines.filter((line) => line.includes('GIT_TERMINAL_PROMPT'))).toEqual(['export GIT_TERMINAL_PROMPT=0']);
    expect(lines).toContain('export GCM_INTERACTIVE=never');
    expect(lines).toContain("export GIT_ASKPASS=''");
    expect(lines).toContain("export SSH_ASKPASS=''");
    expect(lines).toContain('export SSH_ASKPASS_REQUIRE=force');
  });

  it('writes no GIT_ASKPASS line when core.askPass is set, and keeps the other lines', () => {
    const file = join(tempDir('askpass'), 'claude-env');
    ensureNonInteractiveEnv(file, hookEnv(gitConfig('[core]\n\taskPass = /usr/bin/my-askpass\n')));
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('GIT_ASKPASS');
    expect(text).toContain('export GCM_INTERACTIVE=never');
    expect(text).toContain('export SSH_ASKPASS=');
  });

  it('writes no GIT_ASKPASS, SSH_ASKPASS or SSH_ASKPASS_REQUIRE line when the user sets SSH_ASKPASS', () => {
    const file = join(tempDir('ssh-askpass'), 'claude-env');
    ensureNonInteractiveEnv(file, hookEnv(gitConfig(EMPTY_CONFIG), { SSH_ASKPASS: '/x' }));
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('GIT_ASKPASS');
    expect(text).not.toContain('SSH_ASKPASS');
    expect(text).not.toContain('SSH_ASKPASS_REQUIRE');
  });

  it('writes no GIT_EDITOR line when core.editor of the repository at cwd is set', () => {
    const repo = repoWithSetting('editor-repo', 'core.editor', 'vim');
    const file = join(tempDir('editor'), 'claude-env');
    ensureNonInteractiveEnv(file, hookEnv(gitConfig(EMPTY_CONFIG)), repo);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('export GIT_EDITOR=');
    expect(text).toContain('export GIT_SEQUENCE_EDITOR=false');
  });

  it('writes no GCM_INTERACTIVE line when the user sets GCM_INTERACTIVE=auto', () => {
    const file = join(tempDir('gcm'), 'claude-env');
    ensureNonInteractiveEnv(file, hookEnv(gitConfig(EMPTY_CONFIG), { GCM_INTERACTIVE: 'auto' }));
    expect(readFileSync(file, 'utf8')).not.toContain('GCM_INTERACTIVE');
  });

  it('does not write a second time when the file is written again', () => {
    const file = join(tempDir('resume'), 'claude-env');
    const config = gitConfig(EMPTY_CONFIG);
    ensureNonInteractiveEnv(file, hookEnv(config));
    const first = readFileSync(file, 'utf8');
    ensureNonInteractiveEnv(file, hookEnv(config));
    expect(readFileSync(file, 'utf8')).toBe(first);
  });

  it.skipIf(process.platform === 'win32')('makes an empty GIT_ASKPASS in a bash shell read as empty', () => {
    const file = join(tempDir('bash'), 'claude-env');
    ensureNonInteractiveEnv(file, hookEnv(gitConfig(EMPTY_CONFIG)));
    const result = spawnSync('bash', ['-c', '. "$0"; printf "[%s]" "$GIT_ASKPASS"', file], { encoding: 'utf8', timeout: 20_000 });
    expect(result.stdout).toBe('[]');
  });

  it.each(['0', 'true'])('writes the same five defaults as before when OMC_GIT_NO_PROMPTS is %j', (flag) => {
    const file = join(tempDir('off'), 'claude-env');
    ensureNonInteractiveEnv(file, hookEnv(gitConfig(EMPTY_CONFIG), { OMC_GIT_NO_PROMPTS: flag }));
    expect(readFileSync(file, 'utf8')).toBe(
      'export GIT_TERMINAL_PROMPT=0\nexport GIT_PAGER=cat\nexport PAGER=cat\nexport GIT_EDITOR=true\nexport GIT_SEQUENCE_EDITOR=false\n',
    );
  });

  it('writes the same five defaults as before when the flag is absent', () => {
    const file = join(tempDir('absent'), 'claude-env');
    const env = hookEnv(gitConfig(EMPTY_CONFIG));
    delete env.OMC_GIT_NO_PROMPTS;
    ensureNonInteractiveEnv(file, env);
    expect(readFileSync(file, 'utf8')).toBe(
      'export GIT_TERMINAL_PROMPT=0\nexport GIT_PAGER=cat\nexport PAGER=cat\nexport GIT_EDITOR=true\nexport GIT_SEQUENCE_EDITOR=false\n',
    );
  });
});

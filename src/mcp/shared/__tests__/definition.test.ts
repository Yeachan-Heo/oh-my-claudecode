import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  expandVariables,
  resolveSharedDefinition,
  sharedDefinitionHash,
  UnsetVariableError,
  type SharedDefinition,
} from '../definition.js';

const KEY = Buffer.alloc(32, 7);
const TOOL = 'omc-shared-test-tool';
const SECRET = 'omc-shared-secret-value-9f3a';

/** Two directories, each holding an executable with the same name, so a PATH lookup can tell them apart. */
let dirs: string[];
let firstDir: string;
let secondDir: string;

function makeTool(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, TOOL);
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
}

function definition(overrides: Partial<SharedDefinition> = {}): SharedDefinition {
  return { command: process.execPath, ...overrides };
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'omc-shared-definition-'));
  dirs = [root];
  firstDir = join(root, 'first');
  secondDir = join(root, 'second');
  makeTool(firstDir);
  makeTool(secondDir);
});

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('expandVariables', () => {
  it('replaces ${VAR} with the session value', () => {
    vi.stubEnv('OMC_SHARED_TEST_VALUE', 'abc');

    expect(expandVariables('x-${OMC_SHARED_TEST_VALUE}-y')).toBe('x-abc-y');
  });

  it('takes the default when the variable is unset or empty', () => {
    vi.stubEnv('OMC_SHARED_TEST_VALUE', undefined);
    expect(expandVariables('${OMC_SHARED_TEST_VALUE:-fallback}')).toBe('fallback');

    vi.stubEnv('OMC_SHARED_TEST_VALUE', '');
    expect(expandVariables('${OMC_SHARED_TEST_VALUE:-fallback}')).toBe('fallback');
  });

  it('throws UnsetVariableError naming the variable when it is unset without a default', () => {
    vi.stubEnv('OMC_SHARED_TEST_VALUE', undefined);

    let thrown: unknown;
    try {
      expandVariables('${OMC_SHARED_TEST_VALUE}');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UnsetVariableError);
    expect((thrown as UnsetVariableError).variable).toBe('OMC_SHARED_TEST_VALUE');
    expect((thrown as Error).message).toBe('OMC_SHARED_TEST_VALUE is not set');
  });

  it('resolves the plugin variables for a plugin server and leaves other names to the environment', () => {
    const plugin = { root: '/plugins/x', data: '/data/x', projectDir: '/work' };

    expect(expandVariables('${CLAUDE_PLUGIN_ROOT}/${CLAUDE_PROJECT_DIR}', plugin)).toBe('/plugins/x//work');
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', undefined);
    expect(() => expandVariables('${CLAUDE_PLUGIN_ROOT}')).toThrow('CLAUDE_PLUGIN_ROOT is not set');
  });
});

describe('resolveSharedDefinition', () => {
  it('names the server and the variable when a variable is unset, and never a value', () => {
    vi.stubEnv('OMC_SHARED_TEST_KEY', undefined);

    expect(() =>
      resolveSharedDefinition('linear', definition({ env: { KEY: '${OMC_SHARED_TEST_KEY}' } })),
    ).toThrow(
      'Shared MCP server "linear" needs the variable OMC_SHARED_TEST_KEY, which is not set in this session.',
    );
  });

  it('names the command as written when it is not on PATH, and never its expanded value', () => {
    vi.stubEnv('OMC_SHARED_TEST_SECRET', SECRET);
    vi.stubEnv('PATH', firstDir);

    let message = '';
    try {
      resolveSharedDefinition('linear', definition({ command: '${OMC_SHARED_TEST_SECRET}' }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      'Shared MCP server "linear" cannot start: ${OMC_SHARED_TEST_SECRET} was not found on PATH.',
    );
    expect(message).not.toContain(SECRET);
  });

  it.skipIf(process.platform === 'win32')('finds the program on the PATH the child gets', () => {
    vi.stubEnv('PATH', firstDir);

    const resolved = resolveSharedDefinition('linear', definition({ command: TOOL }));

    expect(resolved.program).toBe(join(firstDir, TOOL));
  });

  it.skipIf(process.platform === 'win32')('looks the program up on a PATH that the definition sets', () => {
    vi.stubEnv('PATH', firstDir);

    const resolved = resolveSharedDefinition(
      'linear',
      definition({ command: TOOL, env: { PATH: secondDir } }),
    );

    expect(resolved.program).toBe(join(secondDir, TOOL));
  });

  it('expands the env, args and command, and defaults cwd to the home directory', () => {
    vi.stubEnv('OMC_SHARED_TEST_KEY', 'token-1');

    const resolved = resolveSharedDefinition(
      'linear',
      definition({ args: ['--key=${OMC_SHARED_TEST_KEY}'], env: { KEY: '${OMC_SHARED_TEST_KEY}' } }),
    );

    expect(resolved.args).toEqual(['--key=token-1']);
    expect(resolved.env.KEY).toBe('token-1');
    expect(resolved.cwd).toBe(homedir());
  });

  it('resolves a relative cwd against the home directory', () => {
    const resolved = resolveSharedDefinition('linear', definition({ cwd: 'work' }));

    expect(resolved.cwd).toBe(join(homedir(), 'work'));
  });

  it('gives the child the SDK default set without TERM, and no other session variable', () => {
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('OMC_SHARED_TEST_OTHER', 'other-account');

    const resolved = resolveSharedDefinition('linear', definition());

    expect(resolved.env.TERM).toBeUndefined();
    expect(resolved.env.OMC_SHARED_TEST_OTHER).toBeUndefined();
  });

  it('copies a pass_env name from the session, and skips a name the session does not set', () => {
    vi.stubEnv('TERM', 'tmux-256color');
    vi.stubEnv('OMC_SHARED_TEST_PASSED', 'passed-value');
    vi.stubEnv('OMC_SHARED_TEST_UNSET', undefined);

    const resolved = resolveSharedDefinition(
      'linear',
      definition({ passEnv: ['TERM', 'OMC_SHARED_TEST_PASSED', 'OMC_SHARED_TEST_UNSET'] }),
    );

    expect(resolved.env.TERM).toBe('tmux-256color');
    expect(resolved.env.OMC_SHARED_TEST_PASSED).toBe('passed-value');
    expect('OMC_SHARED_TEST_UNSET' in resolved.env).toBe(false);
  });
});

describe('sharedDefinitionHash', () => {
  it('is 12 hex characters and the same for the same definition', () => {
    const first = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition()));
    const second = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition()));

    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(second).toBe(first);
  });

  it('differs for another name, another key, another program and another env value', () => {
    const base = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition()));

    expect(sharedDefinitionHash(KEY, 'other', resolveSharedDefinition('other', definition()))).not.toBe(base);
    expect(sharedDefinitionHash(Buffer.alloc(32, 8), 'linear', resolveSharedDefinition('linear', definition()))).not.toBe(
      base,
    );
    expect(
      sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition({ env: { A: '1' } }))),
    ).not.toBe(sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition({ env: { A: '2' } }))));
  });

  it('ignores TERM unless the definition names it', () => {
    vi.stubEnv('TERM', 'tmux-256color');
    const tmux = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition()));
    vi.stubEnv('TERM', 'xterm-256color');
    const xterm = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition()));
    expect(xterm).toBe(tmux);

    const named = (): string =>
      sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition({ passEnv: ['TERM'] })));
    vi.stubEnv('TERM', 'xterm-256color');
    const namedXterm = named();
    vi.stubEnv('TERM', 'tmux-256color');
    expect(named()).not.toBe(namedXterm);
  });

  it.skipIf(process.platform === 'win32')('ignores PATH unless the definition names it, and follows the program file', () => {
    vi.stubEnv('PATH', firstDir);
    const plain = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition({ command: TOOL })));

    // The same program file, found through a PATH with an extra leading directory: the same process.
    vi.stubEnv('PATH', [join(firstDir, 'missing'), firstDir].join(delimiter));
    const otherPath = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition({ command: TOOL })));
    expect(otherPath).toBe(plain);

    // Another file with the same name: another process.
    vi.stubEnv('PATH', secondDir);
    const otherFile = sharedDefinitionHash(KEY, 'linear', resolveSharedDefinition('linear', definition({ command: TOOL })));
    expect(otherFile).not.toBe(plain);
  });
});

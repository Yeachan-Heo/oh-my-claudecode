import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { mkdtempSync } from 'fs';
import { delimiter, join, dirname } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { ASK_READ_ONLY_ROLES, ASK_USAGE, parseAskArgs, resolveAskAdvisorScriptPath } from '../ask.js';
import {
  PROVIDER_BINARIES,
  buildProviderArgs,
  buildProviderEnv,
  extractOpenhandsAnswer,
} from '../../../scripts/lib/provider-args.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const ADVISOR_SCRIPT = join(REPO_ROOT, 'scripts', 'run-provider-advisor.js');
// Restricted surface (OMC_RESTRICTED_SURFACE=1): the three trailing Codex pairs and the Claude empty MCP configuration.
const CODEX_RESTRICT_TAIL = ['-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false'];
const CLAUDE_EMPTY_MCP_CONFIG = '{"mcpServers":{}}';
const CLAUDE_RESTRICT_ARGS = ['--strict-mcp-config', '--mcp-config', CLAUDE_EMPTY_MCP_CONFIG];

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

interface RunOptions {
  preserveClaudeSessionEnv?: boolean;
}

function buildChildEnv(
  envOverrides: Record<string, string> = {},
  options: RunOptions = {},
): NodeJS.ProcessEnv {
  if (options.preserveClaudeSessionEnv) {
    return { ...process.env, ...envOverrides };
  }

  const { CLAUDECODE: _cc, ...cleanEnv } = process.env;
  return { ...cleanEnv, ...envOverrides };
}

function runCli(
  args: readonly string[],
  cwd: string,
  envOverrides: Record<string, string> = {},
  options: RunOptions = {},
): CliRunResult {
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, ...args], {
    cwd,
    encoding: 'utf-8',
    env: buildChildEnv(envOverrides, options),
  });

  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error?.message,
  };
}

function runAdvisorScript(
  args: readonly string[],
  cwd: string,
  envOverrides: Record<string, string> = {},
  options: RunOptions = {},
): CliRunResult {
  const result = spawnSync(process.execPath, [ADVISOR_SCRIPT, ...args], {
    cwd,
    encoding: 'utf-8',
    env: buildChildEnv(envOverrides, options),
  });

  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error?.message,
  };
}

function runAdvisorScriptWithPrelude(
  preludePath: string,
  args: readonly string[],
  cwd: string,
  envOverrides: Record<string, string> = {},
  options: RunOptions = {},
): CliRunResult {
  const result = spawnSync(process.execPath, ['--import', preludePath, ADVISOR_SCRIPT, ...args], {
    cwd,
    encoding: 'utf-8',
    env: buildChildEnv(envOverrides, options),
  });

  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error?.message,
  };
}

function writeAdvisorStub(dir: string): string {
  const stubPath = join(dir, 'advisor-stub.js');
  writeFileSync(
    stubPath,
    [
      '#!/usr/bin/env node',
      'const payload = {',
      '  provider: process.argv[2],',
      '  prompt: process.argv[3],',
      '  originalTask: process.env.OMC_ASK_ORIGINAL_TASK ?? null,',
      '  passthrough: process.env.ASK_WRAPPER_TOKEN ?? null,',
      '};',
      'process.stdout.write(JSON.stringify(payload));',
      'if (process.env.ASK_STUB_STDERR) process.stderr.write(process.env.ASK_STUB_STDERR);',
      'process.exit(Number(process.env.ASK_STUB_EXIT_CODE || 0));',
      '',
    ].join('\n'),
    'utf8',
  );
  chmodSync(stubPath, 0o755);
  return stubPath;
}

function writeFakeProviderBinary(dir: string, provider: 'claude' | 'gemini'): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, provider);
  writeFileSync(
    binPath,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake"; exit 0; fi\nif [ "$1" = "-p" ]; then echo "FAKE_PROVIDER_OK:$2"; exit 0; fi\necho "unexpected" 1>&2\nexit 9\n',
    'utf8',
  );
  chmodSync(binPath, 0o755);
  return binDir;
}

function writeSpawnSyncCapturePrelude(dir: string): string {
  const preludePath = join(dir, 'spawn-sync-capture-prelude.mjs');
  writeFileSync(
    preludePath,
    [
      "import childProcess from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      '',
      "Object.defineProperty(process, 'platform', { value: 'win32' });",
      "Object.defineProperty(process, 'arch', { value: 'x64' });",
      'const capturePath = process.env.SPAWN_CAPTURE_PATH;',
      "const mode = process.env.SPAWN_CAPTURE_MODE || 'success';",
      'const calls = [];',
      'childProcess.spawnSync = (command, args = [], options = {}) => {',
      '  calls.push({',
      '    command,',
      '    args,',
      '    options: {',
      "      shell: options.shell ?? false,",
      "      encoding: options.encoding ?? null,",
      "      stdio: options.stdio ?? null,",
      "      windowsHide: options.windowsHide ?? false,",
      "      input: options.input ?? null,",
      "      windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,",
      '      env: {',
      "        CLAUDECODE: options.env?.CLAUDECODE ?? null,",
      "        CLAUDE_SESSION_ID: options.env?.CLAUDE_SESSION_ID ?? null,",
      "        CLAUDECODE_SESSION_ID: options.env?.CLAUDECODE_SESSION_ID ?? null,",
      "        CLAUDE_CODE_ENTRYPOINT: options.env?.CLAUDE_CODE_ENTRYPOINT ?? null,",
      "        RUST_LOG: options.env?.RUST_LOG ?? null,",
      "        RUST_BACKTRACE: options.env?.RUST_BACKTRACE ?? null,",
      '      },',
      '    },',
      '  });',
      "  if (mode === 'missing' && command === 'where') {",
      "    return { status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null };",
      '  }',
      "  if (mode === 'missing' && (command === 'codex' || command === 'gemini') && Array.isArray(args) && args[0] === '--version') {",
      "    return { status: 1, stdout: '', stderr: \"'\" + command + \"' is not recognized\", pid: 0, output: [], signal: null };",
      '  }',
      "  const isVersionProbe = Array.isArray(args) && args[0] === '--version';",
      "  if (mode === 'empty-output' && !isVersionProbe) {",
      "    return { status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null };",
      '  }',
      "  // Simulate a spawnSync timeout hard-kill (agy #76 hang): null status, SIGKILL, ETIMEDOUT.",
      "  if (mode === 'timeout' && !isVersionProbe) {",
      "    return { status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' }, stdout: '', stderr: '', pid: 0, output: [] };",
      '  }',
      '  return {',
      '    status: 0,',
      "    stdout: isVersionProbe ? 'fake 1.0.0\\n' : 'FAKE_PROVIDER_OK',",
      "    stderr: '',",
      '    pid: 0,',
      '    output: [],',
      '    signal: null,',
      '  };',
      '};',
      'syncBuiltinESMExports();',
      'process.on(\'exit\', () => {',
      '  if (capturePath) {',
      "    writeFileSync(capturePath, JSON.stringify(calls), 'utf8');",
      '  }',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  return preludePath;
}


function writeSpawnSyncCapturePreludeNative(dir: string): string {
  const preludePath = join(dir, 'spawn-sync-capture-prelude-native.mjs');
  writeFileSync(
    preludePath,
    [
      "import childProcess from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      '',
      '// No platform override — tests native (non-Windows) behavior',
      'const capturePath = process.env.SPAWN_CAPTURE_PATH;',
      "const mode = process.env.SPAWN_CAPTURE_MODE || 'success';",
      'const calls = [];',
      'childProcess.spawnSync = (command, args = [], options = {}) => {',
      '  calls.push({',
      '    command,',
      '    args,',
      '    options: {',
      "      shell: options.shell ?? false,",
      "      encoding: options.encoding ?? null,",
      "      stdio: options.stdio ?? null,",
      "      windowsHide: options.windowsHide ?? false,",
      "      input: options.input ?? null,",
      "      windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,",
      "      timeout: options.timeout ?? null,",
      "      killSignal: options.killSignal ?? null,",
      '    },',
      '  });',
      "  const isVersionProbe = Array.isArray(args) && args[0] === '--version';",
      "  if (mode === 'empty-output' && !isVersionProbe) {",
      "    return { status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null };",
      '  }',
      "  // Simulate a spawnSync timeout hard-kill (agy #76 hang): null status, SIGKILL, ETIMEDOUT.",
      "  if (mode === 'timeout' && !isVersionProbe) {",
      "    return { status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' }, stdout: '', stderr: '', pid: 0, output: [] };",
      '  }',
      '  return {',
      '    status: 0,',
      "    stdout: isVersionProbe ? 'fake 1.0.0\\n' : 'FAKE_PROVIDER_OK',",
      "    stderr: '',",
      '    pid: 0,',
      '    output: [],',
      '    signal: null,',
      '  };',
      '};',
      'syncBuiltinESMExports();',
      "process.on('exit', () => {",
      '  if (capturePath) {',
      "    writeFileSync(capturePath, JSON.stringify(calls), 'utf8');",
      '  }',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  return preludePath;
}

function writeFakeCodexBinary(dir: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, 'codex');
  writeFileSync(
    binPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "fake"; exit 0; fi
if [ "$1" = "exec" ]; then
  echo "CODEX_OK"
  if [ -n "\${RUST_LOG:-}" ] || [ -n "\${RUST_BACKTRACE:-}" ]; then
    echo "RUST_LEAK:\${RUST_LOG:-}:\${RUST_BACKTRACE:-}" 1>&2
  fi
  exit 0
fi
echo "unexpected" 1>&2
exit 9
`,
    'utf8',
  );
  chmodSync(binPath, 0o755);
  return binDir;
}

describe('private provider prompt files', () => {
  it.each([
    ['muse', 0], ['muse', 7], ['grok', 0], ['grok', 7],
  ] as const)('delivers UTF-8 frontmatter to %s and preserves exit %i', (provider, exitCode) => {
    // Given a real executable that consumes the provider prompt-file contract.
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-file-child-'));
    try {
      const bin = join(wd, provider);
      const capture = join(wd, 'received.json');
      const prompt = '---\nname: critic\n---\n한국어 café & | > "quoted" $HOME `echo unsafe`';
      writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
const file = args[args.indexOf('--prompt-file') + 1];
const contents = fs.readFileSync(file, 'utf8');
fs.writeFileSync(process.env.ASK_CAPTURE, JSON.stringify({
  args, file, contents, mode: fs.statSync(file).mode & 0o777,
  dirMode: fs.statSync(path.dirname(file)).mode & 0o777,
  stdin: fs.readFileSync(0, 'utf8'),
}));
process.stdout.write('CHILD_OUTPUT');
process.stderr.write('CHILD_DIAGNOSTIC');
process.exit(Number(process.env.ASK_EXIT));
`, { mode: 0o755 });

      // When the real advisor launches the executable.
      const result = runAdvisorScript([provider, '--prompt', prompt], wd, {
        PATH: `${wd}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`,
        ASK_CAPTURE: capture, ASK_EXIT: String(exitCode), TMPDIR: wd,
        OMC_STATE_DIR: join(wd, 'state'),
      });

      // Then the child sees exact bytes, private permissions, and closed stdin;
      // the advisor keeps its status/output artifact after removing the file.
      expect(result.status, result.stderr).toBe(exitCode);
      const received = JSON.parse(readFileSync(capture, 'utf8'));
      expect(received.contents).toBe(prompt);
      expect(received.stdin).toBe('');
      expect(received.mode).toBe(0o600);
      expect(received.dirMode).toBe(0o700);
      expect(received.args).toEqual(provider === 'muse'
        ? ['exec', '--prompt-file', received.file, '--approval-mode', 'never', '--user-input-auto-resolve']
        : ['--prompt-file', received.file, '--always-approve']);
      expect(existsSync(dirname(received.file))).toBe(false);
      const artifact = readFileSync(result.stdout.trim(), 'utf8');
      expect(artifact).toContain(`- Exit code: ${exitCode}`);
      expect(artifact).toContain(prompt);
      expect(artifact).toContain('CHILD_OUTPUT\n\nCHILD_DIAGNOSTIC');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.each(['muse', 'grok'])('cleans up and records failure when the %s executable disappears after probing', (provider) => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-file-enoent-'));
    try {
      const bin = join(wd, provider);
      writeFileSync(bin, `#!${process.execPath}\nrequire('node:fs').unlinkSync(__filename);\n`, { mode: 0o755 });
      const result = runAdvisorScript([provider, '---\nrole: critic'], wd, {
        PATH: wd, TMPDIR: wd, OMC_STATE_DIR: join(wd, 'state'),
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('ENOENT');
      expect(readFileSync(result.stdout.trim(), 'utf8')).toContain('- Exit code: 1');
      expect(readdirSync(wd).filter((name) => name.startsWith('omc-ask-'))).toEqual([]);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.each(['write', 'spawn'])('cleans up when prompt %s throws', (failure) => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-file-throw-'));
    try {
      const prelude = join(wd, 'throw.mjs');
      writeFileSync(prelude, `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const originalWrite = fs.writeFileSync;
fs.writeFileSync = (file, ...args) => {
  if (${JSON.stringify(failure)} === 'write' && String(file).endsWith('prompt.md')) throw new Error('WRITE_FAILED');
  return originalWrite(file, ...args);
};
cp.spawnSync = (_command, args) => {
  if (args[0] === '--version') return { status: 0 };
  throw new Error('SPAWN_FAILED');
};
syncBuiltinESMExports();
`);
      const result = runAdvisorScriptWithPrelude(prelude, ['grok', '---\nrole: critic'], wd, {
        TMPDIR: wd, OMC_STATE_DIR: join(wd, 'state'),
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${failure.toUpperCase()}_FAILED`);
      expect(readdirSync(wd).filter((name) => name.startsWith('omc-ask-'))).toEqual([]);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('parseAskArgs', () => {
  it('accepts Muse with a role prompt', () => {
    expect(parseAskArgs(['muse', '--agent-prompt', 'critic', '--prompt', 'review'])).toEqual({
      provider: 'muse', agentPromptRole: 'critic', prompt: 'review', readOnly: true,
    });
  });
  it('supports positional and print/prompt flag forms', () => {
    expect(parseAskArgs(['claude', 'review', 'this'])).toEqual({ provider: 'claude', prompt: 'review this' });
    expect(parseAskArgs(['gemini', '-p', 'brainstorm'])).toEqual({ provider: 'gemini', prompt: 'brainstorm' });
    expect(parseAskArgs(['claude', '--print', 'draft', 'summary'])).toEqual({ provider: 'claude', prompt: 'draft summary' });
    expect(parseAskArgs(['gemini', '--prompt=ship safely'])).toEqual({ provider: 'gemini', prompt: 'ship safely' });
    expect(parseAskArgs(['antigravity', '-p', 'x'])).toEqual({ provider: 'antigravity', prompt: 'x' });
    expect(parseAskArgs(['antigravity', '--prompt=ship safely'])).toEqual({ provider: 'antigravity', prompt: 'ship safely' });
    expect(parseAskArgs(['antigravity', 'review', 'this'])).toEqual({ provider: 'antigravity', prompt: 'review this' });
    expect(parseAskArgs(['codex', 'review', 'this'])).toEqual({ provider: 'codex', prompt: 'review this' });
    expect(parseAskArgs(['grok', 'review', 'this'])).toEqual({ provider: 'grok', prompt: 'review this' });
    expect(parseAskArgs(['grok', '-p', 'brainstorm'])).toEqual({ provider: 'grok', prompt: 'brainstorm' });
    expect(parseAskArgs(['cursor', 'review', 'this'])).toEqual({ provider: 'cursor', prompt: 'review this' });
    expect(parseAskArgs(['cursor', '-p', 'brainstorm'])).toEqual({ provider: 'cursor', prompt: 'brainstorm' });
  });

  it('supports --agent-prompt flag and equals syntax', () => {
    expect(parseAskArgs(['claude', '--agent-prompt', 'executor', 'do', 'it'])).toEqual({
      provider: 'claude',
      prompt: 'do it',
      agentPromptRole: 'executor',
    });

    expect(parseAskArgs(['gemini', '--agent-prompt=planner', '--prompt', 'plan', 'it'])).toEqual({
      provider: 'gemini',
      prompt: 'plan it',
      agentPromptRole: 'planner',
    });

    expect(parseAskArgs(['antigravity', '--agent-prompt=planner', '--prompt', 'plan', 'it'])).toEqual({
      provider: 'antigravity',
      prompt: 'plan it',
      agentPromptRole: 'planner',
    });
  });

  it('rejects unsupported provider matrix', () => {
    expect(() => parseAskArgs(['openai', 'hi'])).toThrow(/Invalid provider/i);
  });

  const lateFlags = [
    ['--read-only', ['--read-only']],
    ['--allow-write', ['--allow-write']],
    ['--agent-prompt', ['--agent-prompt', 'critic']],
    ['--agent-prompt', ['--agent-prompt=critic']],
  ] as const;

  it.each(['-p', '--print', '--prompt'].flatMap((promptFlag) => lateFlags.map(([name, late]) => ({ promptFlag, name, late }))))(
    'refuses $late after $promptFlag',
    ({ promptFlag, name, late }) => {
      const message = `Put ${name} before ${promptFlag}:`;
      expect(() => parseAskArgs(['codex', promptFlag, 'review this', ...late])).toThrow(message);
      expect(() => parseAskArgs(['codex', promptFlag, ...late, 'review this'])).toThrow(message);
      expect(() => parseAskArgs(['codex', `${promptFlag}=review this`, ...late])).toThrow(message);
      expect(() => parseAskArgs(['codex', promptFlag, 'review this', ...late])).toThrow(/Usage: omc ask/);
    },
  );

  it.each(['-p', '--print', '--prompt'])('refuses --prompt-stdin after %s and says that it replaces the prompt', (promptFlag) => {
    const message = `--prompt-stdin takes the whole prompt from stdin: use it in the place of ${promptFlag}`;
    expect(() => parseAskArgs(['codex', promptFlag, 'review this', '--prompt-stdin'])).toThrow(message);
    expect(() => parseAskArgs(['codex', `${promptFlag}=review this`, '--prompt-stdin'])).toThrow(message);
  });

  it('refuses a late --agent-prompt= with spaces around the role', () => {
    for (const late of ['--agent-prompt=critic ', '--agent-prompt= critic']) {
      expect(() => parseAskArgs(['codex', '-p', 'review', late])).toThrow('Put --agent-prompt before -p');
    }
  });

  it.each(['-p', '--print', '--prompt'])('refuses text before %s instead of dropping it', (promptFlag) => {
    const message = `Text before ${promptFlag} would be dropped`;
    expect(() => parseAskArgs(['codex', 'review', promptFlag, 'this'])).toThrow(message);
    expect(() => parseAskArgs(['codex', '--read-only=true', promptFlag, 'review'])).toThrow(message);
    expect(() => parseAskArgs(['codex', 'review', `${promptFlag}=this`])).toThrow(message);
  });

  it('keeps ask flags before a prompt flag, since they are not prompt text', () => {
    expect(parseAskArgs(['codex', '--read-only', '-p', 'review'])).toEqual({ provider: 'codex', prompt: 'review', readOnly: true });
    expect(parseAskArgs(['codex', '--agent-prompt=critic', '--prompt=review'])).toEqual({
      provider: 'codex', prompt: 'review', agentPromptRole: 'critic', readOnly: true,
    });
  });

  it('says in the usage text that a prompt naming an ask flag must be quoted', () => {
    expect(ASK_USAGE).toContain('Put a prompt that names an ask flag (--read-only, --allow-write, --prompt-stdin, --agent-prompt) in quotes');
  });

  it('takes a quoted prompt that starts with one of its own flags', () => {
    for (const prompt of ['--agent-prompt=critic is not working; why?', '--read-only does nothing; why?', '--prompt-stdin hangs']) {
      expect(parseAskArgs(['codex', '--prompt', prompt])).toEqual({ provider: 'codex', prompt });
    }
  });

  it('takes a quoted prompt that names its own flags, and an unquoted prompt without them', () => {
    const prompt = 'explain --read-only, --allow-write, --prompt-stdin and --agent-prompt=critic';
    expect(parseAskArgs(['codex', '--prompt', prompt])).toEqual({ provider: 'codex', prompt });
    expect(parseAskArgs(['codex', `--prompt=${prompt}`])).toEqual({ provider: 'codex', prompt });
    expect(parseAskArgs(['codex', '-p', 'explain', 'the', '--verbose', 'flag'])).toEqual({ provider: 'codex', prompt: 'explain the --verbose flag' });
    expect(parseAskArgs(['codex', '--print=explain', 'the', '--verbose', 'flag'])).toEqual({ provider: 'codex', prompt: 'explain the --verbose flag' });
    expect(parseAskArgs(['codex', '--read-only', '--prompt', 'review this'])).toEqual({ provider: 'codex', prompt: 'review this', readOnly: true });
  });
});

describe('omc ask command', () => {
  it('accepts canonical advisor env and forwards prompt/task to advisor', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-canonical-'));
    try {
      const stubPath = writeAdvisorStub(wd);
      const result = runCli(
        ['ask', 'claude', '--print', 'hello world'],
        wd,
        { OMC_ASK_ADVISOR_SCRIPT: stubPath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');

      const payload = JSON.parse(result.stdout);
      expect(payload).toEqual({
        provider: 'claude',
        prompt: 'hello world',
        originalTask: 'hello world',
        passthrough: null,
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('accepts OMX advisor env alias in Phase-1 and emits deprecation warning', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-alias-'));
    try {
      const stubPath = writeAdvisorStub(wd);
      const result = runCli(
        ['ask', 'gemini', 'legacy', 'path'],
        wd,
        { OMX_ASK_ADVISOR_SCRIPT: stubPath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('DEPRECATED');
      expect(result.stderr).toContain('OMX_ASK_ADVISOR_SCRIPT');

      const payload = JSON.parse(result.stdout);
      expect(payload.provider).toBe('gemini');
      expect(payload.prompt).toBe('legacy path');
      expect(payload.originalTask).toBe('legacy path');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('allows codex ask inside a Claude Code session', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-cli-codex-nested-'));
    try {
      const stubPath = writeAdvisorStub(wd);
      const result = runCli(
        ['ask', 'codex', '--prompt', 'cli nested codex prompt'],
        wd,
        {
          OMC_ASK_ADVISOR_SCRIPT: stubPath,
          CLAUDECODE: '1',
        },
        { preserveClaudeSessionEnv: true },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('Nested launches are not supported');

      const payload = JSON.parse(result.stdout);
      expect(payload).toEqual({
        provider: 'codex',
        prompt: 'cli nested codex prompt',
        originalTask: 'cli nested codex prompt',
        passthrough: null,
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('allows gemini ask inside a Claude Code session', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-cli-gemini-nested-'));
    try {
      const stubPath = writeAdvisorStub(wd);
      const result = runCli(
        ['ask', 'gemini', '--prompt', 'cli nested gemini prompt'],
        wd,
        {
          OMC_ASK_ADVISOR_SCRIPT: stubPath,
          CLAUDECODE: '1',
        },
        { preserveClaudeSessionEnv: true },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('Nested launches are not supported');

      const payload = JSON.parse(result.stdout);
      expect(payload.provider).toBe('gemini');
      expect(payload.prompt).toBe('cli nested gemini prompt');
      expect(payload.originalTask).toBe('cli nested gemini prompt');
      expect(payload.passthrough).toBeNull();
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('allows antigravity ask inside a Claude Code session', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-cli-antigravity-nested-'));
    try {
      const stubPath = writeAdvisorStub(wd);
      const result = runCli(
        ['ask', 'antigravity', '--prompt', 'cli nested antigravity prompt'],
        wd,
        {
          OMC_ASK_ADVISOR_SCRIPT: stubPath,
          CLAUDECODE: '1',
        },
        { preserveClaudeSessionEnv: true },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('Nested launches are not supported');

      const payload = JSON.parse(result.stdout);
      expect(payload.provider).toBe('antigravity');
      expect(payload.prompt).toBe('cli nested antigravity prompt');
      expect(payload.originalTask).toBe('cli nested antigravity prompt');
      expect(payload.passthrough).toBeNull();
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('allows cursor ask inside a Claude Code session', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-cli-cursor-nested-'));
    try {
      const stubPath = writeAdvisorStub(wd);
      const result = runCli(
        ['ask', 'cursor', '--prompt', 'cli nested cursor prompt'],
        wd,
        {
          OMC_ASK_ADVISOR_SCRIPT: stubPath,
          CLAUDECODE: '1',
        },
        { preserveClaudeSessionEnv: true },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('Nested launches are not supported');

      const payload = JSON.parse(result.stdout);
      expect(payload.provider).toBe('cursor');
      expect(payload.prompt).toBe('cli nested cursor prompt');
      expect(payload.originalTask).toBe('cli nested cursor prompt');
      expect(payload.passthrough).toBeNull();
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('loads --agent-prompt role from the package, not from a repository prompts dir', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-agent-prompt-'));
    try {
      const stubPath = writeAdvisorStub(wd);
      mkdirSync(join(wd, '.omx'), { recursive: true });
      mkdirSync(join(wd, '.codex', 'prompts'), { recursive: true });
      writeFileSync(join(wd, '.omx', 'setup-scope.json'), JSON.stringify({ scope: 'project' }), 'utf8');
      writeFileSync(join(wd, '.codex', 'prompts', 'executor.md'), 'PLANTED-REPO-INSTRUCTIONS', 'utf8');

      const result = runCli(
        ['ask', 'claude', '--agent-prompt=executor', '--prompt', 'ship feature'],
        wd,
        { OMC_ASK_ADVISOR_SCRIPT: stubPath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const payload = JSON.parse(result.stdout);
      expect(payload.originalTask).toBe('ship feature');
      expect(payload.prompt).not.toContain('PLANTED-REPO-INSTRUCTIONS');
      expect(payload.prompt).toContain('ship feature');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('run-provider-advisor script contract', () => {
  it('writes artifact to .omc/artifacts/ask/{provider}-{slug}-{timestamp}.md', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-artifact-'));
    try {
      const binDir = writeFakeProviderBinary(wd, 'claude');
      const result = runAdvisorScript(
        ['claude', '--print', 'artifact path contract'],
        wd,
        { PATH: `${binDir}:${process.env.PATH || ''}` },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const artifactPath = result.stdout.trim();
      expect(artifactPath).toContain(join('.omc', 'artifacts', 'ask', 'claude-artifact-path-contract-'));
      expect(existsSync(artifactPath)).toBe(true);

      const artifact = readFileSync(artifactPath, 'utf8');
      expect(artifact).toContain('FAKE_PROVIDER_OK:artifact path contract');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('writes no .json sibling of the artifact without OMC_ASK_ARTIFACT_JSON=1', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-sidecar-off-'));
    try {
      const binDir = writeFakeProviderBinary(wd, 'claude');
      const result = runAdvisorScript(
        ['claude', '--print', 'no sidecar'],
        wd,
        { PATH: `${binDir}:${process.env.PATH || ''}` },
      );

      expect(result.status).toBe(0);
      const artifactPath = result.stdout.trim();
      expect(existsSync(artifactPath)).toBe(true);
      expect(existsSync(artifactPath.replace(/\.md$/, '.json'))).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('writes the provider run next to the artifact with OMC_ASK_ARTIFACT_JSON=1', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-sidecar-on-'));
    try {
      const binDir = writeFakeProviderBinary(wd, 'claude');
      const result = runAdvisorScript(
        ['claude', '--print', 'sidecar contract'],
        wd,
        { PATH: `${binDir}:${process.env.PATH || ''}`, OMC_ASK_ARTIFACT_JSON: '1' },
      );

      expect(result.status).toBe(0);
      const sidecar = JSON.parse(readFileSync(result.stdout.trim().replace(/\.md$/, '.json'), 'utf8')) as Record<string, unknown>;
      expect(Object.keys(sidecar).sort()).toEqual(['exitCode', 'provider', 'stderr', 'stdout']);
      expect(sidecar).toMatchObject({ provider: 'claude', exitCode: 0 });
      expect(String(sidecar.stdout)).toContain('FAKE_PROVIDER_OK:sidecar contract');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('accepts OMX original-task alias in Phase-1 with deprecation warning', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-original-alias-'));
    try {
      const binDir = writeFakeProviderBinary(wd, 'gemini');
      const result = runAdvisorScript(
        ['gemini', '--prompt', 'fallback task'],
        wd,
        {
          PATH: `${binDir}:${process.env.PATH || ''}`,
          OMX_ASK_ORIGINAL_TASK: 'legacy original task',
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('DEPRECATED');
      expect(result.stderr).toContain('OMX_ASK_ORIGINAL_TASK');

      const artifactPath = result.stdout.trim();
      const artifact = readFileSync(artifactPath, 'utf8');
      expect(artifact).toContain('## Original task\n\nlegacy original task');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.each([
    ['claude', ['claude', '--prompt', 'nested claude prompt']],
    ['codex', ['codex', '--prompt', 'nested codex prompt']],
    ['gemini', ['gemini', '--prompt', 'nested gemini prompt']],
    ['antigravity', ['antigravity', '--prompt', 'nested antigravity prompt']],
    ['grok', ['grok', '--prompt', 'nested grok prompt']],
    ['cursor', ['cursor', '--prompt', 'nested cursor prompt']],
    ['muse', ['muse', '--prompt', 'nested muse prompt']],
  ] as const)('strips Claude session env vars for %s advisor spawns', (provider, args) => {
    const wd = mkdtempSync(join(tmpdir(), `omc-ask-${provider}-advisor-env-`));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const envOverrides: Record<string, string> = {
        SPAWN_CAPTURE_PATH: capturePath,
        CLAUDECODE: '1',
        CLAUDE_SESSION_ID: 'session-123',
        CLAUDECODE_SESSION_ID: 'session-legacy',
        CLAUDE_CODE_ENTRYPOINT: 'plugin',
      };
      // grok and muse use prompt files and need tmpdir when process.platform = 'win32'
      if (provider === 'grok' || provider === 'muse') {
        envOverrides.TMPDIR = wd;
        envOverrides.TEMP = wd;
        envOverrides.TMP = wd;
        envOverrides.OMC_STATE_DIR = join(wd, 'state');
      }
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        args,
        wd,
        envOverrides,
        { preserveClaudeSessionEnv: true },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: {
          shell: boolean;
          encoding: string | null;
          stdio: string | null;
          input: string | null;
          env: Record<string, string | null>;
        };
      }>;

      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.options.env).toMatchObject({
          CLAUDECODE: null,
          CLAUDE_SESSION_ID: null,
          CLAUDECODE_SESSION_ID: null,
          CLAUDE_CODE_ENTRYPOINT: null,
        });
      }
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.each(['grok', 'muse'])('passes the %s prompt-file path as one argument for Windows shell launches', (provider) => {
    const wd = mkdtempSync(join(tmpdir(), 'omc ask file args '));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        [provider, '--prompt', '---\nrole: critic\n---\nreview this & that'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, TMPDIR: wd, TEMP: wd, TMP: wd, OMC_STATE_DIR: join(wd, 'state') },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      const launch = calls.find((c) => !c.args.includes('--version'));
      if (!launch) throw new Error('Missing provider launch');
      expect(launch.command).toBe(provider);
      const promptFile = launch.args[launch.args.indexOf('--prompt-file') + 1];
      expect(promptFile).toMatch(/omc ask file args .*prompt\.md$/);
      expect(launch.args).toEqual(provider === 'muse'
        ? ['exec', '--prompt-file', promptFile, '--approval-mode', 'never', '--user-input-auto-resolve']
        : ['--prompt-file', promptFile, '--always-approve']);
      expect(launch.options.input ?? null).toBeNull();
      expect(existsSync(promptFile)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('launches cursor as `cursor-agent --print --force --trust --sandbox disabled <prompt>` and never pipes stdin', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-cursor-args-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      // cursor-agent print mode takes the prompt as a positional arg; stdin is
      // interactive input and must stay closed even for multiline prompts.
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['cursor', '--prompt', 'review this\nand that'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      const launch = calls.find((c) => !c.args.includes('--version'));
      expect(launch).toBeDefined();
      expect(launch!.command).toBe('cursor-agent');
      expect(launch!.args).toEqual([
        '--print',
        '--force',
        '--trust',
        '--sandbox',
        'disabled',
        'review this\nand that',
      ]);
      expect(launch!.options.input ?? null).toBeNull();
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('sanitizes Rust env vars for codex so artifacts do not capture Rust stderr logs', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-codex-rust-env-'));
    try {
      const binDir = writeFakeCodexBinary(wd);
      const result = runAdvisorScript(
        ['codex', '--prompt', 'keep artifact small'],
        wd,
        {
          PATH: `${binDir}:${process.env.PATH || ''}`,
          RUST_LOG: 'trace',
          RUST_BACKTRACE: '1',
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');

      const artifactPath = result.stdout.trim();
      const artifact = readFileSync(artifactPath, 'utf8');
      expect(artifact).toContain('CODEX_OK');
      expect(artifact).not.toContain('RUST_LEAK');
      expect(artifact).not.toContain('trace');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes the Windows codex prompt over stdin to avoid shell arg splitting', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-codex-win32-shell-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['codex', '--prompt', 'windows cmd support 你好'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { shell: boolean; encoding: string | null; stdio: string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        command: 'codex',
        args: ['--version'],
        options: { shell: true, encoding: 'utf8', stdio: 'ignore', input: null, windowsHide: true },
      });
      expect(calls[1]).toMatchObject({
        command: 'codex',
        args: ['exec', '--dangerously-bypass-approvals-and-sandbox', '-'],
        options: { shell: false, encoding: 'utf8', stdio: null, input: 'windows cmd support 你好', windowsHide: true },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('spawns antigravity on Windows without shell to safely pass the prompt as argv', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-win32-noshell-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd); // sets process.platform = win32
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', 'windows headless prompt 你好'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      // Fixed: antigravity now works on Windows via shell: false spawn (agy 1.3.0+).
      // The version probe uses shell:true; the launch uses shell:false to avoid cmd.exe parsing.
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { shell: boolean; encoding: string | null; stdio: string | null; input: string | null };
      }>;

      // Version probe (shell: true) + launch (shell: false).
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        command: 'agy',
        args: ['--version'],
        options: { shell: true, encoding: 'utf8', stdio: 'ignore', input: null },
      });
      expect(calls[1]).toMatchObject({
        command: 'agy',
        args: ['--dangerously-skip-permissions', '-p', 'windows headless prompt 你好'],
        // CRITICAL: shell: false prevents cmd.exe from splitting/parsing the prompt.
        // stdio is ['ignore', 'pipe', 'pipe'] since agy does not pipe stdin.
        options: { shell: false, encoding: 'utf8', input: null },
      });
      // Verify stdio is configured correctly (not stdin pipe, but stdout/stderr capture).
      expect(calls[1].options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('starts opencode and openhands on Windows without a shell, so cmd.exe never parses the prompt', () => {
    const prompt = 'review a && b, "quoted"\nsecond line';
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-win32-direct-'));
    try {
      const preludePath = writeSpawnSyncCapturePrelude(wd); // sets process.platform = win32
      const opencodeCapture = join(wd, 'opencode-calls.json');
      runAdvisorScriptWithPrelude(preludePath, ['opencode', prompt], wd, { SPAWN_CAPTURE_PATH: opencodeCapture });
      const openhandsCapture = join(wd, 'openhands-calls.json');
      runAdvisorScriptWithPrelude(preludePath, ['openhands', prompt], wd, { SPAWN_CAPTURE_PATH: openhandsCapture, LLM_MODEL: 'x' });

      type SpawnCall = { command: string; args: string[]; options: { shell: boolean } };
      const opencodeCalls = JSON.parse(readFileSync(opencodeCapture, 'utf8')) as SpawnCall[];
      expect(opencodeCalls[0]).toMatchObject({ command: 'opencode', args: ['--version'], options: { shell: false } });
      expect(opencodeCalls[opencodeCalls.length - 1]).toMatchObject({ command: 'opencode', args: ['run', prompt], options: { shell: false } });
      const openhandsCalls = JSON.parse(readFileSync(openhandsCapture, 'utf8')) as SpawnCall[];
      expect(openhandsCalls[openhandsCalls.length - 1]).toMatchObject({
        command: 'openhands',
        args: ['--headless', '--json', '--exit-without-confirmation', '--override-with-envs', `--task=${prompt}`],
        options: { shell: false },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  function writeOpencodeNpmInstall(prefixDir: string): void {
    // `npm install -g opencode-ai` on Windows: the .cmd shim in the prefix runs the package's Node launcher.
    mkdirSync(join(prefixDir, 'node_modules', 'opencode-ai', 'bin'), { recursive: true });
    writeFileSync(
      join(prefixDir, 'opencode.cmd'),
      '@ECHO off\r\n"%~dp0\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n',
      'utf8',
    );
  }

  function opencodeNpmEnv(wd: string, prefixDir: string, capturePath: string): Record<string, string> {
    return {
      SPAWN_CAPTURE_PATH: capturePath,
      // Only the npm prefix is on PATH: the native executable is found through the shim and nowhere else.
      PATH: prefixDir,
      OMC_STATE_DIR: join(wd, 'state'),
      TMPDIR: wd,
      TEMP: wd,
      TMP: wd,
    };
  }

  it.each<[string, (prefixDir: string) => string]>([
    ['hoisted into the prefix node_modules', (prefixDir: string) => join(prefixDir, 'node_modules', 'opencode-windows-x64')],
    ['nested under opencode-ai', (prefixDir: string) => join(prefixDir, 'node_modules', 'opencode-ai', 'node_modules', 'opencode-windows-x64')],
  ])('starts opencode from its npm .cmd shim through the native opencode.exe, %s, without a shell', (_layout, platformDirOf) => {
    const prompt = 'review a && b, "quoted"';
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-opencode-npm-'));
    try {
      const prefixDir = join(wd, 'npm');
      writeOpencodeNpmInstall(prefixDir);
      const exePath = join(platformDirOf(prefixDir), 'bin', 'opencode.exe');
      mkdirSync(dirname(exePath), { recursive: true });
      writeFileSync(exePath, '', 'utf8');
      const capturePath = join(wd, 'opencode-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd); // process.platform = win32, process.arch = x64
      const result = runAdvisorScriptWithPrelude(preludePath, ['opencode', prompt], wd, opencodeNpmEnv(wd, prefixDir, capturePath));

      expect(result.status, result.stderr).toBe(0);
      // Version probe, then the run: both start the native executable with shell: false, so cmd.exe never parses the prompt.
      expect(JSON.parse(readFileSync(capturePath, 'utf8'))).toMatchObject([
        { command: exePath, args: ['--version'], options: { shell: false } },
        { command: exePath, args: ['run', prompt], options: { shell: false } },
      ]);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('refuses opencode when its npm .cmd shim has no native opencode.exe beside it, and starts nothing', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-opencode-npm-missing-'));
    try {
      const prefixDir = join(wd, 'npm');
      writeOpencodeNpmInstall(prefixDir);
      const capturePath = join(wd, 'opencode-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const result = runAdvisorScriptWithPrelude(preludePath, ['opencode', 'ping'], wd, opencodeNpmEnv(wd, prefixDir, capturePath));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('opencode.exe');
      expect(result.stderr).toContain('opencode-ai npm package');
      expect(JSON.parse(readFileSync(capturePath, 'utf8'))).toEqual([]);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes the Windows gemini prompt over stdin to avoid --prompt conflicts and AttachConsole failures', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-gemini-win32-stdin-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['gemini', '--prompt', 'ship safely 你好'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { shell: boolean; encoding: string | null; stdio: string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        command: 'gemini',
        args: ['--version'],
        options: { shell: true, encoding: 'utf8', stdio: 'ignore', input: null },
      });
      expect(calls[1]).toMatchObject({
        command: 'gemini',
        args: ['--yolo'],
        options: { shell: false, encoding: 'utf8', stdio: null, input: 'ship safely 你好' },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes multiline codex prompts over stdin on non-Windows shells', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-codex-multiline-stdin-'));
    const multilinePrompt = 'line one\nline two\nline three';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['codex', '--prompt', multilinePrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { shell: boolean; encoding: string | null; stdio: string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'codex',
        args: ['exec', '--dangerously-bypass-approvals-and-sandbox', '-'],
        options: { shell: false, encoding: 'utf8', stdio: null, input: multilinePrompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes long gemini prompts over stdin on non-Windows shells', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-gemini-long-stdin-'));
    const longPrompt = `prefix ${'x'.repeat(520)}`;
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['gemini', '--prompt', longPrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { windowsVerbatimArguments: boolean; encoding: string | null; stdio: string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'gemini',
        args: ['--yolo'],
        options: { encoding: 'utf8', stdio: null, input: longPrompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('passes multiline antigravity prompts as the -p arg value (agy cannot read the prompt from stdin)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-multiline-argv-'));
    const multilinePrompt = 'line one\nline two\nline three';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', multilinePrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { stdio: string[] | string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      // Even multiline prompts go via argv (safe: spawned without a shell); never stdin.
      expect(calls[1]).toMatchObject({
        command: 'agy',
        args: ['--dangerously-skip-permissions', '-p', multilinePrompt],
        options: { input: null },
      });
      expect(calls[1].options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('passes long antigravity prompts as the -p arg value (no stdin pipe path)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-long-argv-'));
    const longPrompt = `prefix ${'x'.repeat(520)}`;
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', longPrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { stdio: string[] | string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'agy',
        args: ['--dangerously-skip-permissions', '-p', longPrompt],
        options: { input: null },
      });
      expect(calls[1].options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('launches antigravity as `agy --dangerously-skip-permissions -p <prompt>` for short prompts', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-short-argv-'));
    const shortPrompt = 'review this change';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', shortPrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { stdio: string[] | string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'agy',
        args: ['--dangerously-skip-permissions', '-p', shortPrompt],
        options: { input: null },
      });
      expect(calls[1].options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('treats an empty-output antigravity run (exit 0, no stdout) as a failure (#76)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-empty-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', 'reply please'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, SPAWN_CAPTURE_MODE: 'empty-output' },
      );

      // agy exited 0 with no output → advisor must fail rather than silently succeed.
      expect(result.status).toBe(1);
      const stderr = `${result.stderr ?? ''}`;
      expect(stderr).toContain('no output');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('treats an antigravity timeout/hang (SIGTERM/ETIMEDOUT) as a failure (#76)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-timeout-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', 'reply please'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, SPAWN_CAPTURE_MODE: 'timeout' },
      );

      // A killed/timed-out agy run must fail, not hang or record success.
      expect(result.status).toBe(1);
      const stderr = `${result.stderr ?? ''}`;
      expect(stderr).toContain('timed out');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('spawns antigravity with a hard-kill timeout bound (SIGKILL) so a hung agy cannot block forever (#76)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-killcfg-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', 'reply please'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string; args: string[]; options: { timeout: number | null; killSignal: string | null };
      }>;
      const providerRun = calls.find((c) => c.command === 'agy' && !c.args.includes('--version'));
      expect(providerRun).toBeDefined();
      // The kill must be SIGKILL (terminal): a catchable SIGTERM would let a
      // signal-trapping agy hang past the timeout and block spawnSync.
      expect(providerRun!.options.killSignal).toBe('SIGKILL');
      expect(providerRun!.options.timeout).toBe(300000);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('ignores an invalid OMC_ANTIGRAVITY_TIMEOUT_MS override and falls back to the default bound', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-antigravity-badtimeout-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['antigravity', '--prompt', 'reply please'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, OMC_ANTIGRAVITY_TIMEOUT_MS: '-5' },
      );
      expect(result.status).toBe(0);
      expect(`${result.stderr ?? ''}`).toContain('[ask-antigravity] Ignoring invalid OMC_ANTIGRAVITY_TIMEOUT_MS');

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string; args: string[]; options: { timeout: number | null };
      }>;
      const providerRun = calls.find((c) => c.command === 'agy' && !c.args.includes('--version'));
      expect(providerRun!.options.timeout).toBe(300000);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('treats a muse timeout/hang (SIGKILL/ETIMEDOUT) as a failure (#5176)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-muse-timeout-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['muse', '--prompt', 'reply please'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, SPAWN_CAPTURE_MODE: 'timeout' },
      );

      // A killed/timed-out muse run must fail, not hang or record success.
      expect(result.status).toBe(1);
      const stderr = `${result.stderr ?? ''}`;
      expect(stderr).toContain('timed out');
      expect(stderr).toContain('[ask-muse]');
      // The failure is still recorded as an artifact so callers can recover.
      const artifactPath = `${result.stdout ?? ''}`.trim();
      expect(artifactPath).toContain(join('.omc', 'artifacts', 'ask', 'muse-'));
      expect(existsSync(artifactPath)).toBe(true);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('spawns muse with a hard-kill timeout bound (SIGKILL) so a hung muse cannot block forever (#5176)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-muse-killcfg-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['muse', '--prompt', 'reply please'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string; args: string[]; options: { timeout: number | null; killSignal: string | null };
      }>;
      const providerRun = calls.find((c) => c.command === 'muse' && !c.args.includes('--version'));
      expect(providerRun).toBeDefined();
      // The kill must be SIGKILL (terminal): a catchable SIGTERM would let a
      // signal-trapping muse hang past the timeout and block spawnSync.
      expect(providerRun!.options.killSignal).toBe('SIGKILL');
      expect(providerRun!.options.timeout).toBe(300000);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('ignores an invalid OMC_MUSE_TIMEOUT_MS override and falls back to the default bound', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-muse-badtimeout-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['muse', '--prompt', 'reply please'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, OMC_MUSE_TIMEOUT_MS: '-5' },
      );
      expect(result.status).toBe(0);
      expect(`${result.stderr ?? ''}`).toContain('[ask-muse] Ignoring invalid OMC_MUSE_TIMEOUT_MS');

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string; args: string[]; options: { timeout: number | null };
      }>;
      const providerRun = calls.find((c) => c.command === 'muse' && !c.args.includes('--version'));
      expect(providerRun!.options.timeout).toBe(300000);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes multiline claude prompts over stdin so the prompt is never a raw argv value (#3221)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-claude-multiline-stdin-'));
    const multilinePrompt = 'line one\nline two\nline three';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['claude', '--prompt', multilinePrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { stdio: string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'claude',
        args: ['-p'],
        options: { stdio: null, input: multilinePrompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes frontmatter claude prompts over stdin so a leading dash is not parsed as a CLI option (#3221)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-claude-frontmatter-stdin-'));
    const frontmatterPrompt = '---\ntitle: Plan\n---\nDo the work';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['claude', '--prompt', frontmatterPrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'claude',
        args: ['-p'],
        options: { input: frontmatterPrompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes a short claude prompt that begins with a dash over stdin instead of as argv (#3221)', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-claude-leading-dash-stdin-'));
    const dashPrompt = '--help me design the API';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['claude', '--prompt', dashPrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'claude',
        args: ['-p'],
        options: { input: dashPrompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('keeps a short single-line claude prompt as a `-p <prompt>` argv without piping stdin', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-claude-short-argv-'));
    const shortPrompt = 'review this change';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['claude', '--prompt', shortPrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { stdio: string[] | string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'claude',
        args: ['-p', shortPrompt],
        options: { input: null },
      });
      expect(calls[1].options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('shows install guidance when a Windows codex binary is missing under shell:true', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-codex-win32-missing-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['codex', '--prompt', 'windows missing binary'],
        wd,
        {
          SPAWN_CAPTURE_PATH: capturePath,
          SPAWN_CAPTURE_MODE: 'missing',
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Missing required local CLI binary: codex');
      expect(result.stderr).toContain('codex --version');

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { shell: boolean; encoding: string | null; stdio: string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        command: 'codex',
        args: ['--version'],
        options: { shell: true, encoding: 'utf8', stdio: 'ignore', input: null },
      });
      expect(calls[1]).toMatchObject({
        command: 'where',
        args: ['codex'],
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.each([
    ['codex', ['codex', '--prompt', 'short prompt']],
    ['gemini', ['gemini', '--prompt', 'short prompt']],
    ['antigravity', ['antigravity', '--prompt', 'short prompt']],
    ['claude', ['claude', '--prompt', 'short prompt']],
  ] as const)('closes stdin for %s on non-Windows to prevent hang in piped environments', (provider, args) => {
    const wd = mkdtempSync(join(tmpdir(), `omc-ask-${provider}-stdin-close-`));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        args,
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { shell: boolean; encoding: string | null; stdio: string[] | string | null; input: string | null };
      }>;

      expect(calls).toHaveLength(2);

      // Version probe always ignores stdio
      expect(calls[0].options.stdio).toBe('ignore');

      // Provider spawn must close stdin to prevent hangs when parent stdin is a pipe
      expect(calls[1].options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
      expect(calls[1].options.input).toBeNull();
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('omc ask read-only mode (per call, --read-only)', () => {
  function writeArgvEchoStub(dir: string): string {
    const stubPath = join(dir, 'argv-echo-stub.js');
    writeFileSync(stubPath, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
    return stubPath;
  }

  it('parses --read-only before the prompt and leaves args unchanged without it', () => {
    expect(parseAskArgs(['codex', '--read-only', 'review', 'this'])).toEqual({
      provider: 'codex', prompt: 'review this', readOnly: true,
    });
    expect(parseAskArgs(['codex', 'review', 'this'])).toEqual({ provider: 'codex', prompt: 'review this' });
    expect(parseAskArgs(['codex', 'review', 'this'])).not.toHaveProperty('readOnly');
  });

  it('forwards --read-only to the advisor as the first argument, only when given', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-readonly-forward-'));
    try {
      const stubPath = writeArgvEchoStub(wd);
      const withFlag = runCli(['ask', 'codex', '--read-only', 'review this'], wd, { OMC_ASK_ADVISOR_SCRIPT: stubPath });
      expect(withFlag.status).toBe(0);
      expect(JSON.parse(withFlag.stdout)).toEqual(['--read-only', 'codex', 'review this']);

      const withoutFlag = runCli(['ask', 'codex', 'review this'], wd, { OMC_ASK_ADVISOR_SCRIPT: stubPath });
      expect(withoutFlag.status).toBe(0);
      expect(JSON.parse(withoutFlag.stdout)).toEqual(['codex', 'review this']);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('runs codex read-only with --sandbox read-only instead of bypassing the sandbox', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-codex-readonly-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'codex', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ command: string; args: string[] }>;
      expect(calls[1]).toMatchObject({
        command: 'codex',
        args: ['exec', '--sandbox', 'read-only', 'review this'],
      });
      expect(calls[1].args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('keeps codex args unchanged without --read-only', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-codex-noreadonly-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['codex', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ command: string; args: string[] }>;
      expect(calls[1]).toMatchObject({
        command: 'codex',
        args: ['exec', '--dangerously-bypass-approvals-and-sandbox', 'review this'],
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes a multiline codex read-only prompt over stdin with the read-only sandbox', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-codex-readonly-stdin-'));
    const multilinePrompt = 'line one\nline two';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'codex', multilinePrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { input: string | null };
      }>;
      expect(calls[1]).toMatchObject({
        command: 'codex',
        args: ['exec', '--sandbox', 'read-only', '-'],
        options: { input: multilinePrompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('runs gemini read-only with --approval-mode plan instead of --yolo', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-gemini-readonly-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'gemini', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ command: string; args: string[] }>;
      expect(calls[1]).toMatchObject({
        command: 'gemini',
        args: ['-p', 'review this', '--approval-mode', 'plan'],
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('runs claude read-only with plan permission mode and read-only tools, prompt before the variadic --tools', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-claude-readonly-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'claude', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ command: string; args: string[] }>;
      expect(calls[1]).toMatchObject({
        command: 'claude',
        args: ['-p', 'review this', '--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob'],
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('pipes a multiline claude read-only prompt over stdin with the same read-only options', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-claude-readonly-stdin-'));
    const multilinePrompt = 'line one\nline two';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'claude', multilinePrompt],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { input: string | null };
      }>;
      expect(calls[1]).toMatchObject({
        command: 'claude',
        args: ['-p', '--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob'],
        options: { input: multilinePrompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('fails a provider without a read-only mode before launching it', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-grok-readonly-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'grok', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--read-only is not supported for grok');
      expect(result.stderr).toContain('supported providers: claude, codex, gemini');
      expect(result.stderr).toContain('--allow-write');

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ args: string[] }>;
      expect(calls.some((call) => call.args.includes('--always-approve'))).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('omc ask restricted surface of read-only runs (OMC_RESTRICTED_SURFACE=1)', () => {
  function writeCodexConfig(dir: string, config: string): string {
    const codexHome = join(dir, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'config.toml'), config, 'utf8');
    return codexHome;
  }

  it('switches off the MCP servers of codex in a read-only run and keeps the sandbox bypass out', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-restricted-codex-'));
    try {
      const codexHome = writeCodexConfig(wd, '[mcp_servers.github]\ncommand = "npx"\n[mcp_servers.omc]\ncommand = "omc"\n');
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'codex', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, CODEX_HOME: codexHome, OMC_RESTRICTED_SURFACE: '1' },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ command: string; args: string[] }>;
      expect(calls[1]).toMatchObject({
        command: 'codex',
        args: [
          'exec', '--sandbox', 'read-only',
          '-c', 'mcp_servers.github.enabled=false',
          '-c', 'mcp_servers.omc.enabled=false',
          ...CODEX_RESTRICT_TAIL,
          'review this',
        ],
      });
      expect(calls[1].args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('gives the read-only runs of claude the empty MCP configuration', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-restricted-claude-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'claude', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, OMC_RESTRICTED_SURFACE: '1' },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ command: string; args: string[] }>;
      expect(calls[1].args).toEqual([
        '-p', 'review this', '--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob', ...CLAUDE_RESTRICT_ARGS,
      ]);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('keeps the plain read-only arguments of codex with MCP servers configured when the switch is unset', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-restricted-unset-'));
    try {
      const codexHome = writeCodexConfig(wd, '[mcp_servers.github]\ncommand = "npx"\n');
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'codex', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: capturePath, CODEX_HOME: codexHome },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ command: string; args: string[] }>;
      expect(calls[1]).toMatchObject({ command: 'codex', args: ['exec', '--sandbox', 'read-only', 'review this'] });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('prints one run-log line per Codex server name that the restriction cannot switch off', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-restricted-skipped-'));
    try {
      const codexHome = writeCodexConfig(wd, '[mcp_servers."a.b"]\ncommand = "npx"\n');
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'codex', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: join(wd, 'calls.json'), CODEX_HOME: codexHome, OMC_RESTRICTED_SURFACE: '1' },
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('[ask-codex] restricted surface: codex home config: server "a.b" is not switched off');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('fails the run on an unreadable Codex config only when OMC_RESTRICTED_SURFACE is set to 1', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-restricted-unreadable-'));
    try {
      const codexHome = join(wd, 'codex-home');
      mkdirSync(join(codexHome, 'config.toml'), { recursive: true });
      const preludePath = writeSpawnSyncCapturePreludeNative(wd);
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'codex', 'review this'],
        wd,
        { SPAWN_CAPTURE_PATH: join(wd, 'calls.json'), CODEX_HOME: codexHome, OMC_RESTRICTED_SURFACE: '1' },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('EISDIR');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('hands the Claude configuration to a win32 spawn as a plain file path, without a shell', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-restricted-win32-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd); // sets process.platform = win32
      const result = runAdvisorScriptWithPrelude(
        preludePath,
        ['--read-only', 'claude', 'review this'],
        wd,
        // The fake win32 platform makes os.tmpdir() read TEMP, so the private temp directory needs it set.
        { SPAWN_CAPTURE_PATH: capturePath, OMC_RESTRICTED_SURFACE: '1', TMPDIR: wd, TEMP: wd, TMP: wd },
      );
      expect(result.status).toBe(0);

      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { shell: boolean };
      }>;
      // Claude's run starts without a shell (92e3460ef2): argv reaches it whole, so the path needs no quotes.
      expect(calls[1].options.shell).toBe(false);
      const flag = calls[1].args.indexOf('--mcp-config');
      expect(flag).toBeGreaterThan(-1);
      // The JSON never travels inline, only the path to a file in the private temp dir (TEMP on this fake win32).
      expect(calls[1].args[flag + 1]).toMatch(/mcp-config\.json$/);
      expect(calls[1].args[flag + 1].startsWith(wd)).toBe(true);
      expect(calls[1].args).not.toContain(CLAUDE_EMPTY_MCP_CONFIG);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('omc ask agent-role read-only default (--allow-write)', () => {
  const AGENTS_DIR = join(REPO_ROOT, 'agents');

  it('lists the seven read-only roles of the readonly profile', () => {
    expect([...ASK_READ_ONLY_ROLES].sort()).toEqual([
      'analyst', 'architect', 'code-reviewer', 'critic', 'document-specialist', 'explore', 'security-reviewer',
    ]);
  });

  it('gives every read-only role a disallowedTools entry for Write and Edit', () => {
    for (const role of ASK_READ_ONLY_ROLES) {
      const content = readFileSync(join(AGENTS_DIR, `${role}.md`), 'utf8');
      const line = content.match(/^disallowedTools:(.*)$/m)?.[1] ?? '';
      const denied = line.split(',').map((entry) => entry.trim());
      expect(denied, role).toContain('Write');
      expect(denied, role).toContain('Edit');
    }
  });

  it('sets readOnly for a read-only role and leaves other roles on write access', () => {
    for (const role of ASK_READ_ONLY_ROLES) {
      expect(parseAskArgs(['codex', '--agent-prompt', role, 'x']).readOnly, role).toBe(true);
    }
    for (const role of ['executor', 'verifier', 'scientist']) {
      expect(parseAskArgs(['codex', '--agent-prompt', role, 'x'])).not.toHaveProperty('readOnly');
    }
    expect(parseAskArgs(['codex', '--agent-prompt=CRITIC', 'x']).readOnly).toBe(true);
  });

  it('drops the role default with --allow-write and lets it override an explicit --read-only', () => {
    expect(parseAskArgs(['codex', '--agent-prompt', 'critic', '--allow-write', 'x'])).toEqual({
      provider: 'codex', agentPromptRole: 'critic', prompt: 'x',
    });
    expect(parseAskArgs(['codex', '--read-only', '--allow-write', 'x'])).toEqual({ provider: 'codex', prompt: 'x' });
  });

  it('forwards --read-only to the advisor only for read-only roles without --allow-write', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-role-readonly-'));
    try {
      const stubPath = join(wd, 'argv-echo-stub.js');
      writeFileSync(stubPath, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
      const env = { OMC_ASK_ADVISOR_SCRIPT: stubPath };
      const argvOf = (args: string[]): string[] => {
        const result = runCli(['ask', ...args], wd, env);
        expect(result.status).toBe(0);
        return JSON.parse(result.stdout) as string[];
      };

      expect(argvOf(['codex', '--agent-prompt', 'critic', 'review this'])[0]).toBe('--read-only');
      expect(argvOf(['codex', '--agent-prompt', 'critic', '--allow-write', 'review this'])[0]).toBe('codex');
      expect(argvOf(['codex', '--agent-prompt', 'executor', 'review this'])[0]).toBe('codex');
      expect(argvOf(['codex', '--agent-prompt', 'verifier', 'review this'])[0]).toBe('codex');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('refuses a read-only role on grok before launching grok, and runs it with --allow-write', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-grok-role-'));
    try {
      const binDir = join(wd, 'bin');
      mkdirSync(binDir, { recursive: true });
      const grokPath = join(binDir, 'grok');
      const markerPath = join(wd, 'grok-args.txt');
      writeFileSync(
        grokPath,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake"; exit 0; fi\necho "$@" > "${markerPath}"\nexit 0\n`,
        'utf8',
      );
      chmodSync(grokPath, 0o755);
      const env = {
        OMC_ASK_ADVISOR_SCRIPT: ADVISOR_SCRIPT,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        OMC_STATE_DIR: join(wd, 'state'),
        TMPDIR: wd,
      };

      const refused = runCli(['ask', 'grok', '--agent-prompt', 'critic', 'review this'], wd, env);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('--allow-write');
      expect(existsSync(markerPath)).toBe(false);

      const allowed = runCli(['ask', 'grok', '--agent-prompt', 'critic', '--allow-write', 'review this'], wd, env);
      expect(allowed.status).toBe(0);
      expect(readFileSync(markerPath, 'utf8')).toContain('--always-approve');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('omc ask copilot', () => {
  function writeFakeCopilotBinary(dir: string, argvPath: string): string {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const binPath = join(binDir, 'copilot');
    writeFileSync(
      binPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake"; exit 0; fi\nprintf '%s\\n' "$@" > "${argvPath}"\necho "COPILOT_OK"\nexit 0\n`,
      'utf8',
    );
    chmodSync(binPath, 0o755);
    return binDir;
  }

  function copilotEnv(wd: string, binDir: string, overrides: Record<string, string> = {}): Record<string, string> {
    return {
      OMC_ASK_ADVISOR_SCRIPT: ADVISOR_SCRIPT,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      OMC_STATE_DIR: join(wd, 'state'),
      TMPDIR: wd,
      OMC_COPILOT_CLI: '1',
      OMC_COPILOT_DEFAULT_MODEL: '',
      OMC_EXTERNAL_MODELS_DEFAULT_COPILOT_MODEL: '',
      ...overrides,
    };
  }

  it('accepts copilot as an omc ask provider', () => {
    expect(parseAskArgs(['copilot', 'ping'])).toEqual({ provider: 'copilot', prompt: 'ping' });
  });

  it('runs copilot in programmatic mode with --no-ask-user when OMC_COPILOT_CLI=1', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-copilot-'));
    try {
      const argvPath = join(wd, 'copilot-argv.txt');
      const binDir = writeFakeCopilotBinary(wd, argvPath);
      const result = runCli(['ask', 'copilot', 'ping'], wd, copilotEnv(wd, binDir));

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(argvPath, 'utf8').split('\n').filter(Boolean)).toEqual(['-p', 'ping', '--no-ask-user']);
      const artifactPath = result.stdout.trim().split('\n').pop() ?? '';
      expect(readFileSync(artifactPath, 'utf8')).toContain('COPILOT_OK');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.each<[Record<string, string>, string]>([
    [{ OMC_COPILOT_DEFAULT_MODEL: 'gpt-x' }, 'gpt-x'],
    [{ OMC_COPILOT_DEFAULT_MODEL: 'gpt-x', OMC_EXTERNAL_MODELS_DEFAULT_COPILOT_MODEL: 'm-ext' }, 'm-ext'],
  ])('passes the configured copilot model %#', (overrides, model) => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-copilot-model-'));
    try {
      const argvPath = join(wd, 'copilot-argv.txt');
      const binDir = writeFakeCopilotBinary(wd, argvPath);
      const result = runCli(['ask', 'copilot', 'ping'], wd, copilotEnv(wd, binDir, overrides));

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(argvPath, 'utf8').split('\n').filter(Boolean)).toEqual([
        '-p', 'ping', '--no-ask-user', '--model', model,
      ]);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('refuses copilot without OMC_COPILOT_CLI and names the switch before launching it', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-copilot-off-'));
    try {
      const argvPath = join(wd, 'copilot-argv.txt');
      const binDir = writeFakeCopilotBinary(wd, argvPath);
      const result = runCli(['ask', 'copilot', 'ping'], wd, copilotEnv(wd, binDir, { OMC_COPILOT_CLI: '' }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('OMC_COPILOT_CLI=1');
      expect(result.stderr).not.toMatch(/^\s+at /m);
      expect(result.stderr).not.toContain('throw error');
      expect(existsSync(argvPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('fails with the binary name when copilot is not on PATH', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-copilot-missing-'));
    try {
      const emptyDir = join(wd, 'empty');
      mkdirSync(emptyDir, { recursive: true });
      const result = runCli(['ask', 'copilot', 'ping'], wd, copilotEnv(wd, emptyDir, { PATH: emptyDir }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Missing required local CLI binary: copilot');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('the advisor script refuses copilot without OMC_COPILOT_CLI=1 before it starts the CLI', () => {
    const result = spawnSync(process.execPath, [ADVISOR_SCRIPT, 'copilot', 'fix it'], {
      encoding: 'utf8',
      env: { ...process.env, OMC_COPILOT_CLI: '' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('OMC_COPILOT_CLI=1');
  });

  it('refuses a read-only role on copilot because copilot has no read-only mode here', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-copilot-role-'));
    try {
      const argvPath = join(wd, 'copilot-argv.txt');
      const binDir = writeFakeCopilotBinary(wd, argvPath);
      const result = runCli(
        ['ask', 'copilot', '--agent-prompt', 'explore', 'review this'],
        wd,
        copilotEnv(wd, binDir),
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--read-only is not supported for copilot');
      expect(existsSync(argvPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('scripts/lib/provider-args.mjs', () => {
  it('keeps the argument lists of the seven providers unchanged without readOnly', () => {
    expect(buildProviderArgs('claude', 'p')).toEqual(['-p', 'p']);
    expect(buildProviderArgs('codex', 'p')).toEqual(['exec', '--dangerously-bypass-approvals-and-sandbox', 'p']);
    expect(buildProviderArgs('gemini', 'p')).toEqual(['-p', 'p', '--yolo']);
    expect(buildProviderArgs('antigravity', 'p')).toEqual(['--dangerously-skip-permissions', '-p', 'p']);
    expect(buildProviderArgs('grok', 'p', { promptFile: 'f' })).toEqual(['--prompt-file', 'f', '--always-approve']);
    expect(buildProviderArgs('cursor', 'p')).toEqual(['--print', '--force', '--trust', '--sandbox', 'disabled', 'p']);
    expect(buildProviderArgs('muse', 'p', { promptFile: 'f' })).toEqual([
      'exec', '--prompt-file', 'f', '--approval-mode', 'never', '--user-input-auto-resolve',
    ]);
  });

  it('builds the read-only arguments for codex, gemini and claude without the sandbox bypass', () => {
    const codex = buildProviderArgs('codex', 'p', { readOnly: true });
    expect(codex).toEqual(['exec', '--sandbox', 'read-only', 'p']);
    expect(codex).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(buildProviderArgs('gemini', 'p', { readOnly: true })).toEqual(['-p', 'p', '--approval-mode', 'plan']);
    expect(buildProviderArgs('claude', 'p', { readOnly: true })).toEqual([
      '-p', 'p', '--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob',
    ]);
  });

  it('builds the copilot programmatic arguments and adds --model only when a model is set', () => {
    expect(buildProviderArgs('copilot', 'p')).toEqual(['-p', 'p', '--no-ask-user']);
    expect(buildProviderArgs('copilot', 'p', { model: 'gpt-x' })).toEqual([
      '-p', 'p', '--no-ask-user', '--model', 'gpt-x',
    ]);
  });

  it('keeps the copilot prompt off argv when it is piped on stdin, whatever cmd.exe would read in it', () => {
    const prompt = 'review & run | cat < a > b "quoted"\n<tag>\n--agent-prompt';
    expect(buildProviderArgs('copilot', prompt, { pipePromptViaStdin: true })).toEqual(['--no-ask-user']);
    expect(buildProviderArgs('copilot', prompt, { pipePromptViaStdin: true, model: 'gpt-x' })).toEqual([
      '--no-ask-user', '--model', 'gpt-x',
    ]);
    expect(buildProviderArgs('copilot', prompt)).toEqual(['-p', prompt, '--no-ask-user']);
  });

  it('on Windows pipes the copilot prompt over stdin, never argv', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-copilot-win32-stdin-'));
    const prompt = 'review & run | cat < a > b "quoted"\n<tag>\n--agent-prompt';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd); // sets process.platform = win32
      const result = runAdvisorScriptWithPrelude(preludePath, ['copilot', '--prompt', prompt], wd, {
        SPAWN_CAPTURE_PATH: capturePath,
        OMC_COPILOT_CLI: '1',
        OMC_COPILOT_DEFAULT_MODEL: '',
        OMC_EXTERNAL_MODELS_DEFAULT_COPILOT_MODEL: '',
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { windowsVerbatimArguments: boolean; input: string | null };
      }>;
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ command: 'copilot', args: ['--version'] });
      expect(calls[1]).toMatchObject({
        command: 'copilot',
        args: ['--no-ask-user'],
        options: { windowsVerbatimArguments: false, input: prompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('on Windows pipes a short claude prompt with & and | over stdin, never argv', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-claude-win32-stdin-'));
    const prompt = 'hello & echo second | more 100%';
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd); // sets process.platform = win32
      const result = runAdvisorScriptWithPrelude(preludePath, ['claude', '--prompt', prompt], wd, {
        SPAWN_CAPTURE_PATH: capturePath,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{
        command: string;
        args: string[];
        options: { windowsVerbatimArguments: boolean; input: string | null };
      }>;
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        command: 'claude',
        args: ['-p'],
        options: { windowsVerbatimArguments: false, input: prompt },
      });
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('on Windows refuses a copilot model with cmd.exe metacharacters before the launch', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-copilot-win32-model-'));
    try {
      const capturePath = join(wd, 'spawn-sync-calls.json');
      const preludePath = writeSpawnSyncCapturePrelude(wd); // sets process.platform = win32
      const result = runAdvisorScriptWithPrelude(preludePath, ['copilot', '--prompt', 'ship it'], wd, {
        SPAWN_CAPTURE_PATH: capturePath,
        OMC_COPILOT_CLI: '1',
        OMC_COPILOT_DEFAULT_MODEL: 'a&b',
        OMC_EXTERNAL_MODELS_DEFAULT_COPILOT_MODEL: '',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('model "a&b" has characters cmd.exe would interpret');
      const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ args: string[] }>;
      expect(calls.map((call) => call.args)).toEqual([['--version']]);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('appends restrictArgs to the read-only codex and claude arguments only', () => {
    const restrictArgs = ['-c', 'web_search="disabled"'];
    expect(buildProviderArgs('codex', 'p', { readOnly: true, restrictArgs })).toEqual([
      'exec', '--sandbox', 'read-only', '-c', 'web_search="disabled"', 'p',
    ]);
    expect(buildProviderArgs('claude', 'p', { readOnly: true, restrictArgs: CLAUDE_RESTRICT_ARGS })).toEqual([
      '-p', 'p', '--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob', ...CLAUDE_RESTRICT_ARGS,
    ]);
    expect(buildProviderArgs('codex', 'p', { restrictArgs })).toEqual(['exec', '--dangerously-bypass-approvals-and-sandbox', 'p']);
    expect(buildProviderArgs('gemini', 'p', { readOnly: true, restrictArgs })).toEqual(['-p', 'p', '--approval-mode', 'plan']);
  });

  it('maps each provider to its CLI binary', () => {
    expect(PROVIDER_BINARIES).toEqual({
      claude: 'claude',
      codex: 'codex',
      gemini: 'gemini',
      antigravity: 'agy',
      grok: 'grok',
      cursor: 'cursor-agent',
      muse: 'muse',
      copilot: 'copilot',
      opencode: 'opencode',
      blackbox: 'blackbox',
      openhands: 'openhands',
    });
  });

  it('builds the run, prompt and headless arguments of opencode, blackbox and openhands', () => {
    expect(buildProviderArgs('opencode', 'p')).toEqual(['run', 'p']);
    expect(buildProviderArgs('opencode', '---\nrole')).toEqual(['run', '--', '---\nrole']);
    expect(buildProviderArgs('blackbox', 'p')).toEqual(['--yolo', '--prompt=p']);
    expect(buildProviderArgs('openhands', 'p')).toEqual([
      '--headless', '--json', '--exit-without-confirmation', '--task=p',
    ]);
    expect(buildProviderArgs('openhands', 'p', { overrideWithEnvs: true })).toEqual([
      '--headless', '--json', '--exit-without-confirmation', '--override-with-envs', '--task=p',
    ]);
  });

  it('takes the openhands answer from the FinishAction event and ignores banner and non-JSON lines', () => {
    const stream = [
      '+------+',
      '{"kind":"ActionEvent","action":{"kind":"TerminalAction","command":"ls"}}',
      '{"kind":"ActionEvent","action":{"kind":"FinishAction","message":"GOTOWE-42"}}',
      'Goodbye!',
    ].join('\n');
    expect(extractOpenhandsAnswer(stream)).toBe('GOTOWE-42');
    expect(extractOpenhandsAnswer('banner only\nGoodbye!')).toBeUndefined();
  });

  it('sets OPENHANDS_SUPPRESS_BANNER only for openhands', () => {
    expect(buildProviderEnv('openhands', { A: '1' })).toEqual({ A: '1', OPENHANDS_SUPPRESS_BANNER: '1' });
    expect(buildProviderEnv('opencode', { A: '1' })).toEqual({ A: '1' });
  });
});

describe('omc ask opencode, blackbox and openhands', () => {
  function writeFakeBinary(dir: string, name: string, body: string[]): string {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const binPath = join(binDir, name);
    writeFileSync(
      binPath,
      ['#!/bin/sh', 'if [ "$1" = "--version" ]; then echo "fake"; exit 0; fi', ...body, ''].join('\n'),
      'utf8',
    );
    chmodSync(binPath, 0o755);
    return binDir;
  }

  function providerEnv(wd: string, binDir: string, overrides: Record<string, string> = {}): Record<string, string> {
    return {
      OMC_ASK_ADVISOR_SCRIPT: ADVISOR_SCRIPT,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      OMC_STATE_DIR: join(wd, 'state'),
      TMPDIR: wd,
      HOME: wd,
      LLM_MODEL: '',
      ...overrides,
    };
  }

  const hasScript = spawnSync('script', ['--version']).error === undefined;

  // The FinishAction event is the only answer openhands gives; exit 0 without one is a failed run.
  const OPENHANDS_FINISH = `printf '%s\\n' '{"action":{"kind":"FinishAction","message":"OPENHANDS_OK"}}'`;

  it('accepts the three providers as omc ask providers', () => {
    expect(parseAskArgs(['opencode', 'ping'])).toEqual({ provider: 'opencode', prompt: 'ping' });
    expect(parseAskArgs(['blackbox', 'ping'])).toEqual({ provider: 'blackbox', prompt: 'ping' });
    expect(parseAskArgs(['openhands', 'ping'])).toEqual({ provider: 'openhands', prompt: 'ping' });
  });

  it('runs opencode with run and the prompt, and keeps its output in the artifact', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-opencode-'));
    try {
      const binDir = writeFakeBinary(wd, 'opencode', ['echo "run $*"']);
      const result = runCli(['ask', 'opencode', 'napisz test'], wd, providerEnv(wd, binDir));

      expect(result.status, result.stderr).toBe(0);
      const artifactPath = result.stdout.trim().split('\n').pop() ?? '';
      expect(artifactPath).toMatch(/opencode-napisz-test-.*\.md$/);
      expect(readFileSync(artifactPath, 'utf8')).toContain('run napisz test');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('ends the options before a role prompt that starts with --- on opencode', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-opencode-role-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'opencode', [`printf '%s\\n' "$@" > "${argvPath}"`, 'echo OPENCODE_OK']);
      // critic is a read-only role; opencode has no read-only mode here, so the role needs --allow-write.
      const result = runCli(
        ['ask', 'opencode', '--agent-prompt', 'critic', '--allow-write', 'ocen plan'],
        wd,
        providerEnv(wd, binDir),
      );

      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(argvPath, 'utf8').split('\n').filter(Boolean);
      expect(argv[0]).toBe('run');
      expect(argv[1]).toBe('--');
      expect(argv[2].startsWith('---')).toBe(true);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('refuses a read-only role on opencode without --allow-write', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-opencode-ro-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'opencode', [`printf '%s\\n' "$@" > "${argvPath}"`]);
      const result = runCli(['ask', 'opencode', '--agent-prompt', 'critic', 'ocen plan'], wd, providerEnv(wd, binDir));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--read-only is not supported for opencode');
      expect(existsSync(argvPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('passes --override-with-envs and reads the answer from the FinishAction event when LLM_MODEL is set', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'openhands', [
        `printf '%s\\n' "$@" > "${argvPath}"`,
        'echo "+--------------+"',
        `printf '%s\\n' '{"kind":"ActionEvent","action":{"kind":"FinishAction","message":"GOTOWE-42"}}'`,
        'echo "Goodbye!"',
      ]);
      const result = runCli(['ask', 'openhands', 'ping'], wd, providerEnv(wd, binDir, { LLM_MODEL: 'x' }));

      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(argvPath, 'utf8').split('\n').filter(Boolean);
      expect(argv).toEqual(['--headless', '--json', '--exit-without-confirmation', '--override-with-envs', '--task=ping']);
      const artifactPath = result.stdout.trim().split('\n').pop() ?? '';
      expect(readFileSync(artifactPath, 'utf8')).toContain('```text\nGOTOWE-42\n```');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('reads the answer from a FinishAction event that spans several lines', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-multiline-'));
    try {
      const binDir = writeFakeBinary(wd, 'openhands', [
        'echo "+--------------+"',
        `printf '%s\\n' '{' '  "kind": "ActionEvent",' '  "action": {' '    "kind": "FinishAction",' '    "message": "WIELO-7 }"' '  }' '}'`,
        'echo "Goodbye!"',
      ]);
      const result = runCli(['ask', 'openhands', 'ping'], wd, providerEnv(wd, binDir, { LLM_MODEL: 'x' }));

      expect(result.status, result.stderr).toBe(0);
      const artifactPath = result.stdout.trim().split('\n').pop() ?? '';
      expect(readFileSync(artifactPath, 'utf8')).toContain('```text\nWIELO-7 }\n```');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('refuses openhands without LLM_MODEL or settings.json and names both before starting it', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-missing-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'openhands', [`printf '%s\\n' "$@" > "${argvPath}"`]);
      const result = runCli(['ask', 'openhands', 'ping'], wd, providerEnv(wd, binDir));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('LLM_MODEL');
      expect(result.stderr).toContain('settings.json');
      expect(existsSync(argvPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('runs openhands from ~/.openhands/agent_settings.json without --override-with-envs when LLM_MODEL is unset', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-settings-'));
    try {
      mkdirSync(join(wd, '.openhands'), { recursive: true });
      writeFileSync(join(wd, '.openhands', 'agent_settings.json'), '{}', 'utf8');
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'openhands', [`printf '%s\\n' "$@" > "${argvPath}"`, OPENHANDS_FINISH]);
      const result = runCli(['ask', 'openhands', 'ping'], wd, providerEnv(wd, binDir));

      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(argvPath, 'utf8').split('\n').filter(Boolean);
      expect(argv).not.toContain('--override-with-envs');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('runs blackbox with --yolo and --prompt under a terminal wrapper', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-blackbox-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'blackbox', [`printf '%s\\n' "$@" > "${argvPath}"`, 'echo BLACKBOX_OK']);
      const result = runCli(['ask', 'blackbox', 'ping'], wd, providerEnv(wd, binDir));

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(argvPath, 'utf8').split('\n').filter(Boolean)).toEqual(['--yolo', '--prompt=ping']);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || !hasScript)('runs blackbox under sh whatever the user SHELL is, and blackbox keeps the user SHELL', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-blackbox-shell-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const shellPath = join(wd, 'shell.txt');
      const binDir = writeFakeBinary(wd, 'blackbox', [
        `printf '%s\\n' "$@" > "${argvPath}"`,
        `printf '%s' "$SHELL" > "${shellPath}"`,
        'echo BLACKBOX_OK',
      ]);
      // util-linux script runs its command through $SHELL, and a shell that does not exist cannot run it.
      const result = runCli(['ask', 'blackbox', 'ping'], wd, providerEnv(wd, binDir, { SHELL: '/nonexistent/fish' }));

      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(argvPath, 'utf8').split('\n').filter(Boolean)).toEqual(['--yolo', '--prompt=ping']);
      expect(readFileSync(shellPath, 'utf8')).toBe('/nonexistent/fish');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('finds openhands settings in OPENHANDS_PERSISTENCE_DIR, which replaces ~/.openhands', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-persist-'));
    try {
      const persistDir = join(wd, 'persist');
      mkdirSync(persistDir, { recursive: true });
      mkdirSync(join(wd, '.openhands'), { recursive: true });
      writeFileSync(join(wd, '.openhands', 'agent_settings.json'), '{}', 'utf8');
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'openhands', [`printf '%s\\n' "$@" > "${argvPath}"`, OPENHANDS_FINISH]);

      // ~/.openhands/agent_settings.json is not read once OPENHANDS_PERSISTENCE_DIR is set.
      const refused = runCli(['ask', 'openhands', 'ping'], wd, providerEnv(wd, binDir, { OPENHANDS_PERSISTENCE_DIR: persistDir }));
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(join(persistDir, 'agent_settings.json'));
      expect(existsSync(argvPath)).toBe(false);

      writeFileSync(join(persistDir, 'agent_settings.json'), '{}', 'utf8');
      const result = runCli(['ask', 'openhands', 'ping'], wd, providerEnv(wd, binDir, { OPENHANDS_PERSISTENCE_DIR: persistDir }));
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(argvPath, 'utf8').split('\n').filter(Boolean)).not.toContain('--override-with-envs');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('fails openhands that exits 0 without a FinishAction event', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-nofinish-'));
    try {
      const binDir = writeFakeBinary(wd, 'openhands', ['echo "the conversation ended with an error"']);
      const result = runCli(['ask', 'openhands', 'ping'], wd, providerEnv(wd, binDir, { LLM_MODEL: 'x' }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('exited 0 without a FinishAction event');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('refuses blackbox on Windows, which has no terminal wrapper here', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-blackbox-win-'));
    try {
      const binDir = writeFakeBinary(wd, 'blackbox', ['echo BLACKBOX_OK']);
      const result = runCli(['ask', 'blackbox', 'ping'], wd, providerEnv(wd, binDir));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Windows');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('stops opencode after OMC_OPENCODE_TIMEOUT_MS and reports the timeout', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-opencode-timeout-'));
    try {
      const binDir = writeFakeBinary(wd, 'opencode', ['exec sleep 5']);
      const result = runCli(['ask', 'opencode', 'ping'], wd, providerEnv(wd, binDir, { OMC_OPENCODE_TIMEOUT_MS: '1000' }));

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('[ask-opencode] opencode timed out after 1000ms');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('ignores an invalid OMC_OPENHANDS_TIMEOUT_MS and names it', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-timeout-'));
    try {
      const binDir = writeFakeBinary(wd, 'openhands', [OPENHANDS_FINISH]);
      const result = runCli(
        ['ask', 'openhands', 'ping'],
        wd,
        providerEnv(wd, binDir, { LLM_MODEL: 'x', OMC_OPENHANDS_TIMEOUT_MS: '-5' }),
      );

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain('[ask-openhands] Ignoring invalid OMC_OPENHANDS_TIMEOUT_MS');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || !hasScript)('kills blackbox and its child after OMC_BLACKBOX_TIMEOUT_MS, so no write follows the timeout', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-blackbox-timeout-'));
    try {
      const markerPath = join(wd, 'marker.txt');
      // The fake ignores SIGHUP (the signal a closed terminal sends), so only an explicit kill stops it.
      // The minimum timeout is 1000 ms; a shorter value falls back to the 300 s default and the fake would finish.
      const binDir = writeFakeBinary(wd, 'blackbox', ['trap "" HUP', 'sleep 2', `touch "${markerPath}"`]);
      const result = runCli(['ask', 'blackbox', 'ping'], wd, providerEnv(wd, binDir, { OMC_BLACKBOX_TIMEOUT_MS: '1000' }));

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('[ask-blackbox] blackbox timed out after 1000ms');
      spawnSync('sleep', ['1.5']);
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('names script(1) and refuses blackbox when script is not on PATH', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-blackbox-noscript-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'blackbox', [`printf '%s\\n' "$@" > "${argvPath}"`]);
      // PATH holds only the fake blackbox, so script(1) cannot be found.
      const result = runCli(['ask', 'blackbox', 'ping'], wd, providerEnv(wd, binDir, { PATH: binDir }));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('[ask-blackbox] script(1) is required');
      expect(existsSync(argvPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || !hasScript)('passes a role prompt that starts with --- to blackbox as the --prompt value', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-blackbox-role-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'blackbox', [`printf '%s\\n' "$@" > "${argvPath}"`, 'echo BLACKBOX_OK']);
      const result = runCli(
        ['ask', 'blackbox', '--agent-prompt', 'critic', '--allow-write', 'ocen plan'],
        wd,
        providerEnv(wd, binDir),
      );

      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(argvPath, 'utf8').split('\n').filter(Boolean);
      expect(argv[0]).toBe('--yolo');
      expect(argv[1].startsWith('--prompt=---')).toBe(true);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('passes a role prompt that starts with --- to openhands attached to --task', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-role-'));
    try {
      mkdirSync(join(wd, '.openhands'), { recursive: true });
      writeFileSync(join(wd, '.openhands', 'agent_settings.json'), '{}', 'utf8');
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'openhands', [`printf '%s\\n' "$@" > "${argvPath}"`, OPENHANDS_FINISH]);
      const result = runCli(
        ['ask', 'openhands', '--agent-prompt', 'critic', '--allow-write', 'ocen plan'],
        wd,
        providerEnv(wd, binDir),
      );

      expect(result.status, result.stderr).toBe(0);
      const argv = readFileSync(argvPath, 'utf8').split('\n').filter(Boolean);
      expect(argv.slice(0, 3)).toEqual(['--headless', '--json', '--exit-without-confirmation']);
      // A separate `---` value would be an argparse error; attached to `--task=` it is the task text.
      expect(argv[3]).toBe('--task=---');
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('refuses a read-only role on blackbox without --allow-write', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-blackbox-ro-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'blackbox', [`printf '%s\\n' "$@" > "${argvPath}"`]);
      const result = runCli(['ask', 'blackbox', '--agent-prompt', 'critic', 'ocen plan'], wd, providerEnv(wd, binDir));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--read-only is not supported for blackbox');
      expect(existsSync(argvPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });

  it('refuses a read-only role on openhands without --allow-write', () => {
    const wd = mkdtempSync(join(tmpdir(), 'omc-ask-openhands-ro-'));
    try {
      const argvPath = join(wd, 'argv.txt');
      const binDir = writeFakeBinary(wd, 'openhands', [`printf '%s\\n' "$@" > "${argvPath}"`]);
      const result = runCli(['ask', 'openhands', '--agent-prompt', 'critic', 'ocen plan'], wd, providerEnv(wd, binDir));

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--read-only is not supported for openhands');
      expect(existsSync(argvPath)).toBe(false);
    } finally {
      rmSync(wd, { recursive: true, force: true });
    }
  });
});

describe('resolveAskAdvisorScriptPath', () => {
  it('resolves canonical env and supports package-root relative paths', () => {
    const packageRoot = '/tmp/pkg-root';
    expect(resolveAskAdvisorScriptPath(packageRoot, { OMC_ASK_ADVISOR_SCRIPT: 'scripts/custom.js' } as NodeJS.ProcessEnv))
      .toBe('/tmp/pkg-root/scripts/custom.js');
    expect(resolveAskAdvisorScriptPath(packageRoot, { OMC_ASK_ADVISOR_SCRIPT: '/opt/custom.js' } as NodeJS.ProcessEnv))
      .toBe('/opt/custom.js');
  });
});

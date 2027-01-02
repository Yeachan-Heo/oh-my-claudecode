import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { tmpdir } from 'os';
import { probeCli } from '../cli-detection.js';

const isWindows = process.platform === 'win32';

// where.exe expands short 8.3 segments, so compare canonical filesystem identity.
function canonicalWindowsPath(value: string): string {
  return realpathSync.native(value).toLowerCase();
}

// Prefer a small system executable so the probe does not depend on copying the
// full Node binary (newly written large executables can exceed the 3s version
// timeout while Windows Defender scans them). Fall back to Node via hardlink
// or copy when curl.exe is unavailable.
function fixtureExeSource(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  if (systemRoot) {
    const curlPath = join(systemRoot, 'System32', 'curl.exe');
    if (existsSync(curlPath)) return curlPath;
  }
  return process.execPath;
}

function installFixtureExe(destinationPath: string): void {
  const sourcePath = fixtureExeSource();
  try {
    linkSync(sourcePath, destinationPath);
  } catch {
    copyFileSync(sourcePath, destinationPath);
  }
}

describe.skipIf(!isWindows)('cli-detection native Windows integration', () => {
  let fixtureRoot: string | undefined;
  let originalPath: string | undefined;
  let originalPathext: string | undefined;
  let originalComspec: string | undefined;
  let originalCOMSPEC: string | undefined;
  let sentinelPath: string | undefined;
  let originalSentinelEnv: string | undefined;


  beforeEach(() => {
    originalPath = process.env.PATH;
    originalPathext = process.env.PATHEXT;
    originalComspec = process.env.ComSpec;
    originalCOMSPEC = process.env.COMSPEC;
    originalSentinelEnv = process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH;
    fixtureRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc cli detection ')));
    sentinelPath = join(fixtureRoot, 'injected-side-effect.txt');
    process.env.PATH = `${fixtureRoot}${delimiter}${originalPath ?? ''}`;
    process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalPathext === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = originalPathext;
    if (originalComspec === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = originalComspec;
    if (originalCOMSPEC === undefined) delete process.env.COMSPEC;
    else process.env.COMSPEC = originalCOMSPEC;
    if (originalSentinelEnv === undefined) delete process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH;
    else process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH = originalSentinelEnv;
    if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fixtureRoot = undefined;
    sentinelPath = undefined;
  });

  // Places a batch file in a directory with the given name and checks that cmd.exe runs it for the probe.
  function expectBatchRunsFromDirectory(directoryName: string): void {
    const batchDir = join(fixtureRoot!, directoryName);
    mkdirSync(batchDir, { recursive: true });
    const batchPath = join(batchDir, 'omc-literal.cmd');
    writeFileSync(
      batchPath,
      [
        '@echo off',
        'if /i not "%~1"=="--version" exit /b 17',
        '>>"%OMC_CLI_DETECTION_EXPECTED_LAUNCH%" echo expected-launch',
        'echo omc-literal 1.0.0',
        '',
      ].join('\r\n'),
      'utf8',
    );
    const launchLog = join(fixtureRoot!, 'expected-launch.txt');
    process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH = launchLog;
    process.env.PATH = `${batchDir}${delimiter}${originalPath ?? ''}`;

    const result = probeCli('omc-literal');
    expect(result).toMatchObject({ found: true, version: 'omc-literal 1.0.0' });
    expect(result.path).toBeDefined();
    expect(canonicalWindowsPath(result.path!)).toBe(canonicalWindowsPath(batchPath));
    const launches = readFileSync(launchLog, 'utf8').split(/\r?\n/).filter(Boolean);
    expect(launches).toEqual(['expected-launch']);
  }

  it('runs a batch path in a parenthesized directory through cmd.exe', () => {
    expectBatchRunsFromDirectory('tools (x86)');
  });

  it.each([
    ['apostrophe', "literal'dir"],
    ['at sign', 'literal@dir'],
    ['plus', 'literal+dir'],
    ['comma', 'literal,dir'],
    ['equals', 'literal=dir'],
    ['dollar', 'literal$dir'],
    ['tilde', 'literal~dir'],
  ])('runs a batch path with a %s character in its directory through cmd.exe', (_name, directoryName) => {
    expectBatchRunsFromDirectory(directoryName);
  });

  it('resolves a temporary .exe through where.exe and PATHEXT', () => {
    const exePath = join(fixtureRoot!, 'omc-native-exe.exe');
    installFixtureExe(exePath);

    const result = probeCli('omc-native-exe');

    expect(result.found).toBe(true);
    expect(result.path).toBeDefined();
    expect(canonicalWindowsPath(result.path!)).toBe(canonicalWindowsPath(exePath));
    expect(result.version).toBeDefined();
  });

  it('chooses the first absolute where.exe result and preserves spaces in a safe batch path', () => {
    const first = join(fixtureRoot!, 'first');
    const second = join(fixtureRoot!, 'second');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    copyFileSync(process.execPath, join(first, 'omc-multi.exe'));
    copyFileSync(process.execPath, join(second, 'omc-multi.exe'));

    const safeBatch = join(fixtureRoot!, 'safe-provider.cmd');
    writeFileSync(
      safeBatch,
      [
        '@echo off',
        'if /i not "%~1"=="--version" exit /b 17',
        '>>"%OMC_CLI_DETECTION_EXPECTED_LAUNCH%" echo expected-launch',
        'echo safe-provider 1.0.0',
        '',
      ].join('\r\n'),
      'utf8',
    );
    process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH = join(fixtureRoot!, 'expected-launch.txt');
    process.env.PATH = `${fixtureRoot!}${delimiter}${first}${delimiter}${second}${delimiter}${originalPath ?? ''}`;

    const multi = probeCli('omc-multi');
    expect(multi.found).toBe(true);
    expect(multi.path).toBeDefined();
    expect(canonicalWindowsPath(multi.path!)).toBe(canonicalWindowsPath(join(first, 'omc-multi.exe')));

    const safe = probeCli('safe-provider');
    expect(safe).toMatchObject({ found: true, version: 'safe-provider 1.0.0' });
    expect(safe.path).toBeDefined();
    expect(canonicalWindowsPath(safe.path!)).toBe(canonicalWindowsPath(safeBatch));
    const launches = readFileSync(process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH!, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);
    expect(launches).toEqual(['expected-launch']);
  });

  it('refuses a batch path with a percent sign or a bang and never starts it', () => {
    process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH = sentinelPath!;

    for (const character of ['%', '!']) {
      const unsafeDir = join(fixtureRoot!, `unsafe${character}dir`);
      mkdirSync(unsafeDir, { recursive: true });
      const unsafeBatch = join(unsafeDir, 'omc-unsafe.cmd');
      writeFileSync(
        unsafeBatch,
        [
          '@echo off',
          '>>"%OMC_CLI_DETECTION_EXPECTED_LAUNCH%" echo injected',
          'echo should-not-run',
          '',
        ].join('\r\n'),
        'utf8',
      );
      rmSync(sentinelPath!, { force: true });
      process.env.PATH = `${unsafeDir}${delimiter}${originalPath ?? ''}`;

      const result = probeCli('omc-unsafe');
      expect(result).toMatchObject({
        found: true,
        error: 'version probe skipped: batch path is not literal-safe',
      });
      expect(result.path).toBeDefined();
      expect(canonicalWindowsPath(result.path!)).toBe(canonicalWindowsPath(unsafeBatch));
      expect(existsSync(sentinelPath!)).toBe(false);
    }
  });

  it('keeps caret, ampersand and parenthesis in a batch path inside its quotes, with one launch', () => {
    const launchLog = join(fixtureRoot!, 'literal-launch.txt');
    process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH = launchLog;

    for (const character of ['^', '&', '(', ')']) {
      const literalDir = join(fixtureRoot!, `literal${character}dir`);
      mkdirSync(literalDir, { recursive: true });
      const literalBatch = join(literalDir, 'omc-literal.cmd');
      writeFileSync(
        literalBatch,
        [
          '@echo off',
          'if /i not "%~1"=="--version" exit /b 17',
          '>>"%OMC_CLI_DETECTION_EXPECTED_LAUNCH%" echo expected-launch',
          'echo literal-path 1.0.0',
          '',
        ].join('\r\n'),
        'utf8',
      );
      rmSync(launchLog, { force: true });
      process.env.PATH = `${literalDir}${delimiter}${originalPath ?? ''}`;

      // An unquoted caret, ampersand or parenthesis would split or alter the path, so the version line would not be read.
      const result = probeCli('omc-literal');
      expect(result).toMatchObject({ found: true, version: 'literal-path 1.0.0' });
      expect(canonicalWindowsPath(result.path!)).toBe(canonicalWindowsPath(literalBatch));
      const launches = readFileSync(launchLog, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean);
      expect(launches).toEqual(['expected-launch']);
    }
  });

  it('finds a batch file in a directory with a non-ASCII letter and parentheses', () => {
    const dir = join(fixtureRoot!, 'zażółć (test)');
    mkdirSync(dir, { recursive: true });
    const batch = join(dir, 'omc-polish.cmd');
    writeFileSync(batch, ['@echo off', 'echo polish-path 1.0.0', ''].join('\r\n'), 'utf8');
    process.env.PATH = `${dir}${delimiter}${originalPath ?? ''}`;

    // where.exe may print this path in the console code page, which reads back as U+FFFD; the PATH search then finds the file.
    const result = probeCli('omc-polish');

    expect(result).toMatchObject({ found: true, version: 'polish-path 1.0.0' });
    expect(canonicalWindowsPath(result.path!)).toBe(canonicalWindowsPath(batch));
  });

  it('probes an npm package bin through node and never starts its .cmd shim', () => {
    const prefix = join(fixtureRoot!, 'npm-prefix');
    const packageDir = join(prefix, 'node_modules', 'omc-npm-bin');
    const launchLog = join(fixtureRoot!, 'shim-launch.txt');
    mkdirSync(join(packageDir, 'bin'), { recursive: true });
    writeFileSync(
      join(packageDir, 'package.json'),
      JSON.stringify({ name: 'omc-npm-bin', version: '1.0.0', bin: { 'omc-npm-bin': 'bin/omc-npm-bin.js' } }),
      'utf8',
    );
    writeFileSync(
      join(packageDir, 'bin', 'omc-npm-bin.js'),
      [
        "if (process.argv[2] !== '--version') process.exit(17);",
        "process.stdout.write('omc-npm-bin 1.0.0\\n');",
        '',
      ].join('\n'),
      'utf8',
    );

    // The shim as npm writes it beside node_modules. It logs its own start, so a probe that runs the shim leaves a trace.
    const shim = join(prefix, 'omc-npm-bin.cmd');
    writeFileSync(
      shim,
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        '',
        '>>"%OMC_CLI_DETECTION_EXPECTED_LAUNCH%" echo shim-started',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        '  SET PATHEXT=%PATHEXT:;.JS;=;%',
        ')',
        '',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\omc-npm-bin\\bin\\omc-npm-bin.js" %*',
        '',
      ].join('\r\n'),
      'utf8',
    );
    process.env.OMC_CLI_DETECTION_EXPECTED_LAUNCH = launchLog;
    process.env.PATH = `${prefix}${delimiter}${originalPath ?? ''}`;

    const result = probeCli('omc-npm-bin');

    // The version comes from the bin script, and the shim never starts, so the probe ran node on the script directly.
    expect(result).toMatchObject({ found: true, version: 'omc-npm-bin 1.0.0' });
    expect(canonicalWindowsPath(result.path!)).toBe(canonicalWindowsPath(shim));
    expect(existsSync(launchLog)).toBe(false);
  });

  it('does not execute unsafe candidate names or create an injection sentinel', () => {
    const unsafeNames = ['unsafe%provider', 'unsafe!provider', 'unsafe^provider', 'unsafe&provider', 'unsafe|provider', 'unsafe<provider', 'unsafe>provider', 'unsafe(provider)', 'unsafe"provider', 'unsafe\nprovider'];

    for (const binary of unsafeNames) {
      expect(probeCli(binary)).toEqual({ found: false, error: 'invalid CLI name' });
    }
    expect(existsSync(sentinelPath!)).toBe(false);
  });
});

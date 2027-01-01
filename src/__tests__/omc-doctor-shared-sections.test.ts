import { describe, test, expect } from 'vitest';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allCommands, bashBlocks, blockOf, codeOf, commands, GUIDE_CALL, GUIDE_GUARD, SECRET_GATE, locateScript, locatorLine, ROOT, runBlock, runCommand, runnable, SCRIPT, scriptSection, scriptText, skillAndGuide, guideSection } from './helpers/omc-doctor-cache-fixture.js';
import { copyPluginSyncPayload } from '../installer/index.js';
import { versionCommand } from './helpers/omc-doctor-step1.js';

// The checks of the omc-doctor skill that read the plugin installation are the commands of one script that ships with
// the plugin (scripts/omc-doctor.mjs), and the skill calls them through one locator line that sources locate.sh. This file
// keeps that structure: the skill holds no code of the checks, every call uses the same locator, and the script defines
// each helper once. It also runs the locator through real bash: a missing file, an empty or wrong root, the second of two
// roots, a path with a space or with backslashes.
const posix = process.platform !== 'win32';
// The commands the script dispatches (its COMMANDS keys); guide takes an argument and is checked by its own test.
const scriptCommands = [...scriptSection('dispatch').matchAll(/^\s+'?([a-z0-9-]+)'?(?:,|: )/gm)].map((m) => m[1]).filter((c) => c !== 'guide');

describe('omc-doctor: the skill calls the script through one locator, and holds no code of the checks', () => {
  test('the skill has no node -e command left: its checks are calls of the script', () => {
    expect(skillAndGuide).not.toMatch(/node -e/);
    // No inline code in a shell block either: a block is a comment, the locator line and calls, or plain shell checks.
    for (const block of bashBlocks().filter((b) => b.includes('node "$S"'))) {
      for (const line of block.split('\n')) {
        const ok = line.startsWith('#') || line === locatorLine || /^node "\$S" [a-z0-9-]+$/.test(line) || line === GUIDE_CALL || line === GUIDE_GUARD || line === SECRET_GATE;
        expect({ line: line.slice(0, 60), ok }).toEqual({ line: line.slice(0, 60), ok: true });
      }
    }
  });

  // Copied blocks need the same bounded lookup before they can source either helper.
  test('the only inline program of the skill is the global package lookup of the locator, and it has a time limit', () => {
    const lookup = locateScript.match(/node -p '[^']+'/g) ?? [];
    expect(lookup).toHaveLength(1);
    const program = lookup.join('');
    expect(skillAndGuide.split(program)).toHaveLength(bashBlocks().reduce((sum, block) => sum + block.split(program).length - 1, 0) + 1); // one copy per occurrence in a shell block, none in prose
    for (const text of [skillAndGuide, locateScript]) {
      expect(text.replaceAll(program, '')).not.toMatch(/\bnode -[pe]\b|\$\(npm /);
    }
    expect(locateScript).toContain('spawnSync("npm root -g",');
    expect(locateScript).toContain('timeout:5000');
    expect(locateScript).not.toMatch(/\$\(npm /);
  });

  test('the locator line is one text, in every shell block that runs the script, before the first call', () => {
    expect(locatorLine).not.toBe('');
    const withLocator = bashBlocks().filter((block) => block.split('\n').includes(locatorLine));
    // The CLAUDE.md fix of the guide sources the locator too, and runs the coordinator script it finds.
    const callers = bashBlocks().filter((block) => block.includes('node "$S" ') || block.includes('setup-claude-md.sh'));
    expect(withLocator).toEqual(callers);
    // Every shell block that calls the script is checked here, the Guide block included,
    // and the CLAUDE.md fix runs the coordinator.
    expect(callers.length).toBeGreaterThan(0);
    for (const command of scriptCommands) expect(callers.some((block) => block.split('\n').includes('node "$S" ' + command))).toBe(true);
    for (const block of callers) {
      const lines = block.split('\n');
      expect(lines.filter((line) => line === locatorLine)).toEqual([locatorLine]);
      expect(lines.indexOf(locatorLine)).toBeLessThan(lines.findIndex((line) => line.startsWith('node "$S" ') || line.startsWith('bash "$(dirname') || line.startsWith('CLAUDE_CONFIG_DIR="$C" bash "$(dirname')));
    }
    // The plugin root the host gives is the first argument, then OMC_PLUGIN_ROOT, then the global npm package, which npm
    // is asked for only when neither variable has the file.
    expect(locatorLine).toContain('"${CLAUDE_PLUGIN_ROOT}"');
    const locateCode = locateScript.split('\n').filter((line) => !line.startsWith('#')).join('\n');
    expect(locateCode.indexOf('"$1"')).toBeLessThan(locateCode.indexOf('OMC_PLUGIN_ROOT'));
    expect(locateCode.indexOf('OMC_PLUGIN_ROOT')).toBeLessThan(locateCode.indexOf('npm root -g'));
    expect(locateCode.indexOf('done;')).toBeLessThan(locateCode.indexOf('npm root -g'));
    expect(locateScript).toContain('/oh-my-claude-sisyphus');
    expect(locateScript).toContain('scripts/omc-doctor.mjs');
    expect(locateScript).toContain('omc-doctor: plugin files not found');
    expect(locateScript).toContain('exit 1');
  });

  test('each command is called once, and the script knows every command the skill calls', () => {
    const called = [...skillAndGuide.matchAll(/^node "\$S" ([a-z0-9-]+)$/gm)].map((match) => match[1]);
    expect([...called].sort()).toEqual([...scriptCommands].sort());
    const dispatch = scriptSection('dispatch');
    for (const command of called) expect({ command, known: dispatch.includes(command.includes('-') ? `'${command}'` : command) }).toEqual({ command, known: true });
  });

  test('the shell blocks of the probe and of the version commands are the comment, the locator line and the call, those of the two cache commands add the guide check', () => {
    for (const command of ['claude-md-optout', 'claude-md-version', 'cache-versions']) {
      const lines = blockOf(command).split('\n');
      expect(lines).toHaveLength(3);
      expect(lines[0].startsWith('# ')).toBe(true);
      expect(lines[1]).toBe(locatorLine);
      expect(lines[2]).toBe(`node "$S" ${command}`);
    }
    for (const command of commands) {
      const lines = blockOf(command).split('\n');
      expect(lines).toHaveLength(4);
      expect(lines[0].startsWith('# ')).toBe(true);
      expect(lines[1]).toBe(locatorLine);
      expect(lines[2]).toBe(GUIDE_GUARD);
      expect(lines[3]).toBe(`node "$S" ${command}`);
    }
  });
});

describe('omc-doctor: the script defines each helper once', () => {
  test('every section heading of the script is unique', () => {
    const headings = scriptText.split('\n').filter((line) => /^\/\/ == .+ ==$/.test(line));
    expect(headings.length).toBeGreaterThan(15);
    expect(new Set(headings).size).toBe(headings.length);
  });

  test('the helpers the commands share exist once at the top level, and no command redefines one', () => {
    const helpers = ['configDir', 'OMC_IDS', 'marketplaceOf', 'cacheDirOf', 'dropV', 'semver', 'isVersionDir', 'compareVersions', 'readFile', 'entryShapeBad', 'resolveFrom', 'linkChain', 'registryMarketplaces', 'newestChange', 'protectionOf', 'ownerGone', 'refuse', 'cacheRepair'];
    // A definition is `const name = ` at the start of a line, or after `; ` on a line with no indent (the script puts configDir on the configured line).
    const definitionLine = (name: string, line: string) => line.startsWith(`const ${name} = `) || (!/^\s/.test(line) && line.includes(`; const ${name} = `));
    for (const name of helpers) expect({ name, definitions: scriptText.split('\n').filter((line) => definitionLine(name, line)).length }).toEqual({ name, definitions: 1 });
    // A helper nested in a command would be a second copy: indented definitions of these names do not exist.
    for (const name of helpers) expect({ name, nested: new RegExp(`^\\s+(const|let|function) ${name}\\b`, 'm').test(scriptText) }).toEqual({ name, nested: false });
  });

  test('the two cache commands are one function and differ only in their messages', () => {
    const messages = scriptSection('repair run');
    const entries = [...messages.matchAll(/^ {2}(outdated|stale): \{$/gm)].map((match) => match[1]);
    expect(entries).toEqual(['outdated', 'stale']);
    const keysOf = (name: string) => [...messages.slice(messages.indexOf(`  ${name}: {`)).split('\n  },')[0].matchAll(/^ {4}(\w+): /gm)].map((match) => match[1]);
    expect(keysOf('outdated')).toEqual(['movedEnd', 'allProtected', 'noPin', 'noCache', 'footer']);
    expect(keysOf('stale')).toEqual(keysOf('outdated'));
    expect(scriptText.split('const cacheRepair = ')).toHaveLength(2);
    expect(scriptSection('dispatch')).toContain("'cache-outdated': () => cacheRepair('outdated')");
    expect(scriptSection('dispatch')).toContain("'cache-stale': () => cacheRepair('stale')");
  });

  test('the script is plain Node: only built-in modules, no shell but the fixed-program helper on Windows, no require', () => {
    const imports = [...scriptText.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(3);
    for (const source of imports) expect(source.startsWith('node:')).toBe(true);
    expect(codeOf()).not.toMatch(/\brequire\(/);
    expect(codeOf().match(/shell: true/g)).toHaveLength(1);
    // The one shell is the helper that runs a fixed program: only on Windows, and every call passes a constant program name.
    expect(scriptText).toMatch(/^const spawnFixed = \(file, args, options\) => process\.platform == 'win32'$/m);
    expect([...codeOf().matchAll(/spawnFixed\((\S+?),/g)].map((match) => match[1]).sort()).toEqual(["'claude'", "'npm'"]);
    expect(scriptSection('Step 1: npm latest')).toContain("spawnFixed('npm', view, options)");
    expect(scriptSection('Step 1: npm latest')).not.toContain('shell: true');
  });

  // A command is pasted into the Bash tool as plain text: nothing in the skill may be the history expansion of a shell.
  test('the skill text never spells !==', () => {
    expect(skillAndGuide).not.toContain('!==');
  });
});

// The locator runs through real bash. A stub script in each root says which root it was found in and which command it
// was called with, so the cases below are about the lookup and not about the checks (the real script runs in the cases
// that follow).
describe.skipIf(!posix)('omc-doctor: the locator line finds the script, or says the plugin files are missing', { timeout: 120_000 }, () => {
  const stub = (parent: string, name: string, marker: string) => {
    const root = path.join(parent, name);
    mkdirSync(path.join(root, 'scripts'), { recursive: true });
    writeFileSync(path.join(root, 'scripts', 'omc-doctor.mjs'), `console.log(${JSON.stringify(marker)} + ':' + process.argv.slice(2).join(' '));\n`);
    return root;
  };
  const world = () => {
    const base = mkdtempSync(path.join(tmpdir(), 'omc-doctor-locator-'));
    const config = path.join(base, 'config');
    mkdirSync(path.join(config, 'plugins'), { recursive: true });
    return { base, config };
  };
  const MISSING = 'omc-doctor: plugin files not found';
  // `npm root -g` answers from npm_config_prefix, so each case gives npm a prefix of its own: the global package of the
  // machine the tests run on never decides a case. The prefix holds the package under lib/node_modules when a case asks.
  // The registry is a closed local port, so the npm latest line of Step 1 is (unavailable) at once and no case needs a network.
  const locate = (command: string, config: string, env: Record<string, string>, base: string) =>
    runBlock(command, config, { env: { npm_config_prefix: path.join(base, 'npm-prefix'), npm_config_registry: 'http://127.0.0.1:9/', npm_config_fetch_retries: '0', ...env }, cwd: base, timeout: 40_000 });

  test('no file under either root, an unset or empty root, or two roots without the file: the message and exit code 1, for every block', () => {
    const { base, config } = world();
    try {
      const bare = path.join(base, 'no-scripts');
      mkdirSync(bare);
      // A stub npm that prints nothing keeps the 45 runs of this case fast: only the global-package case below asks the real one.
      const stubBin = path.join(base, 'stub-bin');
      mkdirSync(stubBin);
      writeFileSync(path.join(stubBin, 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const stubbed = { PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ''}` };
      mkdirSync(path.join(base, 'other'));
      const settings: Array<[string, Record<string, string>]> = [
        ['both unset', { CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: '' }],
        ['blank values', { CLAUDE_PLUGIN_ROOT: '   ', OMC_PLUGIN_ROOT: '\t' }],
        ['two directories without the file', { CLAUDE_PLUGIN_ROOT: bare, OMC_PLUGIN_ROOT: path.join(base, 'other') }],
        ['roots that do not exist', { CLAUDE_PLUGIN_ROOT: path.join(base, 'gone'), OMC_PLUGIN_ROOT: path.join(base, 'gone-too') }],
        ['a root that is a file', { CLAUDE_PLUGIN_ROOT: path.join(base, 'config', 'plugins', '..', '..', 'config'), OMC_PLUGIN_ROOT: '' }],
      ];
      for (const [label, env] of settings) {
        for (const command of allCommands) {
          // The hint block ends before its locator unless OMC_SECRET_HINT is 1, so the switch is on for every block here.
          const result = locate(command, config, { ...stubbed, OMC_SECRET_HINT: '1', ...env }, base);
          expect({ label, command, status: result.status, first: result.stdout.split('\n')[0].slice(0, MISSING.length) }).toEqual({ label, command, status: 1, first: MISSING });
          // The message names the way out, and nothing else is printed (the checks and the cache commands never started).
          expect(result.stdout).toContain('Reinstall or update the plugin (omc update, or claude plugin update oh-my-claudecode)');
          expect(result.stdout).toContain('in the global npm package');
          expect(result.stdout.trim().split('\n')).toHaveLength(1);
          expect(result.stderr).toBe('');
        }
      }
      expect(readdirSync(config)).toEqual(['plugins']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // npm is asked only when neither variable has the file, and then with a limit of 5 seconds: a npm that hangs does not
  // hold the block (before, the block waited as long as npm did), and the answer is the message of a missing file.
  test('a global npm that hangs ends the block within the limit with the message, and is not asked when a variable has the file', () => {
    const { base, config } = world();
    try {
      const stubBin = path.join(base, 'hang-bin');
      mkdirSync(stubBin);
      writeFileSync(path.join(stubBin, 'npm'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
      const hanging = { PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ''}` };
      const started = Date.now();
      const result = locate('claude-md-optout', config, { ...hanging, CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: '' }, base);
      expect({ status: result.status, first: result.stdout.split('\n')[0].slice(0, MISSING.length), lines: result.stdout.trim().split('\n').length, stderr: result.stderr }).toEqual({ status: 1, first: MISSING, lines: 1, stderr: '' });
      expect(Date.now() - started).toBeLessThan(20_000);
      const first = stub(base, 'first', 'first');
      const quick = Date.now();
      const found = locate('claude-md-optout', config, { ...hanging, CLAUDE_PLUGIN_ROOT: first, OMC_PLUGIN_ROOT: '' }, base);
      expect({ status: found.status, out: found.stdout.trim() }).toEqual({ status: 0, out: 'first:claude-md-optout' });
      expect(Date.now() - quick).toBeLessThan(4_000);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('the first root that holds the file is used: CLAUDE_PLUGIN_ROOT, then OMC_PLUGIN_ROOT, whichever of them is wrong', () => {
    const { base, config } = world();
    try {
      const first = stub(base, 'first', 'first');
      const second = stub(base, 'second', 'second');
      const spaced = stub(base, 'checkout ', 'spaced');
      const bare = path.join(base, 'bare');
      mkdirSync(bare);
      const gone = path.join(base, 'gone');
      const cases: Array<[string, Record<string, string>, string]> = [
        ['both hold the file: CLAUDE_PLUGIN_ROOT wins', { CLAUDE_PLUGIN_ROOT: first, OMC_PLUGIN_ROOT: second }, 'first'],
        ['only OMC_PLUGIN_ROOT holds it', { CLAUDE_PLUGIN_ROOT: bare, OMC_PLUGIN_ROOT: second }, 'second'],
        ['CLAUDE_PLUGIN_ROOT is empty', { CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: second }, 'second'],
        ['CLAUDE_PLUGIN_ROOT does not exist', { CLAUDE_PLUGIN_ROOT: gone, OMC_PLUGIN_ROOT: second }, 'second'],
        ['OMC_PLUGIN_ROOT does not exist beside a live CLAUDE_PLUGIN_ROOT', { CLAUDE_PLUGIN_ROOT: first, OMC_PLUGIN_ROOT: gone }, 'first'],
        ['only CLAUDE_PLUGIN_ROOT is set', { CLAUDE_PLUGIN_ROOT: first, OMC_PLUGIN_ROOT: '' }, 'first'],
        // The path is used as written: a directory name may end in a space (omc --plugin-dir './checkout '), and a padded path names no directory.
        ['a directory whose name ends in a space is found as written', { CLAUDE_PLUGIN_ROOT: spaced, OMC_PLUGIN_ROOT: second }, 'spaced'],
        ['a path padded with spaces names no directory', { CLAUDE_PLUGIN_ROOT: `  ${first}  `, OMC_PLUGIN_ROOT: second }, 'second'],
        ['a value of nothing but white space names no root', { CLAUDE_PLUGIN_ROOT: ' \t ', OMC_PLUGIN_ROOT: second }, 'second'],
      ];
      for (const [label, env, marker] of cases) {
        for (const command of ['claude-md-optout', 'cache-outdated']) {
          const result = locate(command, config, env, base);
          expect({ label, command, status: result.status, out: result.stdout.split('\n').filter((line) => line.includes(':')).pop() }).toEqual({ label, command, status: 0, out: `${marker}:${command}` });
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // An install without a plugin root (the npm channel) keeps the script in the global npm package: the block reaches it
  // there, and the real script answers Step 1 and the npm latest line from it.
  test('with neither variable set the script of the global npm package is used, and Step 1 prints the npm channel', () => {
    const { base, config } = world();
    try {
      const prefix = path.join(base, 'npm-prefix');
      const pkg = path.join(prefix, 'lib', 'node_modules', 'oh-my-claude-sisyphus');
      mkdirSync(path.join(pkg, 'scripts'), { recursive: true });
      copyFileSync(SCRIPT, path.join(pkg, 'scripts', 'omc-doctor.mjs'));
      mkdirSync(path.join(config, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.9.2'), { recursive: true });
      for (const env of [{ CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: '' }, { CLAUDE_PLUGIN_ROOT: path.join(base, 'gone'), OMC_PLUGIN_ROOT: path.join(base, 'gone-too') }]) {
        const out = locate('step1', config, env, base);
        expect({ status: out.status, head: out.stdout.split('\n').slice(0, 3) }).toEqual({ status: 0, head: ['Channel: npm', 'Installed: 5.9.2', 'Updater: omc update'] });
        expect(out.stdout).toContain('npm latest: (unavailable)');
      }
      // A variable that holds the file wins: npm is not asked, so a package without the file changes nothing.
      const first = stub(base, 'first', 'first');
      expect(locate('cache-versions', config, { CLAUDE_PLUGIN_ROOT: first, OMC_PLUGIN_ROOT: '' }, base).stdout.trim()).toBe('first:cache-versions');
      // A global package without the script (an install too old to ship it) is the missing-files message again.
      rmSync(path.join(pkg, 'scripts', 'omc-doctor.mjs'));
      const missing = locate('step1', config, { CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: '' }, base);
      expect({ status: missing.status, first: missing.stdout.split('\n')[0].slice(0, MISSING.length) }).toEqual({ status: 1, first: MISSING });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('a root whose path has spaces, parentheses, a quote, a dollar sign or a drive letter is found and its script runs', () => {
    const { base, config } = world();
    try {
      for (const name of ['with space', 'two  spaces and (parens)', 'C: Program Files (x86)', "it's quoted", 'dollar $HOME and `tick`']) {
        const root = stub(base, name, 'found');
        const result = locate('claude-md-version', config, { CLAUDE_PLUGIN_ROOT: root, OMC_PLUGIN_ROOT: '' }, base);
        expect({ name, status: result.status, out: result.stdout.trim() }).toEqual({ name, status: 0, out: 'found:claude-md-version' });
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // The roots decide the channel, and the script decides it from the variables, whichever copy of the file runs it.
  test('the real script from the located root: two different roots are unknown, a checkout is plugin-dir, a stale OMC root beside a live one is no conflict', () => {
    const { base, config } = world();
    try {
      const real = (name: string, version: string) => {
        const root = path.join(base, name);
        mkdirSync(path.join(root, 'scripts'), { recursive: true });
        copyFileSync(SCRIPT, path.join(root, 'scripts', 'omc-doctor.mjs'));
        writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
        return root;
      };
      const [one, two] = [real('one', '9.9.1'), real('two', '9.9.2')];
      const run = (env: Record<string, string>) => locate('step1', config, env, base).stdout.split('\n');
      expect(run({ CLAUDE_PLUGIN_ROOT: one, OMC_PLUGIN_ROOT: two })[0]).toBe('Channel: unknown (OMC_PLUGIN_ROOT and CLAUDE_PLUGIN_ROOT name different directories; do not guess an updater)');
      expect(run({ CLAUDE_PLUGIN_ROOT: one, OMC_PLUGIN_ROOT: path.join(base, 'gone') }).slice(0, 3)).toEqual([`Plugin root: ${one}`, 'Channel: plugin-dir', 'Installed: 9.9.1']);
      expect(run({ CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: two }).slice(0, 3)).toEqual([`Plugin root: ${two}`, 'Channel: plugin-dir', 'Installed: 9.9.2']);
      // The same directory under both names is one root.
      expect(run({ CLAUDE_PLUGIN_ROOT: one, OMC_PLUGIN_ROOT: one })[1]).toBe('Channel: plugin-dir');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// The skill cannot do without the script, so the script has to reach every install: it is tracked by git (the marketplace
// and --plugin-dir installs read the checkout), it is covered by the `files` of package.json (the npm package, which the
// locator reaches through the global package), and the plugin sync of the installer copies it into the plugin cache.
// The guide file beside it (the details the skill leaves out, printed by `guide`) travels the same way: a cache repair
// stops where it is missing, so a payload without it would make the repair unusable.
// `npm run plugin:shipping:verify` does not prove any of this: its closure holds only the generated files and a few named
// scripts, so it passes with or without the file.
describe.each(['scripts/omc-doctor.mjs', 'scripts/omc-doctor-guide.md'])('omc-doctor: %s reaches every install', { timeout: 120_000 }, (script) => {
  const insideGit = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim() === 'true';

  test.skipIf(!insideGit)('the file is tracked by git', () => {
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', script], { cwd: ROOT, encoding: 'utf8' });
    expect({ status: tracked.status, out: tracked.stdout.trim() }).toEqual({ status: 0, out: script });
  });

  test('the files of package.json cover the file and no pattern leaves it out', () => {
    const { files } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { files: string[] };
    const covers = (pattern: string) => pattern === script || script.startsWith(`${pattern.replace(/\/$/, '')}/`);
    expect(files.filter((pattern) => !pattern.startsWith('!') && covers(pattern))).toContain('scripts');
    expect(files.filter((pattern) => pattern.startsWith('!') && covers(pattern.slice(1)))).toEqual([]);
  });

  test('the plugin sync copies the file into the plugin cache, byte for byte, beside the skills it compacts to shims', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'omc-doctor-sync-'));
    try {
      // The smallest source root the installer accepts as a plugin payload, plus the real script.
      const source = path.join(base, 'source');
      const target = path.join(base, 'cache', 'omc', 'oh-my-claudecode', '9.9.9');
      for (const dir of ['.claude-plugin', 'commands', 'dist/hooks', 'bridge', 'hooks', 'skills/plan', 'scripts']) mkdirSync(path.join(source, dir), { recursive: true });
      writeFileSync(path.join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] }));
      writeFileSync(path.join(source, 'commands', 'omc-setup.md'), 'Read skills/omc-setup/SKILL.md and pass $ARGUMENTS.\n');
      writeFileSync(path.join(source, 'dist', 'hooks', 'skill-bridge.cjs'), 'console.log("skill bridge");\n');
      writeFileSync(path.join(source, 'bridge', 'cli.cjs'), 'console.log("bridge");\n');
      writeFileSync(path.join(source, 'bridge', 'claude-md-coordinator.cjs'), 'console.log("coordinator");\n');
      writeFileSync(path.join(source, 'hooks', 'hooks.json'), '{}\n');
      writeFileSync(path.join(source, 'skills', 'plan', 'SKILL.md'), 'name: plan\n');
      writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'oh-my-claude-sisyphus', version: '9.9.9' }));
      copyFileSync(path.join(ROOT, script), path.join(source, script));
      const result = copyPluginSyncPayload(source, [target]);
      expect(result).toEqual({ synced: true, errors: [] });
      expect(readFileSync(path.join(target, script))).toEqual(readFileSync(path.join(ROOT, script)));
      // The sync compacts the skills of the payload to shims (their bodies move to skill-bodies/); the scripts are not touched.
      expect(readFileSync(path.join(target, 'skills', 'plan', 'SKILL.md'), 'utf8')).toContain('Read and follow the full skill body');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// The script itself runs from any directory: nothing in it depends on the place it lies in or on the working directory.
describe('omc-doctor: the script runs from a directory whose path has spaces', { timeout: 120_000 }, () => {
  test('a copy in "a dir/scripts" answers Step 1 with a config directory that has a space as well, and an unknown command ends with 2', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'omc-doctor script '));
    try {
      const copy = path.join(base, 'a dir', 'scripts', 'omc-doctor.mjs');
      mkdirSync(path.dirname(copy), { recursive: true });
      copyFileSync(SCRIPT, copy);
      const config = path.join(base, 'config dir');
      mkdirSync(path.join(config, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.9.0'), { recursive: true });
      const env = { ...process.env, CLAUDE_CONFIG_DIR: config, HOME: config, USERPROFILE: config, OMC_PLUGIN_ROOT: '', CLAUDE_PLUGIN_ROOT: '' };
      const run = (...args: string[]) => spawnSync(process.execPath, [copy, ...args], { encoding: 'utf8', cwd: path.join(base, 'a dir'), env, timeout: 20_000 });
      expect(run('step1')).toMatchObject({ status: 0, stdout: 'Channel: npm\nInstalled: 5.9.0\nUpdater: omc update\n' });
      expect(runCommand(versionCommand, config).stdout).toBe('Channel: npm\nInstalled: 5.9.0\nUpdater: omc update\n');
      for (const unknown of ['nope', 'constructor', '__proto__', '']) {
        const result = run(unknown);
        expect({ unknown, status: result.status, stdout: result.stdout }).toEqual({ unknown, status: 2, stdout: '' });
        expect(result.stderr).toContain('omc-doctor.mjs: unknown command');
      }
      expect(run().status).toBe(2);
      // The process reports win32 and the configured directory is a Windows home path with a space: the copy in the
      // directory with a space still answers, from the directory that path names.
      const windowsConfig = path.join(base, 'win config');
      mkdirSync(path.join(windowsConfig, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.9.1'), { recursive: true });
      const preload = path.join(base, 'platform.cjs');
      writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32' });\n");
      const windows = spawnSync(process.execPath, ['--require', preload, copy, 'step1'], { encoding: 'utf8', cwd: path.join(base, 'a dir'), timeout: 20_000, env: { ...env, CLAUDE_CONFIG_DIR: '~\\win config', HOME: base, USERPROFILE: base } });
      expect(windows).toMatchObject({ status: 0, stdout: 'Channel: npm\nInstalled: 5.9.1\nUpdater: omc update\n' });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// Every omc-doctor test file that runs a command of the script handles paths and file systems, so it belongs in the step
// of ci.yml that runs the path-handling tests on Windows. The same remark came back for every new file of this skill.
const ciFile = fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url));
describe.skipIf(!existsSync(ciFile))('omc-doctor: the test files run in the Windows path-handling step of ci.yml', () => {
  test('the step selects the omc-doctor test files of src/__tests__ by the omc-doctor- prefix', () => {
    const step = readFileSync(ciFile, 'utf8').split(/\n\s*- name: /).find((block) => block.startsWith('Run Windows path-handling tests')) ?? '';
    expect(step).not.toBe('');
    const files = readdirSync(fileURLToPath(new URL('.', import.meta.url))).filter((name) => /^omc-doctor-.*\.test\.ts$/.test(name));
    expect(files.length).toBeGreaterThan(20);
    // Vitest matches a path argument as a substring, so the step's omc-doctor- argument must select every file.
    const filter = step.split(/\s+/).find((word) => word.startsWith('src/__tests__/omc-doctor-')) ?? '';
    expect(filter).not.toBe('');
    expect(files.filter((name) => !`src/__tests__/${name}`.includes(filter))).toEqual([]);
  });
});

// A cleanup that the skill calls reversible must never erase an earlier recovery copy: every backup goes to a
// destination that does not exist yet, and an existing one stops the move. A fixed `<name>.bak` is not exclusive: a
// per-file `mv` into it replaces a same-name copy, and `mv` of a whole root into an existing `<name>.bak` directory
// nests the root in it instead of making the sibling copy.
describe('omc-doctor: a backup never replaces or nests into an earlier one', { timeout: 120_000 }, () => {
  // The legacy-content block: its definitions (what the model runs) and its template calls (the commented lines the
  // model uncomments after the guards and the user's consent).
  const legacy = bashBlocks().filter((block) => block.includes('# Never rm -rf here'));
  const lines = runnable(legacy[0] ?? '').split('\n');
  const defs = lines.filter((line) => line && !line.startsWith('#')).join('\n');
  const templates = lines.filter((line) => /^# (K|mv) /.test(line)).map((line) => line.slice(2));
  const wholeRoots = templates.filter((line) => !/[.]md\b/.test(line)).join('\n');
  const perFile = templates.filter((line) => /deepsearch[.]md/.test(line));

  const fixture = () => ({ dir: mkdtempSync(path.join(tmpdir(), 'omc-doctor-backup-')) });
  const bash = (dir: string, script: string, env: Record<string, string> = {}) =>
    spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, CLAUDE_CONFIG_DIR: dir, HOME: dir, ...env } });
  const put = (file: string, text: string) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const backupsOf = (dir: string, root: string) => readdirSync(dir).filter((name) => name.startsWith(root + '.bak')).sort();
  // A date that does not change, so that two calls in one shell ask for the same destination.
  const frozenDate = () => {
    const bin = mkdtempSync(path.join(tmpdir(), 'omc-doctor-backup-bin-'));
    writeFileSync(path.join(bin, 'date'), '#!/bin/sh\necho 20260101000000\n');
    chmodSync(path.join(bin, 'date'), 0o755);
    return { bin, PATH: bin + path.delimiter + (process.env.PATH ?? '') };
  };

  test('the block documents one move for whole roots and one for single files, both through the same definition', () => {
    expect(legacy).toHaveLength(1);
    expect(defs).toContain('K() {');
    expect(templates.filter((line) => /^K (agents|commands|skills)$/.test(line))).toHaveLength(3);
    expect(perFile).toEqual(['K commands deepsearch.md']);
  });

  describe.skipIf(process.platform === 'win32')('run twice in a configuration directory', () => {
    test('whole roots: the second run makes another sibling and leaves the first copy as it was, nothing is nested', () => {
      const { dir } = fixture();
      try {
        const roots = ['agents', 'commands', 'skills'];
        for (const text of ['first', 'second']) {
          for (const root of roots) put(path.join(dir, root, 'OMC.md'), text);
          const run = bash(dir, defs + '\n' + wholeRoots);
          expect({ text, status: run.status, stderr: run.stderr }).toEqual({ text, status: 0, stderr: '' });
          for (const root of roots) expect(existsSync(path.join(dir, root))).toBe(false);
        }
        for (const root of roots) {
          const copies = backupsOf(dir, root);
          expect({ root, copies: copies.length }).toEqual({ root, copies: 2 });
          // Each copy is the root as it was: its file and nothing else (no root nested in the other copy).
          const held = copies.map((name) => ({ listing: readdirSync(path.join(dir, name)), text: readFileSync(path.join(dir, name, 'OMC.md'), 'utf8') }));
          expect({ root, held: held.map((copy) => copy.text).sort() }).toEqual({ root, held: ['first', 'second'] });
          for (const copy of held) expect(copy.listing).toEqual(['OMC.md']);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('single files: a same-name file of an earlier run stays in the earlier copy, the custom file stays in place', () => {
      const { dir } = fixture();
      try {
        for (const text of ['first', 'second']) {
          put(path.join(dir, 'commands', 'deepsearch.md'), text);
          put(path.join(dir, 'commands', 'custom.md'), 'mine');
          const run = bash(dir, defs + '\n' + perFile.join('\n'));
          expect({ text, status: run.status, stderr: run.stderr }).toEqual({ text, status: 0, stderr: '' });
          expect(readdirSync(path.join(dir, 'commands')).sort()).toEqual(['custom.md']);
        }
        const copies = backupsOf(dir, 'commands');
        expect(copies).toHaveLength(2);
        const held = copies.map((name) => ({ listing: readdirSync(path.join(dir, name)), text: readFileSync(path.join(dir, name, 'deepsearch.md'), 'utf8') }));
        expect(held.map((copy) => copy.text).sort()).toEqual(['first', 'second']);
        for (const copy of held) expect(copy.listing).toEqual(['deepsearch.md']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe.skipIf(process.platform === 'win32')('a destination that exists stops the move', () => {
    // The same instant and the same shell ask for the same name twice: the second call must refuse.
    test('two moves in one shell at one instant: the second refuses and moves nothing', () => {
      const { dir } = fixture();
      const { bin, PATH } = frozenDate();
      try {
        put(path.join(dir, 'agents', 'OMC.md'), 'first');
        put(path.join(dir, 'commands', 'deepsearch.md'), 'first');
        const run = bash(
          dir,
          [
            defs,
            'K agents; echo "first-agents=$?"',
            'mkdir -p "$C/agents" && echo second > "$C/agents/OMC.md"',
            'K agents; echo "second-agents=$?"',
            'K commands deepsearch.md; echo "first-file=$?"',
            'echo second > "$C/commands/deepsearch.md"',
            'K commands deepsearch.md; echo "second-file=$?"',
          ].join('\n'),
          { PATH },
        );
        expect(run.stdout.trim().split('\n')).toEqual(['first-agents=0', 'second-agents=1', 'first-file=0', 'second-file=1']);
        expect(run.stderr.match(/Nothing moved: .* exists/g)).toHaveLength(2);
        // The second root and file are where they were, the first copies are untouched.
        expect(readFileSync(path.join(dir, 'agents', 'OMC.md'), 'utf8')).toBe('second\n');
        expect(readFileSync(path.join(dir, 'commands', 'deepsearch.md'), 'utf8')).toBe('second\n');
        for (const [root, file] of [['agents', 'OMC.md'], ['commands', 'deepsearch.md']]) {
          const copies = backupsOf(dir, root);
          expect(copies).toHaveLength(1);
          expect(readdirSync(path.join(dir, copies[0]))).toEqual([file]);
          expect(readFileSync(path.join(dir, copies[0], file), 'utf8')).toBe('first');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(bin, { recursive: true, force: true });
      }
    });

    test.each([
      ['a directory with a copy of an earlier cleanup', 'dir'],
      ['a link to nothing', 'dangling link'],
      ['a file', 'file'],
    ])('%s at the destination: nothing is moved into it and it is not touched', (_name, kind) => {
      const { dir } = fixture();
      const { bin, PATH } = frozenDate();
      try {
        put(path.join(dir, 'agents', 'OMC.md'), 'live');
        put(path.join(dir, 'commands', 'deepsearch.md'), 'live');
        // The destination K asks for: the frozen date and the pid of the shell that runs it.
        const occupy = (root: string) => {
          const target = `"$C/${root}.bak-20260101000000-$$"`;
          return kind === 'dir' ? `mkdir ${target} && echo earlier > ${target}/OMC.md` : kind === 'file' ? `echo earlier > ${target}` : `ln -s /nonexistent/earlier ${target}`;
        };
        const run = bash(dir, [defs, occupy('agents'), 'K agents; echo "agents=$?"', occupy('commands'), 'K commands deepsearch.md; echo "file=$?"'].join('\n'), { PATH });
        expect(run.stdout.trim().split('\n')).toEqual(['agents=1', 'file=1']);
        // K says so itself (a link to nothing would make mv fail anyway, but with a message about mv).
        expect(run.stderr.match(/Nothing moved: .* exists/g)).toHaveLength(2);
        expect(readFileSync(path.join(dir, 'agents', 'OMC.md'), 'utf8')).toBe('live');
        expect(readFileSync(path.join(dir, 'commands', 'deepsearch.md'), 'utf8')).toBe('live');
        for (const root of ['agents', 'commands']) {
          const copies = backupsOf(dir, root);
          expect(copies).toHaveLength(1);
          if (kind === 'dir') expect(readdirSync(path.join(dir, copies[0]))).toEqual(['OMC.md']);
          if (kind === 'dir') expect(readFileSync(path.join(dir, copies[0], 'OMC.md'), 'utf8')).toBe('earlier\n');
          if (kind === 'file') expect(readFileSync(path.join(dir, copies[0]), 'utf8')).toBe('earlier\n');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(bin, { recursive: true, force: true });
      }
    });
  });

  describe('the CLAUDE.md fix and the stated rule', () => {
    const section = (name: string) => guideSection(name);

    test('the CLAUDE.md fix writes through the coordinator script, never from a download', () => {
      const fix = section('fix-missing-claude-md');
      expect(fix).not.toContain('WebFetch');
      expect(fix).not.toContain('raw.githubusercontent.com');
      expect(fix).toContain('CLAUDE_CONFIG_DIR="$C" bash "$(dirname "$(dirname "$S")")/scripts/setup-claude-md.sh" global "$STYLE"\n```');
      // The backup is the script's own: no fixed .bak name, and the path comes from its Coordinator backup: lines.
      expect(fix).toContain('backs up an existing file before it changes it');
      expect(fix).toContain('`Coordinator backup:`');
      expect(fix).not.toContain('.bak-<UTC time>');
      // A split layout keeps its companion and launch semantics instead of being overwritten inline.
      const block = bashBlocks(fix).find((candidate) => candidate.includes('setup-claude-md.sh')) ?? '';
      expect(block).not.toBe('');
      expect(block).toContain('export OMC_SETUP_DOCTOR_REPAIR=1');
      expect(block).toContain('export OMC_SETUP_DOCTOR_ROOT="$CLAUDE_ROOT_SELECTED"');
      expect(block).toContain('unset OMC_SETUP_DOCTOR_ROOT');
      const dir = mkdtempSync(path.join(tmpdir(), 'omc-doctor-claude-md-'));
      const configDir = path.join(dir, 'profile');
      mkdirSync(configDir, { recursive: true });
      // The block runs from a file, not as one argv string: on Windows a long argv was cut at about 8 KB, so the heredoc never closed.
      const styleOf = (configured: string = configDir) => {
        const file = path.join(dir, 'style-of.sh');
        writeFileSync(file, `bash() { echo "\${CLAUDE_CONFIG_DIR}|\${@:2}"; }\n${runnable(block)}`);
        const run = spawnSync('bash', [file], {
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, CLAUDE_CONFIG_DIR: configured, HOME: dir, USERPROFILE: dir, OMC_PLUGIN_ROOT: '', CLAUDE_PLUGIN_ROOT: ROOT },
        });
        return { status: run.status, out: run.stdout.trim(), err: run.stderr };
      };
      const doctorRootOf = (overrides: Record<string, string>) => {
        const file = path.join(dir, 'doctor-root.sh');
        writeFileSync(file, `bash() { echo "\${OMC_SETUP_DOCTOR_ROOT:-unset}"; }\n${runnable(block)}`);
        const run = spawnSync('bash', [file], {
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, HOME: dir, USERPROFILE: dir, OMC_PLUGIN_ROOT: ROOT, CLAUDE_PLUGIN_ROOT: ROOT, ...overrides },
        });
        return { status: run.status, out: run.stdout.trim(), err: run.stderr };
      };
      try {
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        writeFileSync(path.join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global preserve`, err: '' });
        // Preserve style appends the companion import at the end, so a file that ends inside an open fence or comment would
        // hide it: the guard refuses that layout before the coordinator removes the inline block.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\n```\nopen example\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\n<!-- keep\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A block closed at the end hides nothing, so the preserve repair proceeds.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\n```\nexample\n```\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global preserve`, err: '' });
        // A container exit leaves the unprefixed delimiter as a new open fence at the end, so this is refused too.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> ```\ncode\n```\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A stray backtick in an earlier paragraph does not carry past a heading or a thematic break, so the fence that
        // follows is recognized and its open end is refused.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\nparagraph `\n# Heading\n~~~\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\nparagraph `\n***\n~~~\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A fence that interrupts a paragraph needs no heading: the span ends with the paragraph either way.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\nparagraph `\n~~~\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A raw HTML block interrupts a paragraph too, so an unclosed <pre> is still an open block at the end.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\nparagraph `\n<pre>\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // The host's raw-text closer is `</pre>` with no whitespace, so `</pre >` leaves the block open.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\n<pre>\nexample\n</pre >\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\n<pre>\nexample\n</pre>\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global preserve`, err: '' });
        // The host's CDATA opener is case-insensitive, so a lowercase `<![cdata[` block is still open at the end.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\n<![cdata[\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // Removing the managed block can leave the opener of a fence behind, so the projected output is checked.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'text\n~~~\n<!-- OMC:START -->\n~~~\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An existing import block is removed as well, so an old import cannot make the projection look active.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n~~~\n<!-- OMC:START -->\n~~~\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\ntext\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global preserve`, err: '' });
        // A block that ends mid-line leaves its remainder to be read again: a `<pre>` or fence after it still opens.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\ntext\n<?xml?> <pre>\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\ntext\n<?xml?> ~~~\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // The host's raw-text opener accepts a newline after the tag name, so `<pre` continues on the next line.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\ntext\n<pre\n  class="example">\nopen\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A suffix after a block terminator can itself open another block, so it is read again.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n\ntext\n<?xml?> <?unfinished\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'CLAUDE.md'));
        // User content outside the managed block, or a companion with no block, is refused before any mutation.
        writeFileSync(path.join(configDir, 'CLAUDE-omc.md'), '# mine\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE-omc.md') });
        writeFileSync(path.join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n# mine\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE-omc.md') });
        // A CLAUDE.md that names a non-default companion is refused before mutation instead of loading two OMC blocks.
        rmSync(path.join(configDir, 'CLAUDE-omc.md'));
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc-custom.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@split/CLAUDE-omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@claude-omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'See @CLAUDE-custom.md.\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'See @CLAUDE-custom(v1).md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'See @CLAUDE-omc.md.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'See (@CLAUDE-omc.md).\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // Nested imports are followed to any companion loaded through the chain.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@personal.md\n');
        writeFileSync(path.join(configDir, 'personal.md'), '@CLAUDE-custom.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'personal.md'), 'personal notes\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        rmSync(path.join(configDir, 'personal.md'));
        // A longer fence closes a shorter fence, so the import after it is live; an import inside the fence is not.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '```\ncode\n````\n@CLAUDE-custom.md\n```\ncode\n```\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '```\n@CLAUDE-custom.md\n````\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '    ```\n\n@CLAUDE-custom.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An imported document carrying a managed OMC block is refused unless it is the direct companion.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A known unmarked legacy OMC guide reached through an import is refused too.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '# oh-my-claudecode - Intelligent Multi-Agent Orchestration\nlegacy instructions\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A locally edited unmarked legacy guide in the root is not an exact corpus match and must be refused.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '# oh-my-claudecode - Intelligent Multi-Agent Orchestration\nYou really are an assistant.\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A BOM-prefixed legacy guide is refused in the root and through imports: the host strips the BOM and loads it.
        const legacyFixture = JSON.parse(readFileSync(path.join(ROOT, 'src', 'installer', '__tests__', 'fixtures', 'legacy-guides.json'), 'utf-8')) as { variants: Array<{ lineCount: number; dataBase64: string }> };
        const legacyGuide = Buffer.from(legacyFixture.variants.find((variant) => variant.lineCount === 583)!.dataBase64, 'base64').toString('utf-8');
        writeFileSync(path.join(configDir, 'CLAUDE.md'), legacyGuide);
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), `\uFEFF${legacyGuide}`);
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), `\uFEFF${legacyGuide}`);
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // An inline-markup paragraph can hide an import from the host scanner, so the guard refuses it.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n**OMC rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n>@omc.md **instructions**\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A fence delimiter inside an HTML comment does not hide a live import after the comment.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\n<!--\n```\n-->\n**OMC rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An inline-code comment opener is not an HTML comment and cannot hide a later live import.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\nThe comment opener is `<!--`.\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An emphasis-wrapped import is still an import candidate hidden from the host scanner.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\n**@omc.md**\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // Escaped backticks are literal Markdown and do not hide the @token between them.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\nEscaped ticks: \\` @omc.md \\`.\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // Raw HTML blocks are inactive, so their @tokens do not block repair beside an inactive code example.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<pre>\n@notes.md\n</pre>\n\nExample: `cat @file.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // Block-tag HTML stays inactive until its terminating blank line; a live OMC import after it is still refused.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<details>\n@notes.md\n</details>\n\nExample: `cat @file.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<div>\n@notes.md\n</div>\n\n@omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A four-space-indented HTML comment example is code, not a comment opener that hides later content.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\n    <!--\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A self-closing <pre/> is not the host's raw-text opener and cannot hide the following import.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\n<pre/>\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A link reference definition is not prose and its destination is not an import candidate.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '[notes]: @notes.md\n\nExample: `cat @file.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // A definition may put its destination on the next line, and a title on the line after it; neither is prose.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '[notes]:\n  @notes.md\n\nExample: `cat @file.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '[notes]:\n  <@notes.md>\n  "a @notes.md title"\n\nExample: `cat @file.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // A row after the definition that is not a destination is prose again, and a live import there still blocks it.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '[notes]:\n  @notes.md\n\nRules: @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A rejected reference-definition line is prose and its import candidate still blocks repair.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '[notes]: invalid reference text @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An escaped HTML-comment opener is literal prose and cannot hide a later live import.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\nThe comment opener is \\<!--.\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A generic HTML tag cannot interrupt a paragraph and hide the live import in its continuation.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'paragraph\n<span>\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // Inline-code scanning resets at heading boundaries, so unrelated backticks cannot pair across blocks.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'paragraph `\n# Heading\n**Rules** @omc.md\n# Another ` heading\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // Thematic breaks and Setext underlines also split inline-code scanning.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'paragraph `\n***\n**Rules** @omc.md\n***\n` end\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A fence inside a list item is still a fence and its blank line cannot activate a comment opener.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- ```\n  code\n\n  <!--\n  ```\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A fence inside a blockquote closes with its container prefix, so the import after it is live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> ```\n> code\n> ```\n\n@CLAUDE-custom.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> ```\n> @CLAUDE-custom.md\n> ```\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // A top-level fence has no container, so a prefixed delimiter line inside it is code and cannot close it.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '```\n> ```\n@CLAUDE-custom.md\n```\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '```\n> ```\n```\n\n@CLAUDE-custom.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A stray backtick in an earlier paragraph does not carry past a heading: the tilde fence after it is a fence.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'paragraph `\n# Heading\n~~~\n@omc.md\n~~~\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        rmSync(path.join(configDir, 'omc.md'));
        // A fence interrupts a paragraph even while an inline-code span is open, so the import inside it is inactive.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'paragraph `\n~~~\n@omc.md\n~~~\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        rmSync(path.join(configDir, 'omc.md'));
        // Removing the managed block deletes a fence opener inside it, making the retired import after it live again.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n~~~\n<!-- OMC:END -->\n@omc.md\n~~~\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A blank line without the blockquote prefix ends the quote and its fence, so the next quote's import is live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> ```\n> code\n\n> **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A prefixed blank line keeps the quote, so the import inside that fence stays inactive.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> ```\n> code\n>\n> @omc.md\n> ```\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        rmSync(path.join(configDir, 'omc.md'));
        // A closer may be indented to the list content column, so the list item after it is live prose.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- ```\n  code\n    ```\n\n- **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A line with fewer quote markers than the opener leaves the inner quote and ends its fence.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '>> ```\n> code\n> **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A sibling list item starts a new block, so its heading is not inside the previous item's fence.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- ~~~\n  example\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A blockquote line starts its own paragraph, so an earlier stray backtick cannot pair with one inside it.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'paragraph `\n> **Rules** @omc.md `\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // Each sibling list item is its own block, so backticks from two items cannot pair across the middle one.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- # One `\n- # **Rules** @omc.md\n- # Two `\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A short Setext underline is a block boundary too.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'A `\n--\n**Rules** @omc.md `\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A list marker needs whitespace after it, so `-~~~` is prose and not a fence.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '-~~~\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A comment inside a blockquote ends with the quote, so the paragraph after the blank line is live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> <!--\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A comment inside a list item ends with the item, so the sibling item's heading is live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- <!--\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A raw HTML block opened in a list item ends with that item too, even when it opens on a continuation line.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <pre>\n  open\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A raw-text closer on a sibling item does not consume that sibling's heading import.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <pre>\n  open\n- # **Rules** @omc.md </pre>\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A nested list item tracks its own content column, so a heading indented to it stays prose.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- outer\n    - inner\n\n      # **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A block-tag HTML block follows its owning item the same way.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <div>example</div>\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A fence opened on an item's continuation line belongs to that item and ends at a sibling.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  ~~~\n  example\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // The host's closer starts with the opener's marker and may mix the two fence characters.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '```\ncode\n```~~\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // Indented code is measured from the owning item's content column, so this is a heading, not code.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '1. notes\n\n    # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A comment opened on an item's continuation line belongs to that item and ends at a sibling.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <!--\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An unfinished processing instruction and a complete tag block follow their owning item too.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <?unfinished\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <custom>\n  body\n- # **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An outdented heading ends the item and its HTML block too.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <pre>\n  body\n# **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A heading inside a blockquote is a block boundary, so backticks on either side cannot pair across it.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> intro `\n> # **Rules** @omc.md\n> outro `\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A `>`-only line is blank, so it separates the quoted paragraphs and their spans cannot pair.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> one `\n>\n> **Rules** @omc.md\n>\n> two `\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A comment that opens inside a paragraph does not persist past the paragraph.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'An HTML comment starts with <!--\n\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // A comment delimiter inside an inline HTML attribute opens no comment, so the import after it is live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<span title="<!--">Rules</span> @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A backtick in an inline HTML attribute does not pair with a stray backtick and hide the import after the tag.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<span title="`">Rules</span> @omc.md `\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // Removing the generated user-customizations header keeps a heading after the managed block in its list.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n<!-- OMC:START -->\n<!-- OMC:END -->\n\n<!-- User customizations -->\n    # Rules @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A comment opened in a list item ends when an outdented heading ends that item.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  <!--\n# **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // An inline HTML tag carries its attribute state across continuation lines.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<span\n title="<!--">Rules</span> @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A tab after a block-tag name is not the host's block-HTML delimiter.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<div\tclass="x">Rules</div> @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // Only standalone import-block lines are removed by the coordinator cleanup.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '~~~ <!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n~~~\n@omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A managed-contained import block is retained by the coordinator, so the retained output is validated.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n~~~\n<!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n~~~\n<!-- OMC:END -->\n');
        writeFileSync(path.join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'CLAUDE-omc.md'));
        // An unmatched inline comment opener is literal text and does not hide a live import on its line.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'Notes <!-- **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // An unindented quote after a list item's fence ends that list item's fence.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- ~~~\n> # **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A bare blank line ends a quote-owned comment, so the next quote's heading is live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> <!--\n\n> # **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // An indented block-tag line inside a paragraph is not a host paragraph interruption.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'Notes\n  <div>example</div>\n# **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // Preserve mode refuses to retain a stale inline managed block alongside an owned import.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n# old\n<!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n<!-- OMC:END -->\n');
        writeFileSync(path.join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'CLAUDE-omc.md'));
        // A continuation-line fence inherits the list item's full content column.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '- notes\n\n  ~~~\n > # **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // A processing instruction does not interrupt a paragraph, so the following heading is live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'Notes\n<?unfinished\n# **Rules** @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // An import block the coordinator keeps verbatim is judged as written, so one inside a fence stays unloaded.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '```\n<!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n```\n');
        writeFileSync(path.join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'CLAUDE-omc.md'));
        // An extensionless import is still inspected for OMC instructions.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@rules\n');
        writeFileSync(path.join(configDir, 'rules'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'rules'));
        // A line without the container prefix ends the container and its fence; the unprefixed delimiter then opens a new fence.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '> ```\ncode\n```\n\n@omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        rmSync(path.join(configDir, 'omc.md'));
        // Prose after a raw-HTML terminator on the same line remains live.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<?xml\n?> **Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // Abruptly closed HTML comments do not hide later content.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!-->\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '<!--->\n**Rules** @omc.md\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        // An email address is not an import candidate when another paragraph only warns about inline markup.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'me@example.com\n\nExample: `cat @notes.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // Indented code cannot interrupt a paragraph, so this is a live import.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n**instructions**\n    @omc.md\n');
        writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        rmSync(path.join(configDir, 'omc.md'));
        // An inline-code example alone is inactive and does not block the repair without a default companion.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), 'Example: `cat @notes.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // Indented code and HTML comments are not active imports and do not block the repair.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n\n    @CLAUDE-custom.md\n\n<!-- @CLAUDE-custom.md -->\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // Nested imports resolve from the real file's directory, including symlinks.
        if (posix) {
          writeFileSync(path.join(configDir, 'CLAUDE.md'), '@personal.md\n');
          mkdirSync(path.join(dir, 'shared'), { recursive: true });
          writeFileSync(path.join(dir, 'shared', 'personal.md'), '@CLAUDE-omc.md\n');
          symlinkSync(path.join(dir, 'shared', 'personal.md'), path.join(configDir, 'personal.md'));
          expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
          rmSync(path.join(configDir, 'personal.md'));
          writeFileSync(path.join(configDir, 'CLAUDE.md'), '@rules\n');
          writeFileSync(path.join(configDir, 'omc.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
          symlinkSync(path.join(configDir, 'omc.md'), path.join(configDir, 'rules'));
          expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
          rmSync(path.join(configDir, 'rules'));
          rmSync(path.join(configDir, 'omc.md'));
        }
        // An OMC-bearing import at hop four is loaded; hop five is beyond the host depth limit.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@hop1.md\n');
        writeFileSync(path.join(configDir, 'hop1.md'), '@hop2.md\n');
        writeFileSync(path.join(configDir, 'hop2.md'), '@hop3.md\n');
        writeFileSync(path.join(configDir, 'hop3.md'), '@hop4.md\n');
        writeFileSync(path.join(configDir, 'hop4.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'hop4.md'), '@hop5.md\n');
        writeFileSync(path.join(configDir, 'hop5.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.20.0 -->\n# old\n<!-- OMC:END -->\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        for (const hop of ['hop1.md', 'hop2.md', 'hop3.md', 'hop4.md', 'hop5.md']) rmSync(path.join(configDir, hop));
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // Prose that merely mentions a companion file name in a code span or at the end of a sentence is not an import.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\nOMC instructions are in `CLAUDE-omc.md`.\nSee (`CLAUDE-notes.md`).\nSee `@CLAUDE-custom.md`.\n');
        expect(styleOf()).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        // A bare name that ends at white space is still a companion reference, as the doctor reads it.
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\nAlso load CLAUDE-notes.md now\n');
        expect(styleOf()).toEqual({ status: 1, out: '', err: expect.stringContaining('Refusing CLAUDE.md') });
        writeFileSync(path.join(configDir, 'CLAUDE.md'), '@CLAUDE-omc.md\n');
        rmSync(path.join(configDir, 'CLAUDE.md'));
        // The coordinator receives the normalized configuration directory, not the raw CLAUDE_CONFIG_DIR.
        // POSIX only: a drive-letter path of Windows is kept as written by config-dir.sh.
        if (posix) {
          expect(styleOf(`${dir}/link/../profile`)).toEqual({ status: 0, out: `${configDir}|global overwrite`, err: '' });
        }
        // A missing external CLAUDE_PLUGIN_ROOT falls back to OMC_PLUGIN_ROOT, while a missing managed root is retained.
        expect(doctorRootOf({ CLAUDE_PLUGIN_ROOT: path.join(dir, 'deleted-install') }).out).toBe(ROOT);
        expect(doctorRootOf({ CLAUDE_PLUGIN_ROOT: `${path.join(dir, 'deleted-install')}/` }).out).toBe(ROOT);
        const missingManaged = path.join(dir, 'old', '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.20.0');
        expect(doctorRootOf({ CLAUDE_PLUGIN_ROOT: missingManaged }).out).toBe(missingManaged);
        expect(doctorRootOf({ CLAUDE_PLUGIN_ROOT: `${missingManaged}/` }).out).toBe(missingManaged);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('the CLAUDE.md fix pins its source and requires a reviewed diff before overwriting', () => {
      const fix = section('fix-missing-claude-md');
      expect(fix).toContain("The source is pinned to the active plugin's own bundled `docs/CLAUDE.md` from the installed release, never a moving branch or unverified URL");
      expect(fix).toContain('show the user the proposed content from that file and a diff against the existing CLAUDE.md');
      expect(fix).toContain('obtain explicit user confirmation; without that confirmation, write nothing');
    });

    test('the legacy section names the rule once: a destination that does not exist yet, never a fixed .bak name', () => {
      const text = section('fix-legacy-curl-content');
      expect(text).toContain('a reversible move (`mv`) to a sibling backup that does not exist yet, `<name>.bak-<UTC time>-<pid>`, made by `K` below, which stops when that name exists');
      expect(text).toContain('a fixed `.bak` name is replaced or nested into by a second run');
      expect(text).toContain('(`K commands <file>...`)');
      expect(text).not.toMatch(/into `commands[.]bak\/`/);
    });
  });
});

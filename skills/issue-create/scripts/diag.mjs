#!/usr/bin/env node
/* global process */
/**
 * Diagnostics for an issue draft: the version and environment facts, a redacted log excerpt, and a lint of the draft
 * before the user agrees to create the issue. Local only: it never calls GitHub.
 *
 *   node diag.mjs                                 print the environment report as JSON
 *   node diag.mjs --log <file> --around <regex>   print up to 40 log lines around the first match, redacted
 *   node diag.mjs --lint-draft <file>             print each problem of the draft; exit 1 when there is one
 *
 * Redaction is the sanitizer of `omc crash report` (scripts/lib/crash-sanitize.mjs), so both leave the machine with the same rules.
 */
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { sanitizeCrashText } from '../../../scripts/lib/crash-sanitize.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

hardenWindowsExeSearch();

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EXCERPT_LINES = 40;
const REQUIRED_SECTIONS = ['Summary', 'Environment', 'Reproduction', 'Expected', 'Actual'];

function defaultRun(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf-8', timeout: 5000, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`exit ${result.status}`);
  return result.stdout;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The home directory and the path under it become `[path]` before the sanitizer runs: its host rule would otherwise cut a host name out of the home path first.
function homeAsPath(text) {
  const home = homedir().replace(/\/+$/, '');
  if (home.length < 2) return text;
  return text.replace(new RegExp(`${escapeRegExp(home)}(?![A-Za-z0-9_.-])(?:[/\\\\][^\\s"'\`<>|;,()]*)?`, 'g'), '[path]');
}

// The first line of an error, without the paths it may name.
function reasonOf(error) {
  const line = String(error instanceof Error ? error.message : error).split('\n')[0];
  const clean = sanitizeCrashText(line);
  return clean.refused ? clean.reason : clean.text;
}

function readField(read) {
  try {
    const value = read();
    return value ? String(value) : `Unavailable: empty value`;
  } catch (error) {
    return `Unavailable: ${reasonOf(error)}`;
  }
}

function installedPluginNames(text) {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('registry is not an object');
  const plugins = raw.plugins && typeof raw.plugins === 'object' && !Array.isArray(raw.plugins) ? raw.plugins : raw;
  return Object.keys(plugins).sort();
}

/**
 * The environment report. `run` runs a command and returns its stdout; `fs` reads files; `root` is the plugin root.
 * A field that cannot be read is `Unavailable: <reason>`, and the other fields are still filled.
 */
export function collect({ run = defaultRun, env = process.env, fs = { readFileSync }, root = PLUGIN_ROOT } = {}) {
  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return {
    omc: readField(() => JSON.parse(fs.readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf-8')).version),
    claude: readField(() => String(run('claude', ['--version'])).split('\n')[0].trim()),
    system: `${platform()} ${release()} ${arch()}`,
    terminal: env.TERM
      ? `${env.TERM}${env.TERM_PROGRAM ? ` (${env.TERM_PROGRAM})` : ''}`
      : 'Unavailable: TERM is not set',
    shell: env.SHELL || 'Unavailable: SHELL is not set',
    node: process.version,
    plugins: readField(() => {
      const names = installedPluginNames(fs.readFileSync(join(configDir, 'plugins', 'installed_plugins.json'), 'utf-8'));
      return names.length ? names.join(', ') : 'none';
    }),
  };
}

/**
 * Up to EXCERPT_LINES lines of `text` around the first line that matches `around` (a regular expression), after the
 * sanitizer. Throws when no line matches or when the sanitizer refuses the excerpt.
 */
export function excerpt(text, around) {
  const pattern = new RegExp(around);
  const lines = String(text).split('\n');
  const hit = lines.findIndex((line) => pattern.test(line));
  if (hit === -1) throw new Error(`no line matches ${around}`);
  const start = Math.max(0, hit - Math.floor(EXCERPT_LINES / 2));
  const clean = sanitizeCrashText(homeAsPath(lines.slice(start, start + EXCERPT_LINES).join('\n')));
  if (clean.refused) throw new Error(`excerpt withheld: ${clean.reason}`);
  return clean.text;
}

/**
 * Problems of a draft, as short strings; an empty list means the draft may go to the user for agreement.
 * A draft needs the five sections, must come through the sanitizer unchanged, must not hold the home directory or TODO.
 */
export function lintDraft(text) {
  const draft = String(text);
  const problems = [];
  for (const section of REQUIRED_SECTIONS) {
    if (!new RegExp(`^#{1,6}\\s+${section}\\b`, 'mi').test(draft)) problems.push(`missing: ${section}`);
  }
  const clean = sanitizeCrashText(draft);
  if (clean.refused || clean.text !== draft) {
    problems.push('unredacted: a token, an address, a host name or a private path is in the draft');
  }
  const home = homedir();
  if (home.length >= 2 && draft.includes(home)) problems.push('home-directory');
  if (/\bTODO\b/.test(draft)) problems.push('todo');
  return problems;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!['--log', '--around', '--lint-draft'].includes(flag)) throw new Error(`unknown argument: ${flag}`);
    if (argv[i + 1] === undefined) throw new Error(`${flag} needs a value`);
    args[flag.slice(2)] = argv[i + 1];
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args['lint-draft'] !== undefined) {
    const problems = lintDraft(readFileSync(args['lint-draft'], 'utf-8'));
    for (const problem of problems) process.stdout.write(`${problem}\n`);
    return problems.length === 0 ? 0 : 1;
  }
  if (args.log !== undefined) {
    if (args.around === undefined) throw new Error('--log needs --around <regex>');
    process.stdout.write(`${excerpt(readFileSync(args.log, 'utf-8'), args.around)}\n`);
    return 0;
  }
  if (args.around !== undefined) throw new Error('--around needs --log <file>');
  process.stdout.write(`${JSON.stringify(collect(), null, 2)}\n`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${reasonOf(error)}\n`);
    process.exitCode = 1;
  }
}

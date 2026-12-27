#!/usr/bin/env node
/* global process */
/**
 * Diagnostics for an issue draft: the version and environment facts, a redacted log excerpt, and a lint of the draft
 * before the user agrees to create the issue. Local only: it never calls GitHub.
 *
 *   node diag.mjs                                 print the environment report as JSON
 *   node diag.mjs --log <file> --around <regex>   print up to 40 log lines around the first match, redacted
 *   node diag.mjs --lint-draft <file> [--type bug|feature]
 *                                                 print each problem of the draft; exit 1 when there is one (default type: bug)
 *
 * Redaction is the sanitizer of `omc crash report` (scripts/lib/crash-sanitize.mjs), so both leave the machine with the same rules.
 */
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { sanitizeCrashText } from '../../../scripts/lib/crash-sanitize.mjs';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { privatePathMask } from '../../../scripts/lib/jev-private-paths.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

hardenWindowsExeSearch();

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EXCERPT_LINES = 40;
const SECTIONS_BY_TYPE = {
  bug: ['Summary', 'Environment', 'Reproduction', 'Expected', 'Actual'],
  feature: ['Summary', 'Environment'],
};
// Fragments a draft may hold, each replaced by a plain word before the sanitizer runs, so only the rest of the text is checked:
// a GitHub link to an issue, pull request (with its files), release or file (blob), an OMC slash command, a built-in command of
// Claude Code (written without a colon), the closing tags of a <details> block, a settings or memory file of Claude Code
// (*.local.json, *.local.md), the standard Claude Code and OMC directories and the Claude Code settings file in the home directory
// (~/.claude, ~/.claude/, ~/.claude.json, ~/.omc), the kernel
// release of WSL2 and the shell path that the environment report prints. A fragment starts at a token boundary, so a host or
// a directory inside a longer path (http://host:8080, /srv/x/bin/y) is not cut out.
const TOKEN_START = '(?<![\\w/:.@~-])';
const BUILT_IN_COMMANDS =
  'agents|clear|compact|config|context|cost|doctor|help|hooks|init|login|logout|mcp|memory|model|permissions|plugin|resume|review|status';
const ALLOWED_FRAGMENTS = [
  [/https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\/(?:issues|pull)\/\d+(?:\/files)?|\/releases\/(?:tag\/[\w.+-]+|latest)|\/blob\/[\w.+-]+\/[\w./+-]+(?:#L\d+(?:-L\d+)?)?)?(?![\w/-])/g, 'link'],
  [new RegExp(`${TOKEN_START}\\/(?:${BUILT_IN_COMMANDS})(?![\\w/-])`, 'gi'), 'command'],
  [new RegExp(`${TOKEN_START}\\/[a-z][\\w-]*:[\\w-]+(?![\\w/-])`, 'gi'), 'command'],
  [new RegExp(`${TOKEN_START}\\/(?:usr\\/)?(?:local\\/)?s?bin\\/[\\w.+-]+(?![\\w/.+-])`, 'g'), 'shell'],
  [/<\/[a-z][a-z0-9-]*>/gi, 'tag'],
  [/(?<![\w.@~-])[\w-]+\.local\.(?:json|md)(?!\.?[\w-])/gi, 'file'],
  [/~\/\.(?:claude\.json|(?:claude|omc)(?:\/[\w.-]+|\/)?)(?=[\s"'\x60<>|;,():\]]|$)/g, 'config-dir'],
  [new RegExp(`${TOKEN_START}\\d+(?:\\.\\d+){3}-microsoft(?:-[\\w.]+)*(?![\\w.-])`, 'gi'), 'kernel'],
];

// A full 40 or 64 character hex string is a secret. maskSecrets reads only a mixed letter-digit run, so a run of letters alone needs this check.
const FULL_HEX_DIGEST = /\b(?:[0-9a-f]{40}|[0-9a-f]{64})\b/;
// The commit of a GitHub link to a file (blob/<commit>/path) is not a secret: the link fragment allows it, and the checks read the text without it.
const GITHUB_BLOB_COMMIT = /(github\.com\/[\w.-]+\/[\w.-]+\/blob\/)(?:[0-9a-f]{40}|[0-9a-f]{64})(?=\/[\w.])/g;

function defaultRun(command, args) {
  const options = { encoding: 'utf-8', timeout: 5000, windowsHide: true };
  // An npm install of Claude Code on Windows is claude.cmd, which only cmd.exe starts. The words of the command line are fixed by the caller.
  const result = process.platform === 'win32'
    ? spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', [command, ...args].join(' ')], { ...options, windowsVerbatimArguments: true })
    : spawnSync(command, args, options);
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

// A value that the sanitizer would change or refuse is reported as Unavailable, with the sanitizer's reason.
function sanitized(text) {
  const clean = sanitizeCrashText(text);
  return clean.refused ? `Unavailable: ${clean.reason}` : clean.text;
}

function installedPluginNames(text) {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('registry is not an object');
  const plugins = raw.plugins && typeof raw.plugins === 'object' && !Array.isArray(raw.plugins) ? raw.plugins : raw;
  return Object.keys(plugins).sort();
}

/**
 * The environment report. `run` runs a command and returns its stdout; `fs` reads files; `root` is the plugin root; `kernel` is the
 * kernel release. A field that cannot be read is `Unavailable: <reason>`, and the other fields are still filled.
 */
export function collect({ run = defaultRun, env = process.env, fs = { readFileSync }, root = PLUGIN_ROOT, kernel = release() } = {}) {
  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return {
    omc: readField(() => JSON.parse(fs.readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf-8')).version),
    claude: readField(() => String(run('claude', ['--version'])).split('\n')[0].trim()),
    system: `${platform()} ${kernel} ${arch()}`,
    terminal: env.TERM
      ? `${env.TERM}${env.TERM_PROGRAM ? ` (${env.TERM_PROGRAM})` : ''}`
      : 'Unavailable: TERM is not set',
    shell: env.SHELL ? basename(env.SHELL) : 'Unavailable: SHELL is not set',
    node: process.version,
    plugins: readField(() => {
      const names = installedPluginNames(fs.readFileSync(join(configDir, 'plugins', 'installed_plugins.json'), 'utf-8'));
      return names.length ? sanitized(names.join(', ')) : 'none';
    }),
  };
}

/**
 * Up to EXCERPT_LINES lines of `text` around the first line that matches `around` (a regular expression), after the
 * masks and the sanitizer. Throws when no line matches or when the sanitizer refuses the excerpt.
 */
export function excerpt(text, around) {
  const pattern = new RegExp(around);
  // The whole text is masked before the window is cut: a secret that starts above the window (its name or a key header on the
  // line before it) is masked in the window too.
  const lines = maskSecrets(homeAsPath(String(text))).split('\n');
  const hit = lines.findIndex((line) => pattern.test(line));
  if (hit === -1) throw new Error(`no line matches ${around}`);
  const start = Math.max(0, hit - Math.floor(EXCERPT_LINES / 2));
  const clean = sanitizeCrashText(lines.slice(start, start + EXCERPT_LINES).join('\n'));
  if (clean.refused) throw new Error(`excerpt withheld: ${clean.reason}`);
  return clean.text;
}

// A text the sanitizer would change, or refuse, or a text holding a secret or a private path of OMC_JEV_COMPACT_PRIVATE_PATHS.
// The secret and private path masks read the text as written: a fragment may hide them from the sanitizer, as in a GitHub link.
function unredacted(text) {
  let masked = text;
  for (const [pattern, word] of ALLOWED_FRAGMENTS) masked = masked.replace(pattern, word);
  const clean = sanitizeCrashText(masked);
  const checked = text.replace(GITHUB_BLOB_COMMIT, '$1commit');
  const privateMask = privatePathMask(process.env);
  return (
    clean.refused ||
    clean.text !== masked ||
    maskSecrets(checked) !== checked ||
    FULL_HEX_DIGEST.test(checked) ||
    (privateMask !== undefined && privateMask(text) !== text)
  );
}

// The first line at which the draft, read up to that line, is no longer clean: the line that completes a fragment no single line holds.
function firstFlaggedLine(lines) {
  return lines.findIndex((_, index) => unredacted(lines.slice(0, index + 1).join('\n')));
}

// The part of a flagged line that the problem names. A secret is shown masked, in the context of the lines above it, so a value
// that starts on an earlier line is not printed.
function shownFragment(lines, index) {
  const masked = maskSecrets(lines.slice(0, index + 1).join('\n')).replace(new RegExp(FULL_HEX_DIGEST, 'g'), '***').split('\n');
  const line = masked.length === index + 1 ? masked[index] : '***';
  return line.split(/\s+/).find((part) => unredacted(part)) ?? line.trim();
}

/**
 * Problems of a draft, as short strings; an empty list means the draft may go to the user for agreement.
 * A bug needs the five sections and a feature request the two common ones. The text must come through the sanitizer
 * unchanged, apart from the allowed fragments, both line by line and as a whole (a secret can be split over two lines);
 * a problem names the first line of the flagged part and the fragment, with a secret masked. The draft must not hold the home directory or TODO.
 */
export function lintDraft(text, type = 'bug') {
  if (!Object.hasOwn(SECTIONS_BY_TYPE, type)) throw new Error(`unknown type: ${type}`);
  const draft = String(text);
  const problems = [];
  for (const section of SECTIONS_BY_TYPE[type]) {
    if (!new RegExp(`^#{1,6}\\s+${section}\\b`, 'mi').test(draft)) problems.push(`missing: ${section}`);
  }
  const lines = draft.split('\n');
  const flagged = new Set(lines.flatMap((line, index) => (unredacted(line) ? [index] : [])));
  if (unredacted(draft)) flagged.add(firstFlaggedLine(lines));
  for (const index of [...flagged].sort((a, b) => a - b)) {
    problems.push(`unredacted: line ${index + 1}: ${shownFragment(lines, index)}`);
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
    if (!['--log', '--around', '--lint-draft', '--type'].includes(flag)) throw new Error(`unknown argument: ${flag}`);
    if (argv[i + 1] === undefined) throw new Error(`${flag} needs a value`);
    args[flag.slice(2)] = argv[i + 1];
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args['lint-draft'] !== undefined) {
    const problems = lintDraft(readFileSync(args['lint-draft'], 'utf-8'), args.type ?? 'bug');
    for (const problem of problems) process.stdout.write(`${problem}\n`);
    return problems.length === 0 ? 0 : 1;
  }
  if (args.log !== undefined) {
    if (args.around === undefined) throw new Error('--log needs --around <regex>');
    process.stdout.write(`${excerpt(readFileSync(args.log, 'utf-8'), args.around)}\n`);
    return 0;
  }
  if (args.around !== undefined) throw new Error('--around needs --log <file>');
  if (args.type !== undefined) throw new Error('--type needs --lint-draft <file>');
  process.stdout.write(`${JSON.stringify(collect(), null, 2)}\n`);
  return 0;
}

// import.meta.url is the real path of this file, so the script path is resolved too: a symbolic link to it runs the main code.
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${reasonOf(error)}\n`);
    process.exitCode = 1;
  }
}

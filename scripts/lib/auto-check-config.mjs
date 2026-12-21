/**
 * Settings of the auto lint and test hook (scripts/auto-check.mjs): the `autoCheck` section of the OMC config.
 *
 * Only the user file in the Claude config directory is read. A project file never sets a command, so a cloned repository cannot
 * choose the command that runs. The command still runs the repository's own code and configuration (a linter reads
 * eslint.config.js, a test runner runs package.json scripts), so the hook is for repositories the user trusts. A file that
 * does not parse is skipped.
 *
 * Commands are argv arrays run without a shell. `{file}` in an argument is replaced by the absolute path of the edited file.
 * The presets name the linter for a language; an explicit `lint` entry for the same extension wins over the preset.
 */

import { readFileSync } from 'fs';
import { extname, join } from 'path';
import { getClaudeConfigDir } from './config-dir.mjs';

export const DEFAULT_MAX_FIX_ROUNDS = 3;
// The Stop hook has a 130 s budget in hooks/hooks.json; the test step stays below it.
export const DEFAULT_TEST_TIMEOUT_MS = 120_000;
export const MAX_TEST_TIMEOUT_MS = 120_000;
// The lint step of one edit has a 30 s hook budget; the command gets 20 s of it.
export const LINT_TIMEOUT_MS = 20_000;

// Linter presets (the idea of tdd-guard's LINTER_TYPE). Each command takes the file as its last argument. The linter reads the
// configuration of the repository it runs in.
const PRESETS = {
  eslint: {
    '.js': ['npx', '--no-install', 'eslint', '{file}'],
    '.jsx': ['npx', '--no-install', 'eslint', '{file}'],
    '.mjs': ['npx', '--no-install', 'eslint', '{file}'],
    '.cjs': ['npx', '--no-install', 'eslint', '{file}'],
    '.ts': ['npx', '--no-install', 'eslint', '{file}'],
    '.tsx': ['npx', '--no-install', 'eslint', '{file}'],
    '.mts': ['npx', '--no-install', 'eslint', '{file}'],
    '.cts': ['npx', '--no-install', 'eslint', '{file}'],
  },
  'golangci-lint': { '.go': ['golangci-lint', 'run', '{file}'] },
  rubocop: { '.rb': ['rubocop', '{file}'] },
  ruff: { '.py': ['ruff', 'check', '{file}'] },
};

function isArgv(value) {
  return Array.isArray(value)
    && value.length > 0
    && value.every(arg => typeof arg === 'string')
    && value[0].trim() !== '';
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalize(raw) {
  const section = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const lint = {};
  const preset = typeof section.preset === 'string' && Object.hasOwn(PRESETS, section.preset) ? PRESETS[section.preset] : {};
  for (const [ext, argv] of Object.entries(preset)) lint[ext] = argv;
  if (section.lint && typeof section.lint === 'object' && !Array.isArray(section.lint)) {
    for (const [ext, argv] of Object.entries(section.lint)) {
      if (isArgv(argv)) lint[ext.toLowerCase()] = argv;
    }
  }
  return {
    lint,
    test: isArgv(section.test) ? section.test : null,
    testTimeoutMs: Math.min(positiveInteger(section.testTimeoutMs, DEFAULT_TEST_TIMEOUT_MS), MAX_TEST_TIMEOUT_MS),
    maxFixRounds: Number.isInteger(section.maxFixRounds) && section.maxFixRounds >= 0
      ? section.maxFixRounds
      : DEFAULT_MAX_FIX_ROUNDS,
  };
}

/** The `autoCheck` settings of the user config file, with defaults for every missing or invalid field. */
export function readAutoCheckConfig() {
  let section;
  try {
    section = JSON.parse(readFileSync(join(getClaudeConfigDir(), '.omc-config.json'), 'utf-8'))?.autoCheck;
  } catch {
    // A file that is missing or does not parse gives the defaults.
  }
  return normalize(section);
}

/** The argv that lints `file`, or null when no command is set for its extension. */
export function lintArgvFor(config, file) {
  const argv = config.lint[extname(file).toLowerCase()];
  return argv ? argv.map(arg => arg.split('{file}').join(file)) : null;
}

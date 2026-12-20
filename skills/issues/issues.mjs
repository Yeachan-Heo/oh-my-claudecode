#!/usr/bin/env node

// Open-issue register for the issues skill: `list`, `add`, `resolve` and `show`, kept in <omcRoot>/ISSUES.md.
// See scripts/lib/project-registers.mjs for the ID format, the table layout and the attribution.

import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { hardenWindowsExeSearch } from '../../scripts/lib/windows-search.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { atomicWriteFileSync } from '../../scripts/lib/atomic-write.mjs';
import { withStateFileLockSync } from '../../scripts/lib/state-lock.mjs';
import {
  categoryPatterns,
  currentPhase,
  ISSUE_CATEGORY,
  ISSUE_ID,
  ISSUE_SEVERITIES,
  issuesPath,
  localTimestamp,
  nextIssueId,
  readIssues,
  renderIssues,
} from '../../scripts/lib/project-registers.mjs';

hardenWindowsExeSearch();

const TEXT_LIMIT = 300;
const USAGE = `Usage:
  issues.mjs list [--project-root <dir>]
  issues.mjs add --severity <critical|high|medium|low> --category <name> --desc <text> [--project-root <dir>]
  issues.mjs resolve <ID> --note <text> [--project-root <dir>]
  issues.mjs show <ID> [--project-root <dir>]`;

const ALLOWED_OPTIONS = {
  list: ['project-root'],
  add: ['severity', 'category', 'desc', 'project-root'],
  resolve: ['note', 'project-root'],
  show: ['project-root'],
};

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') return { command: 'help' };
  if (!Object.hasOwn(ALLOWED_OPTIONS, command)) throw new Error(`Unknown command: ${command}`);
  const options = {};
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (!ALLOWED_OPTIONS[command].includes(key)) throw new Error(`Unknown option for ${command}: ${arg}`);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    options[key] = value;
    index += 1;
  }
  const expected = command === 'resolve' || command === 'show' ? 1 : 0;
  if (positional.length !== expected) throw new Error(`${command} takes ${expected} positional argument(s)`);
  return { command, options, id: positional[0] };
}

function omcRootFor(options) {
  return resolveOmcStateRoot(resolve(options['project-root'] ?? process.cwd()));
}

// One line of text for a table cell: required, at most TEXT_LIMIT characters, no column separator and no line break.
function checkText(label, value) {
  const text = (value ?? '').trim();
  if (!text) throw new Error(`${label} is required`);
  if (text.length > TEXT_LIMIT) throw new Error(`${label} is longer than ${TEXT_LIMIT} characters`);
  if (/[|\r\n]/.test(text)) throw new Error(`${label} must be one line without "|"`);
  return text;
}

function checkId(id) {
  if (!ISSUE_ID.test(id ?? '')) throw new Error(`Not an issue ID (expected ISS-YYYYMMDD-NNN): ${id}`);
  return id;
}

// Read, change and write the register under one lock, so two writers cannot both build on the same old contents.
function updateRegister(omcRoot, change) {
  mkdirSync(omcRoot, { recursive: true });
  const locked = withStateFileLockSync(issuesPath(omcRoot), () => {
    const register = readIssues(omcRoot);
    const result = change(register);
    atomicWriteFileSync(issuesPath(omcRoot), renderIssues(register));
    return result;
  });
  if (!locked.acquired) {
    throw new Error(locked.callbackRan
      ? 'ISSUES.md lock was not released cleanly; the change was written, check the register'
      : 'ISSUES.md is locked by another write; try again');
  }
  return locked.value;
}

async function commandAdd(options) {
  const severity = (options.severity ?? '').trim().toLowerCase();
  if (!ISSUE_SEVERITIES.includes(severity)) throw new Error(`--severity must be one of ${ISSUE_SEVERITIES.join(', ')}`);
  const category = (options.category ?? '').trim().toLowerCase();
  if (!ISSUE_CATEGORY.test(category)) throw new Error('--category must be 1 to 40 characters: lowercase letters, digits, "-" or "_"');
  const description = checkText('--desc', options.desc);
  const omcRoot = await omcRootFor(options);
  const id = updateRegister(omcRoot, (register) => {
    const { stamp, created } = localTimestamp(new Date());
    const newId = nextIssueId(register, stamp.slice(0, 8));
    if (!ISSUE_ID.test(newId)) throw new Error('too many issues today: the day has 999 IDs');
    register.open.push({
      id: newId,
      added: created.slice(0, 10),
      severity,
      category,
      phase: currentPhase(omcRoot),
      description,
    });
    return newId;
  });
  process.stdout.write(`${id}\n`);
  return 0;
}

async function commandResolve(options, id) {
  checkId(id);
  const note = checkText('--note', options.note);
  const omcRoot = await omcRootFor(options);
  updateRegister(omcRoot, (register) => {
    const index = register.open.findIndex((issue) => issue.id === id);
    if (index === -1) throw new Error(`No open issue ${id}`);
    const [issue] = register.open.splice(index, 1);
    register.resolved.push({ ...issue, resolved: localTimestamp(new Date()).created.slice(0, 10), note });
  });
  process.stdout.write(`Resolved ${id}\n`);
  return 0;
}

async function commandList(options) {
  const register = readIssues(await omcRootFor(options));
  if (register.open.length === 0) {
    process.stdout.write('No open issues.\n');
    return 0;
  }
  for (const issue of register.open) {
    process.stdout.write(`${issue.id}  ${issue.severity}  ${issue.category}  ${issue.added}  ${issue.description}\n`);
  }
  for (const line of categoryPatterns(register.open)) process.stdout.write(`${line}\n`);
  return 0;
}

async function commandShow(options, id) {
  checkId(id);
  const register = readIssues(await omcRootFor(options));
  const open = register.open.find((issue) => issue.id === id);
  const resolved = register.resolved.find((issue) => issue.id === id);
  const issue = open ?? resolved;
  if (!issue) throw new Error(`No issue ${id}`);
  const fields = open
    ? ['id', 'added', 'severity', 'category', 'phase', 'description']
    : ['id', 'added', 'resolved', 'severity', 'category', 'phase', 'description', 'note'];
  process.stdout.write(`status: ${open ? 'open' : 'resolved'}\n`);
  for (const field of fields) process.stdout.write(`${field}: ${issue[field]}\n`);
  return 0;
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.command === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (parsed.command === 'add') return commandAdd(parsed.options);
  if (parsed.command === 'resolve') return commandResolve(parsed.options, parsed.id);
  if (parsed.command === 'show') return commandShow(parsed.options, parsed.id);
  return commandList(parsed.options);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}

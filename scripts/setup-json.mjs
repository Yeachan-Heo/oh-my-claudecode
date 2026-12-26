import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const [action, input, output, value, version] = process.argv.slice(2);
const source = (action === 'task' || action === 'complete' || action === 'star' || action === 'auto-memory') && !existsSync(input)
  ? '{}'
  : readFileSync(input, 'utf8').replace(/^\uFEFF/, '');
// Node 20 lacks JSON.rawJSON. Validate first, then replace numbers with
// indexes into the original tokens. Edits must not introduce new numbers.
JSON.parse(source);
const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const numbers = [];
const settings = JSON.parse(source.replace(tokens, token =>
  token.startsWith('"') ? token : String(numbers.push(token) - 1)));

function requireObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected a settings object');
  }
}
requireObject(settings);
if (action === 'teams') {
  // Matches the former jq `.env // {}`, which treated false as missing just like null.
  if (settings.env == null || settings.env === false) settings.env = {};
  requireObject(settings.env);
  settings.env = { ...settings.env, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' };
} else if (action === 'display') {
  settings.teammateMode = value;
} else if (action === 'cleanup') {
  delete settings.defaultExecutionMode;
} else if (action === 'task') {
  settings.taskTool = value;
  settings.taskToolConfig = { injectInstructions: true, useMcp: false };
} else if (action === 'star') {
  if (value !== 'on' && value !== 'off') throw new Error(`Star request state must be on or off, got: ${value}`);
  settings.starReminder = value === 'on';
} else if (action === 'auto-memory') {
  if (value !== 'on' && value !== 'off') throw new Error(`Autonomous memory state must be on or off, got: ${value}`);
  settings.autoMemory = value === 'on';
} else if (action === 'complete') {
  // Matches the jq `del(.pendingLegacyMigration)`: completing setup clears pending migration guidance.
  delete settings.pendingLegacyMigration;
  settings.setupCompleted = value;
  settings.setupVersion = version;
} else {
  throw new Error(`Unknown setup action: ${action}`);
}
const result = JSON.stringify(settings, null, 2).replace(tokens, token =>
  token.startsWith('"') ? token : numbers[token]);
writeFileSync(output, result + '\n');

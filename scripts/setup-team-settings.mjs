import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const [input, output, mode] = process.argv.slice(2);
const source = readFileSync(input, 'utf8').replace(/^\uFEFF/, '');
// Validate before token substitution. Node 20 lacks JSON.rawJSON. Neither edit
// introduces numbers, so use their original token indexes during the merge.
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
if (mode === undefined) {
  settings.env ??= {};
  requireObject(settings.env);
  settings.env = { ...settings.env, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' };
} else {
  settings.teammateMode = mode;
}
const result = JSON.stringify(settings, null, 2).replace(tokens, token =>
  token.startsWith('"') ? token : numbers[token]);
writeFileSync(output, result + '\n');

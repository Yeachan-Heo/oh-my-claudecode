/**
 * Output rules ported from rtk (Apache-2.0): rtk/src/filters/<id>.toml, one JSON file per rule under ./rules/. A rule file is
 * `{id, source, match_command, exclude_command?, chain, tests, savings: {command, file}}`. `chain` runs the rtk stages in
 * their order (METHODS of scripts/lib/compress-rules.mjs); `tests` are the rtk inline tests; `savings` names a sample command
 * and the file of its output under src/__tests__/fixtures/command-output/, which the rule must cut by at least 20%.
 * index.mjs registers every rule as a command filter, so a rule is chosen and gated like the built-in filters.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileChain } from '../compress-rules.mjs';

const RULES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'rules');
const ID_PATTERN = /^[a-z0-9-]+$/;

/** Loads and checks the rule files of a directory, sorted by file name. Throws on the first invalid file. */
export function loadRtkRules(dir = RULES_DIR) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const file = join(dir, name);
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const id = name.slice(0, -'.json'.length);
      if (raw.id !== id || !ID_PATTERN.test(id)) throw new Error(`${file}: the id must be the file name`);
      if (typeof raw.match_command !== 'string') throw new Error(`${file}: match_command must be a regex string`);
      if (typeof raw.source !== 'string' || !raw.source.startsWith('rtk/')) throw new Error(`${file}: source must name the rtk file`);
      if (!raw.savings || typeof raw.savings.command !== 'string' || typeof raw.savings.file !== 'string') {
        throw new Error(`${file}: savings needs a command and a file`);
      }
      if (!Array.isArray(raw.tests) || raw.tests.length === 0) throw new Error(`${file}: tests must be a non-empty list`);
      // The exclusion is a lookahead before the match, so the match command must be anchored at the start.
      if (raw.exclude_command !== undefined && !raw.match_command.startsWith('^')) {
        throw new Error(`${file}: exclude_command needs a match_command anchored with ^`);
      }
      const match = new RegExp(raw.exclude_command === undefined
        ? raw.match_command
        : `^(?!(?:${raw.exclude_command}))(?:${raw.match_command.slice(1)})`);
      let chain;
      try {
        chain = compileChain(raw.chain);
      } catch (error) {
        throw new Error(`${file}: ${error.message}`);
      }
      return { id, source: raw.source, match, chain, tests: raw.tests, savings: raw.savings };
    });
}

let loaded = null;

/** The rtk rules, read and compiled on the first call. Throws when a rule file is invalid, and is tried again on the next call. */
export function rtkRules() {
  loaded ??= loadRtkRules();
  return loaded;
}

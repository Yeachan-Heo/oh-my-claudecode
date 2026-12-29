#!/usr/bin/env node
// Saves the owner's goals to .omc/owner-goals/ of the current directory, after checking every quote against the owner's prompts: a quote
// is covered when the prompt of its minute (the `at` of the quote, the header of owner-prompts.md) contains it. Uncovered quotes are
// dropped; a position left without its quotes is dropped; a write that would leave nothing is refused. An update that brings a new uncovered
// quote is refused too, and nothing is written. Rules are suggested in rules-suggested.md and never stored elsewhere by this script.
// With no arguments it prints the project root, and writes nothing.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { normalizeText } from './lib/owner-prompts.mjs';
import { readJsonIfExists, rootOf, storeDir, writeAtomic } from './lib/store.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const KINDS = ['focus_areas', 'asks', 'rules'];
const MAXIMUM_QUOTE_CHARACTERS = 240;
// A quote shorter than this is too little to show a prompt was quoted; a one-letter quote would pass any prompt that contains that letter.
const MINIMUM_QUOTE_CHARACTERS = 12;
const MINUTE_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const RULE_ID_PATTERN = /^[0-9a-f]{12}$/;
const PROMPT_HEADER = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · .*$/gm;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const collapse = (text) => text.replace(/\s+/g, ' ').trim();

// A position's id: a hash of its kind and its normalized text, so the same statement keeps its id across saves.
export function positionId(kind, text) {
  return createHash('sha1').update(`${kind}\n${normalizeText(text)}`).digest('hex').slice(0, 12);
}

// The prompts of owner-prompts.md with the minute of their header, and their text up to the next header.
export function promptBodies(markdown) {
  const headers = [...markdown.matchAll(PROMPT_HEADER)];
  return headers.map((header, index) => {
    const from = header.index + header[0].length;
    const to = index + 1 < headers.length ? headers[index + 1].index : markdown.length;
    return { minute: header[1], body: collapse(markdown.slice(from, to)) };
  });
}

const isCovered = (quote, bodies) => bodies.some((prompt) => prompt.minute === quote.at && prompt.body.includes(collapse(quote.text)));
// A quote's identity in the stored goals: its minute and its text.
const quoteKey = (quote) => `${quote.at}\n${quote.text}`;

// Checks the shape of the goals file. Anything malformed is an error; a quote no prompt covers is not, that is checked against the prompts.
export function readGoals(raw) {
  if (!isPlainObject(raw)) throw new Error('goals must be a JSON object with focus_areas, asks and rules');
  const goals = {};
  for (const kind of KINDS) {
    const positions = raw[kind] ?? [];
    if (!Array.isArray(positions)) throw new Error(`${kind} must be an array`);
    goals[kind] = positions.map((position) => {
      if (!isPlainObject(position) || typeof position.text !== 'string' || !position.text.trim()) {
        throw new Error(`every ${kind} entry needs a text`);
      }
      if (!Array.isArray(position.quotes)) throw new Error(`"${position.text}" needs a quotes array`);
      const quotes = position.quotes.map((quote) => {
        if (!isPlainObject(quote) || typeof quote.text !== 'string' || !quote.text.trim()) throw new Error('every quote needs a text');
        if (quote.text.length > MAXIMUM_QUOTE_CHARACTERS) throw new Error(`a quote is longer than ${MAXIMUM_QUOTE_CHARACTERS} characters`);
        if (collapse(quote.text).length < MINIMUM_QUOTE_CHARACTERS) throw new Error(`a quote is shorter than ${MINIMUM_QUOTE_CHARACTERS} characters`);
        if (typeof quote.at !== 'string' || !MINUTE_PATTERN.test(quote.at)) throw new Error('every quote needs at: YYYY-MM-DD HH:MM');
        return { text: quote.text, at: quote.at };
      });
      if (kind === 'rules' && (quotes.length < 2 || quotes.length > 4)) throw new Error(`"${position.text}" needs 2 to 4 quotes`);
      return { id: positionId(kind, position.text), text: position.text.trim(), quotes };
    });
  }
  return goals;
}

// Keeps the covered quotes; reports the uncovered ones and the positions left without enough quotes (rules need 2, the others 1).
// A quote the stored goals already hold stays covered: the prompt it came from may have left the export window since.
export function checkCoverage(goals, bodies, stored = new Set()) {
  const kept = {};
  const uncovered = [];
  let droppedPositions = 0;
  for (const kind of KINDS) {
    kept[kind] = [];
    for (const position of goals[kind]) {
      const quotes = [];
      for (const quote of position.quotes) {
        if (stored.has(quoteKey(quote)) || isCovered(quote, bodies)) quotes.push(quote);
        else uncovered.push(quote);
      }
      if (quotes.length < (kind === 'rules' ? 2 : 1)) {
        droppedPositions += 1;
        continue;
      }
      kept[kind].push({ ...position, quotes });
    }
  }
  return { kept, uncovered, droppedPositions };
}

// The stored store merged with this save: positions named again are active with the new quotes. A position the save does not name keeps its
// status in an incremental update (carried-before given: the mapper repeats only the new positions), and becomes dropped in a full run.
// Dismissed rules are removed.
export function mergeStore(previous, kept, { carriedBefore, dismissed, generatedAt }) {
  const store = { schema: 1, generated_at: generatedAt };
  for (const kind of KINDS) {
    const named = new Set(kept[kind].map((position) => position.id));
    const positions = kept[kind].map((position) => ({ id: position.id, text: position.text, status: 'active', quotes: position.quotes }));
    for (const old of previous?.[kind] ?? []) {
      if (named.has(old.id)) continue;
      positions.push({ ...old, status: carriedBefore ? old.status : 'dropped' });
    }
    store[kind] = kind === 'rules' ? positions.filter((rule) => !dismissed.has(rule.id)) : positions;
  }
  return store;
}

function suggestedMarkdown(rules) {
  const lines = [
    '# Rules suggested by the last save',
    '',
    'Nothing here is stored. Load the remember skill through skill-router and save each approved line; dismiss a rule with --dismiss-rule ID.',
    '',
  ];
  for (const rule of rules.filter((item) => item.status === 'active')) {
    lines.push(`- ${rule.id}: ${rule.text}`);
    for (const quote of rule.quotes) lines.push(`  - "${quote.text}" (${quote.at})`);
  }
  return `${lines.join('\n')}\n`;
}

// Dismissed rules are kept with their text: the mapper reads the text to avoid a reworded rule, which gets a new id.
const dismissedJson = (dismissed) =>
  `${JSON.stringify([...dismissed].map(([id, text]) => ({ id, text })).sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`;

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      goals: { type: 'string' },
      prompts: { type: 'string' },
      map: { type: 'string' },
      'carried-before': { type: 'string' },
      'dismiss-rule': { type: 'string', multiple: true },
    },
  });
  if (values.goals === undefined && values['dismiss-rule'] === undefined) {
    throw new Error('give --goals F --prompts F, or --dismiss-rule ID');
  }
  if (values.goals !== undefined && values.prompts === undefined) throw new Error('--goals needs --prompts F');
  if (values['carried-before'] !== undefined && !MINUTE_PATTERN.test(values['carried-before'])) {
    throw new Error('--carried-before takes a minute, YYYY-MM-DD HH:MM');
  }
  for (const id of values['dismiss-rule'] ?? []) {
    if (!RULE_ID_PATTERN.test(id)) throw new Error(`--dismiss-rule takes a rule id of 12 hex digits, got "${id}"`);
  }
  return values;
}

export function main(argv, root = process.cwd()) {
  const values = parseOptions(argv);
  const store = storeDir(root);
  mkdirSync(store, { recursive: true });
  const dismissedFile = join(store, 'dismissed-rules.json');
  const storeFile = join(store, 'owner-goals.json');
  const previous = readJsonIfExists(storeFile, null);
  const dismissed = new Map(readJsonIfExists(dismissedFile, []).map((rule) => [rule.id, rule.text]));
  const newlyDismissed = values['dismiss-rule'] ?? [];
  for (const id of newlyDismissed) {
    if (dismissed.has(id)) continue;
    const rule = (previous?.rules ?? []).find((item) => item.id === id);
    if (!rule) throw new Error(`rule ${id} is not in owner-goals.json; nothing was written`);
    dismissed.set(id, rule.text);
  }

  if (values.goals === undefined) {
    writeAtomic(dismissedFile, dismissedJson(dismissed));
    return { dismissed: [...dismissed.keys()].sort() };
  }

  const goals = readGoals(JSON.parse(readFileSync(resolve(root, values.goals), 'utf-8')));
  const bodies = promptBodies(readFileSync(resolve(root, values.prompts), 'utf-8'));
  const stored = new Set(KINDS.flatMap((kind) => (previous?.[kind] ?? []).flatMap((position) => position.quotes.map(quoteKey))));
  const { kept, uncovered, droppedPositions } = checkCoverage(goals, bodies, stored);

  if (previous && uncovered.length > 0) {
    throw new Error(`the update brings a quote no prompt covers ("${uncovered[0].text.slice(0, 60)}"); nothing was written`);
  }
  if (KINDS.every((kind) => kept[kind].length === 0)) {
    throw new Error('no position keeps a quote that a prompt covers; nothing was written');
  }

  const merged = mergeStore(previous, kept, {
    carriedBefore: values['carried-before'],
    dismissed,
    generatedAt: new Date().toISOString(),
  });
  writeAtomic(storeFile, `${JSON.stringify(merged, null, 2)}\n`);
  writeAtomic(join(store, 'rules-suggested.md'), suggestedMarkdown(merged.rules));
  if (newlyDismissed.length > 0) writeAtomic(dismissedFile, dismissedJson(dismissed));
  const map = values.map === undefined ? null : resolve(root, values.map);
  // The map may already sit in the store (the path the skill names); copying a file onto itself is skipped.
  if (map !== null && map !== join(store, 'owner-map.md')) copyFileSync(map, join(store, 'owner-map.md'));
  return {
    file: storeFile,
    active: Object.fromEntries(KINDS.map((kind) => [kind, merged[kind].filter((position) => position.status === 'active').length])),
    dropped_quotes: uncovered.length,
    dropped_positions: droppedPositions,
  };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
if (isMain) {
  try {
    if (process.argv.length === 2) process.stdout.write(`${rootOf()}\n`);
    else process.stdout.write(`${JSON.stringify(main(process.argv.slice(2)))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

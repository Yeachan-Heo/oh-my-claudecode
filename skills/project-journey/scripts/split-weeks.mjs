#!/usr/bin/env node
// Splits a timeline.md into one file per ISO week with an index, checks that every row of the timeline is in exactly one week file,
// and prints the carry-forward block of a weekly digest cut to 350 words.
//
// Usage: split-weeks.mjs TIMELINE --out DIR      write the week files and the README, then verify them
//        split-weeks.mjs TIMELINE --verify DIR   check the existing week files against TIMELINE (exit 1 on any difference)
//        split-weeks.mjs --carry DIGEST          print the carry-forward block of DIGEST, at most 350 words
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { dayHeading, isoWeekOf } from './lib/journey.mjs';

hardenWindowsExeSearch();

export const CARRY_FORWARD_WORDS = 350;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEK_FILE = /^\d{4}-W\d{2}-.*\.md$/;
// The name split-weeks gives its own week files: `YYYY-WNN-MonDD-to-MonDD.md`. Only these are removed when a timeline loses a week.
const GENERATED_WEEK_FILE = /^\d{4}-W\d{2}-[A-Z][a-z]{2}\d{2}-to-[A-Z][a-z]{2}\d{2}\.md$/;
const ROW = /^\d{2}:\d{2} /;
const pad = (value) => String(value).padStart(2, '0');

// `### Dec 22, 2025` heading to a YYYY-MM-DD key.
function dayKeyOf(heading) {
  const match = /^### ([A-Z][a-z]{2}) (\d{2}), (\d{4})$/.exec(heading);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]) + 1;
  if (month === 0) return null;
  return `${match[3]}-${pad(month)}-${match[2]}`;
}

// `YYYY-MM-DD` to `Dec22`, the short form of a date in file names.
function shortDate(day) {
  const [, month, date] = day.split('-').map(Number);
  return `${MONTHS[month - 1]}${pad(date)}`;
}

// Rows of a timeline with the day each one belongs to. A row before the first day heading is an error.
export function parseTimeline(text) {
  const rows = [];
  let day = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('### ')) {
      day = dayKeyOf(line);
      if (!day) throw new Error(`not a day heading: ${line}`);
    } else if (ROW.test(line)) {
      if (!day) throw new Error(`row before the first day heading: ${line}`);
      rows.push({ day, line });
    }
  }
  return rows;
}

// Week groups of the rows, in date order: the ISO week label, the file name and the rows of that week.
export function groupByWeek(rows) {
  const weeks = new Map();
  for (const row of rows) {
    const { year, week, monday, sunday } = isoWeekOf(row.day);
    const label = `${year}-W${pad(week)}`;
    if (!weeks.has(label)) {
      weeks.set(label, {
        label,
        monday,
        sunday,
        file: `${label}-${shortDate(monday)}-to-${shortDate(sunday)}.md`,
        rows: [],
      });
    }
    weeks.get(label).rows.push(row);
  }
  return [...weeks.values()].sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

// Text of one week file: a title, then the days of the week with their rows.
function weekText(week) {
  const days = [];
  let current = null;
  for (const row of week.rows) {
    if (row.day !== current) {
      current = row.day;
      days.push({ day: current, lines: [] });
    }
    days[days.length - 1].lines.push(row.line);
  }
  const body = days.map(({ day, lines }) => `### ${dayHeading(day)}\n\n${lines.join('\n')}\n`).join('\n');
  return `# ${week.label}: ${dayHeading(week.monday)} to ${dayHeading(week.sunday)}\n\n${body}`;
}

function indexText(weeks) {
  const lines = [
    '# Timeline weeks',
    '',
    'One file per ISO week (Monday to Sunday). Rows are copied from timeline.md; the digests are kept apart.',
    '',
    '| week | file | rows |',
    '|---|---|---|',
    ...weeks.map((week) => `| ${week.label} | [${week.file}](${week.file}) | ${week.rows.length} |`),
    '',
    `Total rows: ${weeks.reduce((total, week) => total + week.rows.length, 0)}.`,
    '',
  ];
  return lines.join('\n');
}

// Writes the week files and the README into `dir`, removing week files that no longer belong to the timeline.
export function writeWeeks(weeks, dir) {
  mkdirSync(dir, { recursive: true });
  const readme = join(dir, 'README.md');
  if (existsSync(readme) && !readFileSync(readme, 'utf-8').startsWith('# Timeline weeks')) {
    throw new Error(`refusing to overwrite ${readme}: it is not the index split-weeks writes`);
  }
  const wanted = new Set(weeks.map((week) => week.file));
  for (const name of readdirSync(dir)) {
    if (GENERATED_WEEK_FILE.test(name) && !wanted.has(name)) rmSync(join(dir, name));
  }
  for (const week of weeks) writeFileSync(join(dir, week.file), weekText(week));
  writeFileSync(join(dir, 'README.md'), indexText(weeks));
}

// Compares the week files in `dir` with the rows of the timeline, row by row. Returns the list of differences; empty when they agree.
export function verifyWeeks(weeks, dir) {
  const problems = [];
  const present = new Set(existsSync(dir) ? readdirSync(dir).filter((name) => WEEK_FILE.test(name)) : []);
  for (const week of weeks) {
    const file = join(dir, week.file);
    if (!present.has(week.file)) {
      problems.push(`missing ${week.file}`);
      continue;
    }
    present.delete(week.file);
    const actual = readFileSync(file, 'utf-8').split('\n').filter((line) => ROW.test(line));
    const expected = week.rows.map((row) => row.line);
    if (actual.length !== expected.length) problems.push(`${week.file}: ${actual.length} rows, expected ${expected.length}`);
    else if (actual.some((line, index) => line !== expected[index])) problems.push(`${week.file}: rows differ from the timeline`);
  }
  for (const name of present) problems.push(`unexpected ${name}`);
  return problems;
}

// The carry-forward block of a digest: the lines after its `## Carry-forward` heading up to the next `## ` heading, cut to the first
// `limit` words. Returns null when the digest has no such heading.
export function carryForward(text, limit = CARRY_FORWARD_WORDS) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^## Carry-forward\s*$/.test(line));
  if (start === -1) return null;
  const block = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    block.push(line);
  }
  return block.join(' ').split(/\s+/).filter(Boolean).slice(0, limit).join(' ');
}

function summaryOf(weeks) {
  return {
    rows: weeks.reduce((total, week) => total + week.rows.length, 0),
    weeks: weeks.map((week) => ({ week: week.label, file: week.file, rows: week.rows.length })),
  };
}

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: { out: { type: 'string' }, verify: { type: 'string' }, carry: { type: 'string' } },
  });
  if (values.carry !== undefined) {
    const text = readFileSync(resolve(values.carry), 'utf-8');
    const carry = carryForward(text);
    if (carry === null) throw new Error('no Carry-forward section in the digest');
    process.stdout.write(`${carry}\n`);
    return;
  }
  if (positionals.length !== 1 || (values.out === undefined) === (values.verify === undefined)) {
    throw new Error('usage: split-weeks.mjs TIMELINE (--out DIR | --verify DIR) | split-weeks.mjs --carry DIGEST');
  }
  const weeks = groupByWeek(parseTimeline(readFileSync(resolve(positionals[0]), 'utf-8')));
  if (values.verify !== undefined) {
    const problems = verifyWeeks(weeks, resolve(values.verify));
    if (problems.length > 0) throw new Error(problems.join('\n'));
    process.stdout.write(`${JSON.stringify(summaryOf(weeks))}\n`);
    return;
  }
  const dir = resolve(values.out);
  writeWeeks(weeks, dir);
  const problems = verifyWeeks(weeks, dir);
  if (problems.length > 0) throw new Error(problems.join('\n'));
  process.stdout.write(`${JSON.stringify({ dir, ...summaryOf(weeks) })}\n`);
}

// realpath: argv keeps the path the script was started by (a symlink may be on it), while import.meta.url is the real file.
const isMain = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`split-weeks: ${error.message}\n`);
    process.exitCode = 1;
  }
}

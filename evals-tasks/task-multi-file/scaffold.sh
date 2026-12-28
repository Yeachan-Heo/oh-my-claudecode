#!/usr/bin/env bash
# Offline scaffold: a small Node project tested with `node --test`.
# No install step; creates one git commit.
set -eu
mkdir -p src test
cat > package.json <<'JSON'
{
  "name": "ledger-app",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "test": "node --test --test-reporter=tap"
  }
}
JSON
cat > src/parser.js <<'JS'
'use strict';

// Each line is one JSON object with an id, an amount in cents and a name.
function parseLine(line) {
  const raw = JSON.parse(line);
  return { id: raw.id, title: raw.title, cents: raw.cents };
}

// Reads a whole export. Blank lines are skipped.
function parseLines(text) {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(parseLine);
}

module.exports = { parseLine, parseLines };
JS
cat > src/store.js <<'JS'
'use strict';

class Store {
  constructor() {
    this.records = [];
  }

  add(record) {
    this.records.push(record);
  }

  // Sum of cents for each name.
  totals() {
    const sums = {};
    for (const record of this.records) {
      sums[record.title] = (sums[record.title] ?? 0) + record.cents;
    }
    return sums;
  }
}

module.exports = { Store };
JS
cat > src/formatter.js <<'JS'
'use strict';

function formatCents(cents) {
  return (cents / 100).toFixed(2);
}

function formatRecord(record) {
  return `#${record.id} ${record.title} ${formatCents(record.cents)}`;
}

function formatReport(records) {
  return records.map(formatRecord).join('\n');
}

module.exports = { formatCents, formatRecord, formatReport };
JS
cat > test/ledger.test.js <<'JS'
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseLine, parseLines } = require('../src/parser');
const { formatCents, formatRecord, formatReport } = require('../src/formatter');
const { Store } = require('../src/store');

test('a record in the new export format is formatted with its name', () => {
  const record = parseLine('{"id":1,"name":"Rent","cents":120000}');
  assert.equal(formatRecord(record), '#1 Rent 1200.00');
});

test('an old record with a title is still formatted with its name', () => {
  const record = parseLine('{"id":2,"title":"Gas","cents":4550}');
  assert.equal(formatRecord(record), '#2 Gas 45.50');
});

test('totals add up records in the new export format by name', () => {
  const store = new Store();
  store.add(parseLine('{"id":1,"name":"Rent","cents":120000}'));
  store.add(parseLine('{"id":2,"name":"Rent","cents":30000}'));
  store.add(parseLine('{"id":3,"name":"Gas","cents":4550}'));
  assert.deepEqual(store.totals(), { Rent: 150000, Gas: 4550 });
});

test('totals merge old and new records that have the same name', () => {
  const store = new Store();
  store.add(parseLine('{"id":1,"title":"Rent","cents":120000}'));
  store.add(parseLine('{"id":2,"name":"Rent","cents":30000}'));
  assert.deepEqual(store.totals(), { Rent: 150000 });
});

test('parseLines skips blank lines and keeps the order', () => {
  const text = '{"id":2,"title":"Gas","cents":4550}\n\n{"id":3,"title":"Milk","cents":299}\n';
  assert.equal(formatReport(parseLines(text)), '#2 Gas 45.50\n#3 Milk 2.99');
});

test('formatCents prints negative amounts with two decimals', () => {
  assert.equal(formatCents(-250), '-2.50');
});
JS
git init -q
git add -A
git -c user.name=eval -c user.email=eval@example.invalid commit -q -m "Initial ledger app"

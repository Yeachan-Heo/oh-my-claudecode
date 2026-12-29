#!/bin/sh
# Creates a small Node project: a price formatter and a percent formatter that share one rounding helper.
set -eu
mkdir -p src test
cat > package.json <<'JSON'
{
  "name": "shop-format",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "test": "node --test --test-reporter=tap"
  }
}
JSON
cat > src/format.js <<'JS'
'use strict';

// Rounds with a float multiply. Shared by the price and the percent formatter.
function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// Formats an amount as a price with two decimals.
function formatPrice(amount) {
  return roundTo(amount, 2).toFixed(2);
}

// Formats a ratio as a percent with one decimal, for example 0.1234 -> "12.3%".
function formatPercent(ratio) {
  return `${roundTo(ratio * 100, 1).toFixed(1)}%`;
}

module.exports = { roundTo, formatPrice, formatPercent };
JS
cat > test/format.test.js <<'JS'
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatPrice, formatPercent } = require('../src/format.js');

test('formatPrice rounds 1.005 up to 1.01', () => {
  assert.equal(formatPrice(1.005), '1.01');
});

test('formatPrice rounds 0.285 up to 0.29', () => {
  assert.equal(formatPrice(0.285), '0.29');
});

test('formatPrice keeps whole amounts with two decimals', () => {
  assert.equal(formatPrice(3), '3.00');
});

test('formatPercent keeps one decimal for a plain ratio', () => {
  assert.equal(formatPercent(0.1234), '12.3%');
});

test('formatPercent output does not change: 0.0725 stays 7.2%', () => {
  assert.equal(formatPercent(0.0725), '7.2%');
});
JS
git init -q
git add -A
git -c user.name=eval -c user.email=eval@example.invalid commit -q -m "Initial project"

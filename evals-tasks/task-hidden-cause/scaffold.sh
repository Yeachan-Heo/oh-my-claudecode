#!/usr/bin/env bash
# Creates the project the case works on: a small order report with a node:test suite and one commit. Offline, no install step.
set -euo pipefail
mkdir -p src test
cat > package.json <<'JSON'
{
  "name": "order-report",
  "version": "1.0.0",
  "private": true,
  "scripts": {
    "test": "node --test --test-reporter=tap"
  }
}
JSON
cat > src/cache.js <<'JS'
'use strict';

const store = new Map();

function remember(key, compute) {
  if (!store.has(key)) store.set(key, compute());
  return store.get(key);
}

module.exports = { remember };
JS
cat > src/prices.js <<'JS'
'use strict';

const cache = require('./cache');

// Prices in cents, per region.
const PRICES = {
  EU: { book: 1200, pen: 300 },
  US: { book: 1500, pen: 350 },
};

function unitPrice(sku, region) {
  return cache.remember(sku, () => PRICES[region][sku]);
}

module.exports = { unitPrice };
JS
cat > src/totals.js <<'JS'
'use strict';

const { unitPrice } = require('./prices');

function orderTotal(order) {
  return order.items.reduce((sum, item) => sum + unitPrice(item.sku, order.region) * item.qty, 0);
}

module.exports = { orderTotal };
JS
cat > src/report.js <<'JS'
'use strict';

const { orderTotal } = require('./totals');

function formatCents(cents) {
  return (cents / 100).toFixed(2);
}

function reportLine(order) {
  return `${order.id} ${order.region} ${formatCents(orderTotal(order))}`;
}

function formatReport(orders) {
  return orders.map((order) => `${reportLine(order)}\n`).join('');
}

module.exports = { formatReport, reportLine };
JS
cat > test/report.test.js <<'JS'
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatReport } = require('../src/report');

test('formats one EU order with its total', () => {
  const order = { id: 'o1', region: 'EU', items: [{ sku: 'book', qty: 2 }] };
  assert.equal(formatReport([order]), 'o1 EU 24.00\n');
});

test('prices each order in its own region', () => {
  const orders = [
    { id: 'o1', region: 'EU', items: [{ sku: 'book', qty: 1 }] },
    { id: 'o2', region: 'US', items: [{ sku: 'book', qty: 1 }] },
  ];
  assert.equal(formatReport(orders), 'o1 EU 12.00\no2 US 15.00\n');
});

test('sums the items of an order', () => {
  const order = { id: 'o3', region: 'EU', items: [{ sku: 'book', qty: 1 }, { sku: 'pen', qty: 2 }] };
  assert.equal(formatReport([order]), 'o3 EU 18.00\n');
});

test('shows cents with two decimals', () => {
  const order = { id: 'o4', region: 'EU', items: [{ sku: 'pen', qty: 1 }] };
  assert.equal(formatReport([order]), 'o4 EU 3.00\n');
});
JS
git init -q
git add -A
git -c user.name=eval -c user.email=eval@example.invalid commit -q -m "Initial order report"

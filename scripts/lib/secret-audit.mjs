// Audit log of 1Password item decisions (OMC_ENABLE_TOOLS=secrets): one row per decision in the secret_audit table of audit.sqlite,
// next to store.json. A row holds the item name, the decision and a short reason. It never holds a value or a reference.

import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const AUDIT_FILE = 'audit.sqlite';
const REASON_MAX_CHARS = 200;
const BUSY_TIMEOUT_MS = 2000;

let Database = null;
let loadError = 'unknown error';
try {
  const loaded = require('better-sqlite3');
  const candidate = typeof loaded === 'function' ? loaded : loaded?.default;
  if (typeof candidate !== 'function') throw new Error('better-sqlite3 did not export a Database constructor');
  Database = candidate;
} catch (error) {
  loadError = error instanceof Error ? error.message : String(error);
}

export class AuditError extends Error {}

/** The audit file of a secrets directory. */
export function auditFile(dir) {
  return join(dir, AUDIT_FILE);
}

function openAudit(dir) {
  if (Database === null) throw new AuditError(`the audit log needs better-sqlite3: ${loadError}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = auditFile(dir);
  if (!existsSync(file)) {
    // Created 0600 before sqlite opens it. A concurrent hook that created it first is fine.
    try {
      closeSync(openSync(file, 'wx', 0o600));
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  const db = new Database(file);
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec('CREATE TABLE IF NOT EXISTS secret_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, name TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL)');
  return db;
}

/** Appends one decision for the item NAME. Throws when the row cannot be written, so the caller can refuse the use. */
export function recordAudit(dir, { name, decision, reason }, now = Date.now()) {
  const db = openAudit(dir);
  try {
    db.prepare('INSERT INTO secret_audit (ts, name, decision, reason) VALUES (?, ?, ?, ?)')
      .run(new Date(now).toISOString(), name, decision, String(reason).slice(0, REASON_MAX_CHARS));
  } finally {
    db.close();
  }
}

/** The most recent `limit` rows, oldest first. Empty when nothing has been recorded. */
export function readAudit(dir, { limit = 200 } = {}) {
  if (!existsSync(auditFile(dir))) return [];
  const db = openAudit(dir);
  try {
    return db
      .prepare('SELECT ts, name, decision, reason FROM (SELECT * FROM secret_audit ORDER BY id DESC LIMIT ?) ORDER BY id ASC')
      .all(limit);
  } finally {
    db.close();
  }
}

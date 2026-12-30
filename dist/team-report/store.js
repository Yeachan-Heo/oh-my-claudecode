/**
 * SQLite store for team reports (`~/.omc/team-reports/reports.sqlite`).
 * A report is written only after its collection succeeded, so a failed run
 * leaves the previous report in place. better-sqlite3 is loaded lazily: its
 * native binding may be missing, and that must not break the whole CLI.
 */
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
const nodeRequire = createRequire(import.meta.url);
function loadDatabaseConstructor() {
    try {
        const loaded = nodeRequire('better-sqlite3');
        if (typeof loaded !== 'function')
            throw new Error('module did not export a Database constructor');
        return loaded;
    }
    catch (error) {
        throw bindingError(error);
    }
}
function bindingError(error) {
    const detail = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return new Error(`team reports could not open better-sqlite3 (${detail}). If its native binding is missing, run \`npm rebuild better-sqlite3\` in the OMC plugin directory.`);
}
export class TeamReportStore {
    db;
    path;
    constructor(db, path) {
        this.db = db;
        this.path = path;
    }
    static open(path) {
        mkdirSync(dirname(path), { recursive: true });
        const Driver = loadDatabaseConstructor();
        let db;
        try {
            db = new Driver(path);
        }
        catch (error) {
            throw bindingError(error);
        }
        db.exec(`
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        period TEXT NOT NULL,
        start TEXT NOT NULL,
        end TEXT NOT NULL,
        json TEXT NOT NULL,
        summary TEXT,
        generated_at TEXT NOT NULL
      )
    `);
        return new TeamReportStore(db, path);
    }
    insert(data) {
        const result = this.db
            .prepare('INSERT INTO reports (period, start, end, json, summary, generated_at) VALUES (?, ?, ?, ?, NULL, ?)')
            .run(data.period, data.start, data.end, JSON.stringify(data), data.generatedAt);
        return Number(result.lastInsertRowid);
    }
    list() {
        const rows = this.db
            .prepare('SELECT id, period, start, end, generated_at AS generatedAt, summary IS NOT NULL AS hasSummary FROM reports ORDER BY id DESC')
            .all();
        return rows.map((row) => ({ ...row, hasSummary: row.hasSummary === 1 }));
    }
    get(id) {
        const row = this.db.prepare('SELECT id, json, summary FROM reports WHERE id = ?').get(id);
        if (!row)
            return undefined;
        return { id: row.id, data: JSON.parse(row.json), summary: row.summary };
    }
    /** Stores the model-written summary; returns false when the id does not exist. */
    setSummary(id, summary) {
        const result = this.db.prepare('UPDATE reports SET summary = ? WHERE id = ?').run(summary, id);
        return result.changes > 0;
    }
    close() {
        this.db.close();
    }
}

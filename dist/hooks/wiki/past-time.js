/**
 * Reads at an earlier record time or world time (OMC_WIKI_HISTORY=1).
 *
 * The record clock picks the version: the newest one recorded at or before knownAsOf.
 * The world clock then checks that version's valid_until and valid_from against asOf.
 * A revision number reads that stored version directly.
 */
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { getWikiDir, listPages, parseFrontmatter, readPage } from './storage.js';
import { HISTORY_DIR, filenameFromHistorySlug, readHistoryRows, readSnapshotBytes, recordedSince, sha256Hex, unsafePageFilename, } from './history.js';
/** True for an ISO date or date-time, the only time text the time arguments take. */
export function isTimeText(value) {
    return /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(value)
        && !Number.isNaN(Date.parse(value));
}
function snapshotPage(wikiDir, filename, revision) {
    const bytes = readSnapshotBytes(wikiDir, filename, revision);
    if (!bytes)
        throw new Error(`history file missing for revision ${revision} of ${filename}`);
    const parsed = parseFrontmatter(bytes.toString('utf-8'));
    if (!parsed)
        throw new Error(`history file unreadable for revision ${revision} of ${filename}`);
    return { filename, frontmatter: parsed.frontmatter, content: parsed.content };
}
/** Every version of a page, oldest first. The current version, when the page exists, is last. */
function loadVersions(root, filename) {
    const wikiDir = getWikiDir(root);
    const rows = readHistoryRows(wikiDir, filename);
    const versions = rows.map(row => {
        if (row.merged) {
            return {
                info: {
                    revision: row.merged.to,
                    recordedAt: row.recordedAt,
                    supersededAt: row.supersededAt,
                    current: false,
                    op: null,
                    requestId: null,
                    sha256: null,
                    folded: row.merged,
                },
                load: () => null,
            };
        }
        return {
            info: {
                revision: row.revision,
                recordedAt: row.recordedAt,
                supersededAt: row.supersededAt,
                current: false,
                op: row.op ?? null,
                requestId: row.requestId ?? null,
                sha256: row.sha256 ?? null,
                folded: null,
            },
            load: () => snapshotPage(wikiDir, filename, row.revision),
        };
    });
    const current = readPage(root, filename);
    if (current) {
        // The current version was recorded when the page was created or last updated, or when the last replaced version was superseded.
        const recordedAt = recordedSince(rows, current.frontmatter.created, current.frontmatter.updated);
        versions.push({
            info: {
                revision: current.frontmatter.revision ?? 1,
                recordedAt,
                supersededAt: null,
                current: true,
                op: null,
                requestId: null,
                sha256: sha256Hex(readFileSync(join(wikiDir, filename))),
                folded: null,
            },
            load: () => current,
        });
    }
    return versions;
}
/** Every history entry of a page, oldest first, for wiki_history. Empty when the page is unknown. */
export function listPageVersions(root, filename) {
    return loadVersions(root, filename).map(version => version.info);
}
function buildCoverage(knownAsOf, verdict, gaps, retainedFrom) {
    const gapText = gaps.length > 0 ? `gap ${gaps.join(', ')}` : 'no gap';
    return {
        known_as_of: knownAsOf,
        complete: gaps.length === 0,
        gaps: gaps.map(reason => ({ reason })),
        retained_from: retainedFrom,
        summary: `Read at ${knownAsOf}: ${verdict}; ${gapText}; history retained from ${retainedFrom ?? 'none'}.`,
    };
}
/**
 * Answer a read of one page. Returns null when the page is not in the wiki and has no history.
 * Only the value verdict carries the page; the others say why no text is returned.
 */
export function readPastPage(root, filename, options, keepWithdrawn = false) {
    const versions = loadVersions(root, filename);
    if (versions.length === 0)
        return null;
    const knownAsOf = options.knownAsOf ?? new Date().toISOString();
    const retainedFrom = versions.find(version => version.info.folded === null)?.info.recordedAt ?? null;
    const trimmed = versions.some(version => version.info.folded !== null);
    const finish = (verdict, version, page, gaps) => ({
        verdict,
        revision: version?.info.revision ?? null,
        page,
        coverage: buildCoverage(knownAsOf, verdict, gaps, retainedFrom),
    });
    let selected;
    if (options.revision !== undefined) {
        const revision = options.revision;
        selected = versions.find(version => version.info.folded === null && version.info.revision === revision);
        if (!selected) {
            const folded = versions.find(version => version.info.folded !== null && revision >= version.info.folded.from && revision <= version.info.folded.to);
            return folded ? finish('not_retained', folded, null, ['retention_window']) : finish('no_recorded_assertion', null, null, []);
        }
    }
    else if (options.knownAsOf !== undefined) {
        const at = Date.parse(options.knownAsOf);
        selected = versions.find(version => Date.parse(version.info.recordedAt) <= at
            && (version.info.supersededAt === null || at < Date.parse(version.info.supersededAt)));
        if (!selected) {
            return trimmed
                ? finish('not_retained', null, null, ['retention_window'])
                : finish('no_recorded_assertion', null, null, ['before_retained_history']);
        }
    }
    else {
        selected = versions.find(version => version.info.current);
        if (!selected)
            return null;
    }
    if (selected.info.folded !== null)
        return finish('not_retained', selected, null, ['retention_window']);
    const page = selected.load();
    if (!page)
        return null;
    if (page.frontmatter.lifecycle === 'withdrawn')
        return finish('withdrawn', selected, keepWithdrawn ? page : null, []);
    const asOf = options.asOf !== undefined ? Date.parse(options.asOf) : null;
    if (asOf !== null && page.frontmatter.valid_until && asOf >= Date.parse(page.frontmatter.valid_until)) {
        return finish('ended', selected, null, []);
    }
    if (asOf !== null && page.frontmatter.valid_from && asOf < Date.parse(page.frontmatter.valid_from)) {
        return finish('no_recorded_assertion', selected, null, []);
    }
    return finish('value', selected, page, []);
}
/**
 * Every page name in the wiki or with history, sorted. A page archived or withdrawn still counts. A name with path parts
 * has no history directory, so it is skipped: one such file must not fail a read of every page.
 */
export function allPageFilenames(root) {
    const names = new Set(listPages(root));
    const historyRoot = join(getWikiDir(root), HISTORY_DIR);
    if (existsSync(historyRoot)) {
        for (const slug of readdirSync(historyRoot))
            names.add(filenameFromHistorySlug(slug));
    }
    return [...names].filter(filename => !unsafePageFilename(filename)).sort();
}
/** The pages that answer a value verdict at the given times; with includeInactive, withdrawn ones too. */
export function pagesAt(root, options, includeInactive = false) {
    const pages = [];
    for (const filename of allPageFilenames(root)) {
        const read = readPastPage(root, filename, options, includeInactive);
        if ((read?.verdict === 'value' || read?.verdict === 'withdrawn') && read.page)
            pages.push(read.page);
    }
    return pages;
}
/** The pages whose text at these times the history no longer keeps: a search or a list cannot read them. */
export function notRetainedAt(root, options) {
    return allPageFilenames(root).filter(filename => readPastPage(root, filename, options)?.verdict === 'not_retained');
}
/** The stored versions of a page, newest first, as wiki_history and `omc memory history` print them. */
export function formatPageHistory(filename, versions) {
    const lines = [...versions].reverse().map(version => {
        if (version.folded) {
            return `- revisions ${version.folded.from}-${version.folded.to} folded out of the history: recorded ${version.recordedAt}, replaced ${version.supersededAt}`;
        }
        if (version.current) {
            return `- revision ${version.revision} (current) recorded ${version.recordedAt}, sha256 ${version.sha256}`;
        }
        const request = version.requestId ? ` (request ${version.requestId})` : '';
        return `- revision ${version.revision} recorded ${version.recordedAt}, replaced ${version.supersededAt} by ${version.op}${request}, sha256 ${version.sha256}`;
    });
    return `## History of ${filename}\n${lines.join('\n')}`;
}

/**
 * Reads over claims (OMC_WIKI_CLAIMS=1): the view of one claim with the state of its evidence, the search modes of
 * wiki_claims, and the timeline on the claim dates (wiki_timeline). None of them write.
 */
import { listLiveClaims, readClaim } from './claims.js';
import { evidenceState, readEvidence } from './wiki-evidence.js';
import { tokenize } from './query.js';
import { readPage } from './storage.js';
/** One claim with the state of its evidence. Null when the claim does not exist. */
export function claimView(root, id) {
    const claim = readClaim(root, id);
    if (!claim)
        return null;
    const fm = claim.frontmatter;
    return {
        id: fm.id,
        subject: fm.subject,
        claim_kind: fm.claim_kind,
        lifecycle: fm.lifecycle,
        revision: fm.revision,
        text: claim.text,
        evidence: fm.evidence.map(evidenceId => {
            const descriptor = readEvidence(root, evidenceId);
            return { id: evidenceId, state: descriptor ? evidenceState(root, descriptor).state : 'missing' };
        }),
    };
}
/** The words of an evidence record that a source search looks at, lowercased. */
function evidenceWords(root, claim) {
    return claim.frontmatter.evidence
        .map(id => readEvidence(root, id))
        .flatMap(descriptor => (descriptor ? [descriptor.path, descriptor.ref, descriptor.quote, descriptor.attribution] : []))
        .filter((part) => part !== undefined)
        .join(' ')
        .toLowerCase();
}
/** False for an empty word list: a query the tokenizer reads as no words (empty, punctuation, or an unsupported script) matches nothing. */
function hasEveryWord(haystack, words) {
    return words.length > 0 && words.every(word => haystack.includes(word));
}
/**
 * Search the active claims.
 * - raw-claim: every query word is in the statement
 * - source-evidence: every query word is in the path, reference, quote or attribution of its evidence
 * - find-person: the query is in the attribution, and the subject page is tagged person
 * - route-question: like raw-claim, but only the subjects with their hit counts are returned
 * - auto: raw-claim or source-evidence
 */
export function searchClaims(root, query, mode) {
    const words = tokenize(query);
    const needle = query.trim().toLowerCase();
    const tagged = new Map();
    const isPerson = (subject) => {
        if (!tagged.has(subject))
            tagged.set(subject, readPage(root, subject)?.frontmatter.tags.includes('person') ?? false);
        return tagged.get(subject) === true;
    };
    const matches = (claim) => {
        const statement = claim.text.toLowerCase();
        switch (mode) {
            case 'raw-claim':
            case 'route-question':
                return hasEveryWord(statement, words);
            case 'source-evidence':
                return hasEveryWord(evidenceWords(root, claim), words);
            case 'find-person':
                return needle !== '' && (claim.frontmatter.attribution ?? '').toLowerCase().includes(needle) && isPerson(claim.frontmatter.subject);
            case 'auto':
                return hasEveryWord(statement, words) || hasEveryWord(evidenceWords(root, claim), words);
        }
    };
    // A confirmation repeats the claim it reaffirms, so it is not a hit of its own. Its evidence and attribution still count
    // for that claim: a claim is a hit when it or one of its live confirmations matches.
    const live = listLiveClaims(root);
    const confirmations = new Map();
    for (const claim of live) {
        const target = claim.frontmatter.annotates;
        if (claim.frontmatter.relation !== 'reaffirms' || target === undefined)
            continue;
        confirmations.set(target, [...(confirmations.get(target) ?? []), claim]);
    }
    const matched = live.filter(claim => claim.frontmatter.relation !== 'reaffirms' &&
        (matches(claim) || (confirmations.get(claim.frontmatter.id) ?? []).some(matches)));
    if (mode === 'route-question') {
        const counts = new Map();
        for (const claim of matched)
            counts.set(claim.frontmatter.subject, (counts.get(claim.frontmatter.subject) ?? 0) + 1);
        const subjects = [...counts]
            .map(([subject, hits]) => ({ subject, hits }))
            .sort((a, b) => b.hits - a.hits || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0));
        return { mode, claims: [], subjects };
    }
    const claims = matched.map(claim => ({
        matchedClaimId: claim.frontmatter.id,
        subject: claim.frontmatter.subject,
        text: claim.text,
        // The evidence of the claim and of its confirmations that match the query.
        evidenceSourceIds: [...new Set([
                ...claim.frontmatter.evidence,
                ...(confirmations.get(claim.frontmatter.id) ?? []).filter(matches).flatMap(confirmation => confirmation.frontmatter.evidence),
            ])],
    }));
    return { mode, claims, subjects: [] };
}
/**
 * The active claims whose date in `field` falls in the range. Each claim's date is the first ten characters of
 * its value, so the axis is calendar days. A claim with no value in the field is not on the timeline.
 */
export function claimTimeline(root, options) {
    const rows = listLiveClaims(root)
        .filter(claim => claim.frontmatter.relation !== 'reaffirms')
        .flatMap(claim => {
        const value = claim.frontmatter[options.field];
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value))
            return [];
        const date = value.slice(0, 10);
        if (options.from !== undefined && date < options.from)
            return [];
        if (options.to !== undefined && date > options.to)
            return [];
        const first = claim.frontmatter.evidence[0];
        const descriptor = first === undefined ? undefined : readEvidence(root, first);
        const source = options.groupBy === 'source' ? descriptor?.path ?? descriptor?.ref ?? 'none' : undefined;
        return [{ claimId: claim.frontmatter.id, date, text: claim.text, source }];
    })
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.claimId < b.claimId ? -1 : 1));
    const groups = new Map();
    for (const row of rows) {
        const key = options.groupBy === 'source' ? row.source ?? 'none' : options.mode === 'day' ? row.date : 'all';
        groups.set(key, [...(groups.get(key) ?? []), { claimId: row.claimId, date: row.date, text: row.text }]);
    }
    const ordered = options.mode === 'day' && options.groupBy !== 'source'
        ? [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        : [...groups];
    return {
        field: options.field,
        mode: options.mode,
        groups: ordered.map(([key, groupRows]) => ({ key, rows: groupRows })),
    };
}

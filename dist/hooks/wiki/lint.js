/**
 * Wiki Lint
 *
 * Health checks for the wiki knowledge base.
 * Detects orphan pages, stale content, broken cross-references,
 * oversized pages, and structural contradictions.
 */
import { DEFAULT_WIKI_CONFIG, } from './types.js';
import { readAllPages, appendLog, isActivePage, resolveStoredLinks, } from './storage.js';
import { readGraphSchema, readOntologyRelationTypes } from './relations.js';
import { claimsEnabled } from './claims.js';
import { detectClaimIssues } from './claim-lint.js';
import { utilityEnabled } from '../../lib/memory-utility/observations.js';
import { utilityEffects } from '../../lib/memory-utility/projection.js';
import { resolveMemoryUtilityRoot } from '../project-memory/root.js';
import { historyEnabled } from './history.js';
/**
 * Run health checks on the wiki.
 *
 * Checks performed:
 * 1. Orphan pages — no incoming [[links]] from other pages
 * 2. Stale pages — not updated in `staleDays` days
 * 3. Broken cross-references — [[links]] to non-existent pages
 * 4. Low confidence — pages marked as `confidence: low`
 * 5. Oversized — content exceeds `maxPageSize` bytes
 * 6. Structural contradictions — same topic with conflicting confidence/category
 *
 * @param root - Project root directory
 * @param config - Wiki configuration (uses defaults if not provided)
 * @returns Lint report with issues and stats
 */
export function lintWiki(root, config = DEFAULT_WIKI_CONFIG) {
    const pages = readAllPages(root);
    const issues = [];
    const pagesByFilename = new Map(pages.map(p => [p.filename, p]));
    const linksByFilename = new Map(pages.map(p => [p.filename, resolveStoredLinks(p, filename => pagesByFilename.get(filename))]));
    // Build incoming link map
    const incomingLinks = new Map();
    for (const page of pages) {
        for (const link of linksByFilename.get(page.filename)) {
            if (!incomingLinks.has(link))
                incomingLinks.set(link, new Set());
            incomingLinks.get(link).add(page.filename);
        }
    }
    const now = Date.now();
    const staleThresholdMs = config.staleDays * 24 * 60 * 60 * 1000;
    for (const page of pages) {
        // 1. Orphan detection — no incoming links from other pages
        if (!incomingLinks.has(page.filename) || incomingLinks.get(page.filename).size === 0) {
            issues.push({
                page: page.filename,
                severity: 'info',
                type: 'orphan',
                message: `No other pages link to "${page.frontmatter.title}"`,
            });
        }
        // 2. Stale detection — not updated recently
        const updatedAt = new Date(page.frontmatter.updated).getTime();
        if (now - updatedAt > staleThresholdMs) {
            const daysSince = Math.floor((now - updatedAt) / (24 * 60 * 60 * 1000));
            issues.push({
                page: page.filename,
                severity: 'warning',
                type: 'stale',
                message: `"${page.frontmatter.title}" not updated in ${daysSince} days`,
            });
        }
        // 3. Broken cross-references — links to non-existent pages
        for (const link of linksByFilename.get(page.filename)) {
            if (!pagesByFilename.has(link)) {
                issues.push({
                    page: page.filename,
                    severity: 'error',
                    type: 'broken-ref',
                    message: `Broken link to "${link}" from "${page.frontmatter.title}"`,
                });
            }
        }
        // 4. Low confidence
        if (page.frontmatter.confidence === 'low') {
            issues.push({
                page: page.filename,
                severity: 'info',
                type: 'low-confidence',
                message: `"${page.frontmatter.title}" has low confidence — consider verifying or removing`,
            });
        }
        // Lifecycle (OMC_WIKI_HISTORY=1): a link to a superseded page names the page that replaced it
        for (const link of historyEnabled() ? linksByFilename.get(page.filename) : []) {
            const target = pagesByFilename.get(link);
            if (target?.frontmatter.lifecycle !== 'superseded')
                continue;
            issues.push({
                page: page.filename,
                severity: 'warning',
                type: 'superseded-link',
                message: `Links to "${target.frontmatter.title}", which is superseded; use "${target.frontmatter.superseded_by ?? 'its replacement'}"`,
            });
        }
        // Lifecycle: an active page whose stated validity has ended
        const validUntil = page.frontmatter.valid_until ? Date.parse(page.frontmatter.valid_until) : Number.NaN;
        if (historyEnabled() && isActivePage(page) && !Number.isNaN(validUntil) && validUntil <= now) {
            issues.push({
                page: page.filename,
                severity: 'warning',
                type: 'validity-expired',
                message: `"${page.frontmatter.title}" held until ${page.frontmatter.valid_until} and is still active`,
            });
        }
        // 5. Oversized pages
        const contentSize = Buffer.byteLength(page.content, 'utf-8');
        if (contentSize > config.maxPageSize) {
            const sizeKB = (contentSize / 1024).toFixed(1);
            issues.push({
                page: page.filename,
                severity: 'warning',
                type: 'oversized',
                message: `"${page.frontmatter.title}" is ${sizeKB}KB — consider splitting into smaller pages`,
            });
        }
    }
    // 6. Structural contradictions — same slug prefix with conflicting metadata
    detectStructuralContradictions(pages, issues);
    // 7. Graph checks — only in graph mode (OMC_WIKI_GRAPH=1 and a Relations section)
    const graphSchema = readGraphSchema(root);
    if (graphSchema)
        detectGraphIssues(root, graphSchema, pages, pagesByFilename, issues);
    // 8. Claim checks — only with OMC_WIKI_CLAIMS=1
    if (claimsEnabled())
        detectClaimIssues(root, issues, now);
    // 9. Utility checks — only with OMC_MEMORY_UTILITY=1: an attenuated page is reported, never removed
    if (utilityEnabled())
        detectUtilityIssues(root, pages, issues);
    // Build stats
    const stats = {
        totalPages: pages.length,
        orphanCount: issues.filter(i => i.type === 'orphan').length,
        staleCount: issues.filter(i => i.type === 'stale').length,
        brokenRefCount: issues.filter(i => i.type === 'broken-ref').length,
        lowConfidenceCount: issues.filter(i => i.type === 'low-confidence').length,
        oversizedCount: issues.filter(i => i.type === 'oversized').length,
        contradictionCount: issues.filter(i => i.type === 'structural-contradiction').length,
        claimContradictionCount: issues.filter(i => i.type === 'claim-contradiction').length,
    };
    // Log the lint operation
    appendLog(root, {
        timestamp: new Date().toISOString(),
        operation: 'lint',
        pagesAffected: [...new Set(issues.map(i => i.page))],
        summary: `Lint: ${issues.length} issues (${stats.orphanCount} orphan, ${stats.staleCount} stale, ${stats.brokenRefCount} broken, ${stats.contradictionCount} contradictions)`,
    });
    return { issues, stats };
}
/** low-utility: a page the owner's verdict attenuated. It is kept out of automatic recall; a page that no longer exists is not reported. */
function detectUtilityIssues(root, pages, issues) {
    const filenames = new Set(pages.map(page => page.filename));
    for (const [id, effect] of utilityEffects(resolveMemoryUtilityRoot(root))) {
        if (!effect.attenuated || !id.startsWith('wiki:') || !filenames.has(`${id.slice('wiki:'.length)}.md`))
            continue;
        issues.push({
            page: `${id.slice('wiki:'.length)}.md`,
            severity: 'warning',
            type: 'low-utility',
            message: "The owner's verdict counts it as harmful, so it is not recalled automatically (not deleted)",
        });
    }
}
/**
 * Graph checks for typed relations:
 * - relation-invalid: relation type outside the schema, tags that break its domain or range,
 *   a missing target, or missing evidence or source
 * - relation-dead: the evidence quote is no longer in the subject page
 * - alias-shared: two or more pages with the same alias (merge candidates; never merged automatically)
 * - relation-vocab-drift: ontology.json relation_types differs from the SCHEMA.md table
 */
function detectGraphIssues(root, schema, pages, pagesByFilename, issues) {
    for (const page of pages) {
        for (const relation of page.frontmatter.relations ?? []) {
            const type = schema.relations.find(r => r.rel === relation.rel);
            const target = pagesByFilename.get(relation.to);
            let problem = null;
            if (!type)
                problem = `relation type not in schema: ${relation.rel}`;
            else if (!page.frontmatter.tags.includes(type.from))
                problem = `domain: "${page.frontmatter.title}" lacks tag ${type.from}`;
            else if (!target)
                problem = `target page not found: ${relation.to}`;
            else if (!target.frontmatter.tags.includes(type.to))
                problem = `range: "${target.frontmatter.title}" lacks tag ${type.to}`;
            else if (!relation.evidence || !relation.source)
                problem = 'missing evidence or source';
            if (problem) {
                issues.push({
                    page: page.filename,
                    severity: 'error',
                    type: 'relation-invalid',
                    message: `${relation.rel} -> ${relation.to}: ${problem}`,
                });
            }
            else if (!page.content.includes(relation.evidence)) {
                issues.push({
                    page: page.filename,
                    severity: 'warning',
                    type: 'relation-dead',
                    message: `${relation.rel} -> ${relation.to}: evidence is no longer in "${page.frontmatter.title}"`,
                });
            }
        }
    }
    const pagesByAlias = new Map();
    for (const page of pages) {
        for (const alias of page.frontmatter.aliases ?? []) {
            const key = alias.toLowerCase();
            pagesByAlias.set(key, [...(pagesByAlias.get(key) ?? []), page]);
        }
    }
    for (const [alias, group] of pagesByAlias) {
        const distinct = [...new Set(group.map(p => p.filename))];
        if (distinct.length < 2)
            continue;
        issues.push({
            page: distinct[0],
            severity: 'warning',
            type: 'alias-shared',
            message: `Alias "${alias}" is on ${distinct.join(', ')}; merge candidate, not merged automatically`,
        });
    }
    const ontologyTypes = readOntologyRelationTypes(root);
    if (ontologyTypes) {
        const tableTypes = schema.relations.map(r => r.rel);
        const onlyInOntology = ontologyTypes.filter(t => !tableTypes.includes(t));
        const onlyInTable = tableTypes.filter(t => !ontologyTypes.includes(t));
        if (onlyInOntology.length > 0 || onlyInTable.length > 0) {
            issues.push({
                page: 'SCHEMA.md',
                severity: 'warning',
                type: 'relation-vocab-drift',
                message: `ontology.json relation_types differ from the SCHEMA.md table: ${[
                    ...onlyInOntology.map(t => `only in ontology.json: ${t}`),
                    ...onlyInTable.map(t => `only in SCHEMA.md: ${t}`),
                ].join('; ')}`,
            });
        }
    }
}
/**
 * Detect structural contradictions:
 * - Pages with overlapping tags but different categories
 * - Pages with same slug prefix but different confidence levels
 *
 * NOTE: Semantic contradiction detection requires LLM integration (v2).
 */
function detectStructuralContradictions(pages, issues) {
    // Group by slug prefix (first segment before first hyphen-separated word boundary)
    const slugGroups = new Map();
    for (const page of pages) {
        const prefix = page.filename.replace(/\.md$/, '').split('-').slice(0, 2).join('-');
        if (!slugGroups.has(prefix))
            slugGroups.set(prefix, []);
        slugGroups.get(prefix).push(page);
    }
    for (const [_prefix, group] of slugGroups) {
        if (group.length < 2)
            continue;
        // Check for conflicting confidence on same topic
        const confidences = new Set(group.map(p => p.frontmatter.confidence));
        if (confidences.size > 1 && confidences.has('high') && confidences.has('low')) {
            const titles = group.map(p => `"${p.frontmatter.title}"`).join(', ');
            issues.push({
                page: group[0].filename,
                severity: 'warning',
                type: 'structural-contradiction',
                message: `Conflicting confidence levels for related pages: ${titles}`,
            });
        }
        // Check for overlapping tags with different categories
        const tagCategoryPairs = new Map();
        for (const page of group) {
            for (const tag of page.frontmatter.tags) {
                if (!tagCategoryPairs.has(tag))
                    tagCategoryPairs.set(tag, new Set());
                tagCategoryPairs.get(tag).add(page.frontmatter.category);
            }
        }
        for (const [tag, categories] of tagCategoryPairs) {
            if (categories.size > 1) {
                issues.push({
                    page: group[0].filename,
                    severity: 'info',
                    type: 'structural-contradiction',
                    message: `Tag "${tag}" appears in pages with different categories: ${[...categories].join(', ')}`,
                });
                break; // One contradiction per group is enough
            }
        }
    }
}

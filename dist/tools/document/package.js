/**
 * The parts of a document package, read from its zip through the archive reader of archive-reader.ts. The reader checks
 * the entry count and the declared sizes; this module adds a limit on the parts of one document and parses each part.
 */
import { MAX_ENTRY_BYTES } from '../archive-reader.js';
import { descendants, elements, MAX_DOCUMENT_ELEMENTS, malformedXml, parseXml, } from './xml.js';
/** The parts read from one package, in total, before the read is refused. */
const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/**
 * A loader for the parts of one package. Every read of one document shares the total limit and the element budget of
 * `elementLimit` elements in all.
 */
export function partLoader(archive, elementLimit = MAX_DOCUMENT_ELEMENTS) {
    let total = 0;
    const budget = { remaining: elementLimit };
    return async (name) => {
        const entry = archive.entries.get(name);
        if (!entry)
            return undefined;
        if (entry.size > MAX_ENTRY_BYTES) {
            throw new Error(`entry too large: ${name} declares ${entry.size} bytes (limit ${MAX_ENTRY_BYTES})`);
        }
        total += entry.size;
        if (total > MAX_DOCUMENT_BYTES) {
            throw new Error(`document too large: its parts exceed ${MAX_DOCUMENT_BYTES} bytes`);
        }
        const root = elements(parseXml(Buffer.from(await entry.read()).toString('utf8'), name, budget))[0];
        if (!root)
            throw malformedXml(name);
        return root;
    };
}
/** A part that must exist: the error names the package kind. */
export async function requirePart(load, name, kind) {
    const part = await load(name);
    if (!part)
        throw new Error(`Not a ${kind} file: ${name} is missing`);
    return part;
}
/** The relationships of a part, read from its _rels part. A part without one has none. External targets are left out. */
export async function relationshipsOf(load, source) {
    const slash = source.lastIndexOf('/');
    const rels = await load(`${source.slice(0, slash + 1)}_rels/${source.slice(slash + 1)}.rels`);
    if (!rels)
        return [];
    return descendants(rels, 'Relationship')
        .filter((rel) => rel.attrs.get('TargetMode') !== 'External')
        .map((rel) => ({
        id: rel.attrs.get('Id') ?? '',
        type: rel.attrs.get('Type') ?? '',
        part: resolvePart(source, rel.attrs.get('Target') ?? ''),
    }));
}
/**
 * The part a relationship target names, relative to the part that holds the relationship. A target that climbs above
 * the package root names no part, and the empty name is then reported as missing.
 */
export function resolvePart(source, target) {
    if (target.startsWith('/'))
        return target.slice(1);
    const segments = [];
    for (const segment of `${source.slice(0, source.lastIndexOf('/') + 1)}${target}`.split('/')) {
        if (segment === '' || segment === '.')
            continue;
        if (segment !== '..') {
            segments.push(segment);
        }
        else if (segments.length === 0) {
            return '';
        }
        else {
            segments.pop();
        }
    }
    return segments.join('/');
}

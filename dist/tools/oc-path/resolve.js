import { isOrdinalSeg, isPositionalSeg, parseOrdinalSeg, resolvePositionalSeg, unquoteSeg, } from "./oc-path.js";
/**
 * The first element whose key is `key`, found through an index built once per list: a find resolves every match again,
 * and a list of many sections or items would otherwise be searched once per match.
 */
const firstByIndex = new WeakMap();
function firstBy(list, keyOf, key) {
    let index = firstByIndex.get(list);
    if (index === undefined) {
        const built = new Map();
        for (const item of list) {
            const itemKey = keyOf(item);
            if (!built.has(itemKey)) {
                built.set(itemKey, item);
            }
        }
        firstByIndex.set(list, built);
        index = built;
    }
    return index.get(key);
}
export function resolveMdOcPath(ast, path) {
    if (path.section === "[frontmatter]") {
        if (path.item !== undefined && path.field !== undefined) {
            return null;
        }
        const key = path.item ?? path.field;
        if (key === undefined) {
            return null;
        }
        const entry = firstBy(ast.frontmatter, (e) => e.key, unquoteSeg(key));
        if (entry === undefined) {
            return null;
        }
        return { kind: "frontmatter", node: entry };
    }
    if (path.section === undefined) {
        return { kind: "root", node: ast };
    }
    const block = findMdBlock(ast, path.section);
    if (block === undefined) {
        return null;
    }
    if (path.item === undefined) {
        return { kind: "block", node: block };
    }
    let item;
    if (isOrdinalSeg(path.item)) {
        const n = parseOrdinalSeg(path.item);
        if (n === null || n < 0 || n >= block.items.length) {
            return null;
        }
        item = block.items[n];
    }
    else if (isPositionalSeg(path.item)) {
        const concrete = resolvePositionalSeg(path.item, {
            indexable: true,
            size: block.items.length,
        });
        if (concrete === null) {
            return null;
        }
        item = block.items[Number(concrete)];
    }
    else {
        item = firstBy(block.items, (i) => i.slug, unquoteSeg(path.item).toLowerCase());
    }
    if (item === undefined) {
        return null;
    }
    if (path.field === undefined) {
        return { kind: "item", node: item, block };
    }
    if (item.kv === undefined) {
        return null;
    }
    if (item.kv.key.toLowerCase() !== unquoteSeg(path.field).toLowerCase()) {
        return null;
    }
    return { kind: "item-field", node: item, value: item.kv.value };
}
/** A section is addressed by its slug, or by `#N` (its position) when several sections share a slug. */
function findMdBlock(ast, section) {
    if (isOrdinalSeg(section)) {
        const n = parseOrdinalSeg(section);
        return n === null ? undefined : ast.blocks.at(n);
    }
    const slug = unquoteSeg(section).toLowerCase();
    return firstBy(ast.blocks, (b) => b.slug, slug);
}

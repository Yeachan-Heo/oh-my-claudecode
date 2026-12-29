/** Ported from openclaw extensions/oc-path/src/oc-path/yaml/parse.ts (MIT License). */
import { isScalar, LineCounter, parseDocument, visit } from "yaml";
export function parseYaml(raw) {
    // The library checks every key of a map against all earlier keys of that map: n keys cost n(n-1)/2 comparisons.
    // Parse without that check first. A document is parsed again with the library default when it has any error or some
    // map may repeat a key. A tag such as !!pairs or !!omap can replace a map that holds a repeated key with its first pair
    // and report only the tag error, so the unchecked tree may no longer contain the repeated key.
    const lineCounter = new LineCounter();
    const unchecked = parseDocument(raw, {
        keepSourceTokens: true,
        prettyErrors: false,
        lineCounter,
        uniqueKeys: false,
    });
    if (unchecked.errors.length === 0 && !mayRepeatMapKey(unchecked)) {
        return { kind: "yaml", raw, doc: unchecked, lineCounter };
    }
    const checkedLineCounter = new LineCounter();
    const doc = parseDocument(raw, {
        keepSourceTokens: true,
        prettyErrors: false,
        lineCounter: checkedLineCounter,
    });
    return { kind: "yaml", raw, doc, lineCounter: checkedLineCounter };
}
/**
 * True when some map has two scalar keys with the same value. The check uses Set equality, which is wider than the
 * library's `===` only for NaN keys; a wider answer costs one more parse and never skips a repeated key.
 */
function mayRepeatMapKey(doc) {
    let repeated = false;
    visit(doc, {
        Map(_, map) {
            const keys = new Set();
            for (const { key } of map.items) {
                if (!isScalar(key)) {
                    continue;
                }
                if (keys.has(key.value)) {
                    repeated = true;
                    return visit.BREAK;
                }
                keys.add(key.value);
            }
            return undefined;
        },
    });
    return repeated;
}

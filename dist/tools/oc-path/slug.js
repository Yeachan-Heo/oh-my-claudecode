/** Ported from openclaw extensions/oc-path/src/oc-path/slug.ts (MIT License). */
const NON_SLUG_CHARS = /[^a-z0-9-]+/g;
const COLLAPSE_HYPHENS = /-+/g;
const TRIM_HYPHENS = /^-+|-+$/g;
export function slugify(text) {
    return text
        .toLowerCase()
        .replace(NON_SLUG_CHARS, "-")
        .replace(COLLAPSE_HYPHENS, "-")
        .replace(TRIM_HYPHENS, "");
}

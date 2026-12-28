/** Ported from openclaw extensions/oc-path/src/oc-path/resolve.ts (MIT License). */
import type { AstBlock, AstItem, MdAst } from "./ast.js";
import type { OcPath } from "./oc-path.js";
export declare function resolveMdOcPath(ast: MdAst, path: OcPath): {
    readonly kind: "frontmatter";
    readonly node: import("./ast.js").FrontmatterEntry;
    readonly block?: undefined;
    readonly value?: undefined;
} | {
    readonly kind: "root";
    readonly node: MdAst;
    readonly block?: undefined;
    readonly value?: undefined;
} | {
    readonly kind: "block";
    readonly node: AstBlock;
    readonly block?: undefined;
    readonly value?: undefined;
} | {
    readonly kind: "item";
    readonly node: AstItem;
    readonly block: AstBlock;
    readonly value?: undefined;
} | {
    readonly kind: "item-field";
    readonly node: AstItem;
    readonly value: string;
    readonly block?: undefined;
} | null;

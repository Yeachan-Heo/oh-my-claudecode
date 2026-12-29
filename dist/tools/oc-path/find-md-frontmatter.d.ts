import type { MdAst } from "./ast.js";
import type { SlotSub, WalkContext } from "./find-types.js";
export declare function walkMdFrontmatter(ast: MdAst, subs: readonly SlotSub[], i: number, context: WalkContext): void;

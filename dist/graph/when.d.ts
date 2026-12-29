/**
 * `when` conditions on graph nodes (OMC_GRAPH_WHEN=1).
 *
 * A condition is a 0/1 expression over product facts `products.<nodeId>.<field>`,
 * where field is `hasEvidence`, `hasSummary` or `hasRoute`. Operators: `==`, `!=`,
 * `&&`, `||`, `!`, parentheses, and the literals `0` and `1`. A node runs when its
 * condition is `1` and is skipped when it is `0`. A fact that cannot be read is
 * `unavailable`, which stays unknown through the operators unless a decided
 * operand settles the result (a `0` in `&&`, a `1` in `||`). The named node must be
 * a strict ancestor of the node that carries the condition (descriptor validation).
 *
 * Grammar (lowest precedence first):
 *   or    := and ("||" and)*
 *   and   := cmp ("&&" cmp)*
 *   cmp   := unary (("==" | "!=") unary)?
 *   unary := "!" unary | atom
 *   atom  := product | "0" | "1" | "(" or ")"
 */
/** Longest accepted `when` text, in characters. */
export declare const WHEN_MAX_LENGTH = 512;
/** Output summary of a node that a `when` condition skipped. */
export declare const WHEN_SKIP_SUMMARY = "skipped: when=0";
export type ProductField = "hasEvidence" | "hasSummary" | "hasRoute";
/** A condition value: a decided 0 or 1, or unknown. */
export type WhenValue = 0 | 1 | "unavailable";
/** Reads one product fact; the runner backs it with the run journal. */
export type ProductLookup = (nodeId: string, field: ProductField) => WhenValue;
export type WhenExpression = {
    readonly kind: "literal";
    readonly value: 0 | 1;
} | {
    readonly kind: "product";
    readonly nodeId: string;
    readonly field: ProductField;
} | {
    readonly kind: "not";
    readonly operand: WhenExpression;
} | {
    readonly kind: "and";
    readonly left: WhenExpression;
    readonly right: WhenExpression;
} | {
    readonly kind: "or";
    readonly left: WhenExpression;
    readonly right: WhenExpression;
} | {
    readonly kind: "equals";
    readonly left: WhenExpression;
    readonly right: WhenExpression;
} | {
    readonly kind: "notEquals";
    readonly left: WhenExpression;
    readonly right: WhenExpression;
};
/**
 * Parses a `when` text. Throws `Error` ("an invalid when condition: ...") when the
 * text is empty, longer than WHEN_MAX_LENGTH, or not in the grammar above.
 */
export declare function parseWhenExpression(text: string): WhenExpression;
/** Every node id the expression reads a product of, in source order. */
export declare function productNodeIds(expression: WhenExpression): string[];
/**
 * Evaluates an expression. `lookup` runs only for product atoms, so a condition
 * without products reads no state. Unknown (`unavailable`) propagates; a `0`
 * operand of `&&` and a `1` operand of `||` decide the result regardless.
 */
export declare function evaluateWhen(expression: WhenExpression, lookup: ProductLookup): WhenValue;

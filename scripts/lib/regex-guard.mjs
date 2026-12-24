/**
 * Refuses a regular expression with a quantified group that holds a quantifier, such as `(a+)+` or `(\s+\w+)*`. The hooks and
 * the MCP server run a user regex synchronously with no time limit, and one long line can make such a pattern backtrack for
 * minutes. The check is a heuristic for the common shape: it does not prove that another pattern is fast.
 */

const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

/** Throws when `source` (the text of a regular expression) has a quantified group that holds a quantifier. */
export function assertNoNestedQuantifier(source) {
  if (NESTED_QUANTIFIER.test(source)) {
    throw new Error(`regex has a nested quantifier (such as (a+)+), which can backtrack without a bound: ${source}`);
  }
}

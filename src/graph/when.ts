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
export const WHEN_MAX_LENGTH = 512;

/** Output summary of a node that a `when` condition skipped. */
export const WHEN_SKIP_SUMMARY = "skipped: when=0";

export type ProductField = "hasEvidence" | "hasSummary" | "hasRoute";

/** A condition value: a decided 0 or 1, or unknown. */
export type WhenValue = 0 | 1 | "unavailable";

/** Reads one product fact; the runner backs it with the run journal. */
export type ProductLookup = (nodeId: string, field: ProductField) => WhenValue;

export type WhenExpression =
  | { readonly kind: "literal"; readonly value: 0 | 1 }
  | {
      readonly kind: "product";
      readonly nodeId: string;
      readonly field: ProductField;
    }
  | { readonly kind: "not"; readonly operand: WhenExpression }
  | { readonly kind: "and"; readonly left: WhenExpression; readonly right: WhenExpression }
  | { readonly kind: "or"; readonly left: WhenExpression; readonly right: WhenExpression }
  | { readonly kind: "equals"; readonly left: WhenExpression; readonly right: WhenExpression }
  | { readonly kind: "notEquals"; readonly left: WhenExpression; readonly right: WhenExpression };

const PRODUCT_FIELDS: ReadonlySet<string> = new Set<string>([
  "hasEvidence",
  "hasSummary",
  "hasRoute",
]);

const WORD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*/;

type OperatorText = "(" | ")" | "!" | "&&" | "||" | "==" | "!=";

/** Longer operators first: "!=" must match before "!". */
const OPERATORS: readonly OperatorText[] = ["&&", "||", "==", "!=", "(", ")", "!"];

type Token =
  | { readonly kind: "op"; readonly text: OperatorText }
  | { readonly kind: "word"; readonly text: string };

function invalid(message: string): Error {
  return new Error(`an invalid when condition: ${message}`);
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  while (position < text.length) {
    const rest = text.slice(position);
    const char = rest.charAt(0);
    if (/\s/.test(char)) {
      position += 1;
      continue;
    }
    const operator = OPERATORS.find((op) => rest.startsWith(op));
    if (operator !== undefined) {
      tokens.push({ kind: "op", text: operator });
      position += operator.length;
      continue;
    }
    const word = WORD_PATTERN.exec(rest);
    if (word === null) {
      throw invalid(`unexpected character "${char}"`);
    }
    tokens.push({ kind: "word", text: word[0] });
    position += word[0].length;
  }
  return tokens;
}

/** Turns one `products.<nodeId>.<field>` word into a product atom. */
function productAtom(word: string): WhenExpression {
  if (!word.startsWith("products.")) {
    throw invalid(`unknown name "${word}"`);
  }
  const path = word.slice("products.".length);
  const dot = path.lastIndexOf(".");
  const nodeId = dot > 0 ? path.slice(0, dot) : "";
  const field = dot > 0 ? path.slice(dot + 1) : "";
  if (nodeId === "" || !PRODUCT_FIELDS.has(field)) {
    throw invalid(`"${word}" is not products.<nodeId>.<field>`);
  }
  return { kind: "product", nodeId, field: field as ProductField };
}

class Parser {
  private position = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): WhenExpression {
    const expression = this.parseOr();
    if (this.position !== this.tokens.length) {
      throw invalid("unexpected trailing input");
    }
    return expression;
  }

  private peekOp(text: string): boolean {
    const token = this.tokens[this.position];
    return token?.kind === "op" && token.text === text;
  }

  private parseOr(): WhenExpression {
    let left = this.parseAnd();
    while (this.peekOp("||")) {
      this.position += 1;
      left = { kind: "or", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): WhenExpression {
    let left = this.parseCompare();
    while (this.peekOp("&&")) {
      this.position += 1;
      left = { kind: "and", left, right: this.parseCompare() };
    }
    return left;
  }

  private parseCompare(): WhenExpression {
    const left = this.parseUnary();
    if (this.peekOp("==")) {
      this.position += 1;
      return { kind: "equals", left, right: this.parseUnary() };
    }
    if (this.peekOp("!=")) {
      this.position += 1;
      return { kind: "notEquals", left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): WhenExpression {
    if (this.peekOp("!")) {
      this.position += 1;
      return { kind: "not", operand: this.parseUnary() };
    }
    return this.parseAtom();
  }

  private parseAtom(): WhenExpression {
    const token = this.tokens[this.position];
    if (token === undefined) {
      throw invalid("unexpected end of condition");
    }
    this.position += 1;
    if (token.kind === "op") {
      if (token.text !== "(") {
        throw invalid(`unexpected "${token.text}"`);
      }
      const inner = this.parseOr();
      if (!this.peekOp(")")) {
        throw invalid('missing ")"');
      }
      this.position += 1;
      return inner;
    }
    if (token.text === "0" || token.text === "1") {
      return { kind: "literal", value: token.text === "1" ? 1 : 0 };
    }
    return productAtom(token.text);
  }
}

/**
 * Parses a `when` text. Throws `Error` ("an invalid when condition: ...") when the
 * text is empty, longer than WHEN_MAX_LENGTH, or not in the grammar above.
 */
export function parseWhenExpression(text: string): WhenExpression {
  if (text.length > WHEN_MAX_LENGTH) {
    throw invalid(`longer than ${WHEN_MAX_LENGTH} characters`);
  }
  const tokens = tokenize(text);
  if (tokens.length === 0) {
    throw invalid("condition is empty");
  }
  return new Parser(tokens).parse();
}

/** Every node id the expression reads a product of, in source order. */
export function productNodeIds(expression: WhenExpression): string[] {
  switch (expression.kind) {
    case "literal":
      return [];
    case "product":
      return [expression.nodeId];
    case "not":
      return productNodeIds(expression.operand);
    case "and":
    case "or":
    case "equals":
    case "notEquals":
      return [
        ...productNodeIds(expression.left),
        ...productNodeIds(expression.right),
      ];
  }
}

/** Compares two condition values: `unavailable` on either side is unknown. */
function compare(
  left: WhenExpression,
  right: WhenExpression,
  lookup: ProductLookup,
  equal: boolean,
): WhenValue {
  const a = evaluateWhen(left, lookup);
  const b = evaluateWhen(right, lookup);
  if (a === "unavailable" || b === "unavailable") return "unavailable";
  return (a === b) === equal ? 1 : 0;
}

/**
 * Evaluates an expression. `lookup` runs only for product atoms, so a condition
 * without products reads no state. Unknown (`unavailable`) propagates; a `0`
 * operand of `&&` and a `1` operand of `||` decide the result regardless.
 */
export function evaluateWhen(
  expression: WhenExpression,
  lookup: ProductLookup,
): WhenValue {
  switch (expression.kind) {
    case "literal":
      return expression.value;
    case "product":
      return lookup(expression.nodeId, expression.field);
    case "not": {
      const operand = evaluateWhen(expression.operand, lookup);
      if (operand === "unavailable") return "unavailable";
      return operand === 0 ? 1 : 0;
    }
    case "and": {
      const left = evaluateWhen(expression.left, lookup);
      const right = evaluateWhen(expression.right, lookup);
      if (left === 0 || right === 0) return 0;
      if (left === "unavailable" || right === "unavailable") return "unavailable";
      return 1;
    }
    case "or": {
      const left = evaluateWhen(expression.left, lookup);
      const right = evaluateWhen(expression.right, lookup);
      if (left === 1 || right === 1) return 1;
      if (left === "unavailable" || right === "unavailable") return "unavailable";
      return 0;
    }
    case "equals":
      return compare(expression.left, expression.right, lookup, true);
    case "notEquals":
      return compare(expression.left, expression.right, lookup, false);
  }
}

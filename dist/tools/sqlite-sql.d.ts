/**
 * Pure SQL checks for the SQLite reader: the where-clause and raw-query rules and the order clause. Ported from
 * packages/coding-agent/src/tools/sqlite-reader.ts of gajae-code (MIT). Nothing calls these functions in this commit;
 * they are inert until the SQLite worker task uses them.
 *
 * The checks read SQL with quoted text removed, so a keyword, a semicolon or a comment inside a string or a quoted
 * identifier is data, not syntax.
 */
/** The quote-free text of a where clause must not hold a separator, a comment, a bound parameter or a forbidden keyword. */
export declare function validateWhereClause(where: string | undefined): string | undefined;
/**
 * A raw query is one SELECT. One semicolon is allowed at the very end and is dropped from the result. Comments and bound
 * parameters are refused, so the statement is the text the caller wrote.
 */
export declare function validateSqliteReadQuery(sql: string): string;
/** Double-quoted SQL identifier. */
export declare function quoteSqliteIdentifier(identifier: string): string;
/** The ORDER BY clause for `column` or `column:direction`, with the column checked against the table's columns. */
export declare function resolveOrderClause(order: string | undefined, columns: readonly string[]): string;

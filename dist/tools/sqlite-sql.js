/**
 * Pure SQL checks for the SQLite reader: the where-clause and raw-query rules and the order clause. Ported from
 * packages/coding-agent/src/tools/sqlite-reader.ts of gajae-code (MIT). Nothing calls these functions in this commit;
 * they are inert until the SQLite worker task uses them.
 *
 * The checks read SQL with quoted text removed, so a keyword, a semicolon or a comment inside a string or a quoted
 * identifier is data, not syntax.
 */
const QUOTE_CLOSERS = new Map([
    ["'", "'"],
    ['"', '"'],
    ['`', '`'],
    ['[', ']'],
]);
const WHERE_FORBIDDEN_KEYWORDS = /\b(limit|offset|union|intersect|except|attach|detach|pragma)\b/i;
const COMMENT_OR_SEPARATOR = /--|\/\*|\*\/|;/;
const BOUND_PARAMETER = /[?@$:]/;
const RAW_QUERY_ERROR = 'SQLite raw queries must contain exactly one SELECT statement, without comments or bound parameters';
const WHERE_SEPARATOR_ERROR = "SQLite 'where' clause must not contain comments or statement terminators; use 'query' for raw SQL";
const WHERE_KEYWORD_ERROR = "SQLite 'where' clause must not contain LIMIT, OFFSET, UNION, INTERSECT, EXCEPT, ATTACH, DETACH or PRAGMA; use 'query' for raw SQL";
const PARAMETER_ERROR = 'SQLite clauses do not support bound parameters';
/** The SQL with every quoted string or identifier replaced by spaces, so the same length and no quoted text left. */
function withoutQuotedText(sql) {
    let out = '';
    let index = 0;
    while (index < sql.length) {
        const closer = QUOTE_CLOSERS.get(sql[index]);
        if (closer === undefined) {
            out += sql[index];
            index += 1;
            continue;
        }
        let end = index + 1;
        for (;;) {
            if (end >= sql.length)
                throw new Error('SQLite statement has a quoted string or identifier that is not closed');
            if (sql[end] === closer) {
                // A doubled quote inside a string or identifier is one quote character, not the end.
                if (closer !== ']' && sql[end + 1] === closer) {
                    end += 2;
                    continue;
                }
                break;
            }
            end += 1;
        }
        out += ' '.repeat(end - index + 1);
        index = end + 1;
    }
    return out;
}
/** The quote-free text of a where clause must not hold a separator, a comment, a bound parameter or a forbidden keyword. */
export function validateWhereClause(where) {
    if (where === undefined)
        return undefined;
    const trimmed = where.trim();
    if (trimmed === '')
        return undefined;
    const code = withoutQuotedText(trimmed);
    if (COMMENT_OR_SEPARATOR.test(code))
        throw new Error(WHERE_SEPARATOR_ERROR);
    if (BOUND_PARAMETER.test(code))
        throw new Error(PARAMETER_ERROR);
    if (WHERE_FORBIDDEN_KEYWORDS.test(code))
        throw new Error(WHERE_KEYWORD_ERROR);
    return trimmed;
}
/**
 * A raw query is one SELECT. One semicolon is allowed at the very end and is dropped from the result. Comments and bound
 * parameters are refused, so the statement is the text the caller wrote.
 */
export function validateSqliteReadQuery(sql) {
    const trimmed = sql.trim();
    if (!/^SELECT\b/i.test(trimmed))
        throw new Error(RAW_QUERY_ERROR);
    const code = withoutQuotedText(trimmed);
    const terminated = code.endsWith(';');
    const body = terminated ? trimmed.slice(0, -1) : trimmed;
    const bodyCode = terminated ? code.slice(0, -1) : code;
    if (bodyCode.includes(';') || /--|\/\*|\*\//.test(bodyCode))
        throw new Error(RAW_QUERY_ERROR);
    if (BOUND_PARAMETER.test(bodyCode))
        throw new Error(PARAMETER_ERROR);
    return body;
}
/** Double-quoted SQL identifier. */
export function quoteSqliteIdentifier(identifier) {
    return `"${identifier.replaceAll('"', '""')}"`;
}
/** The ORDER BY clause for `column` or `column:direction`, with the column checked against the table's columns. */
export function resolveOrderClause(order, columns) {
    const trimmed = order?.trim() ?? '';
    if (trimmed === '')
        return '';
    const separator = trimmed.lastIndexOf(':');
    const column = (separator === -1 ? trimmed : trimmed.slice(0, separator)).trim();
    const direction = separator === -1 ? 'asc' : trimmed.slice(separator + 1).trim().toLowerCase();
    if (!columns.includes(column)) {
        throw new Error(`SQLite order column '${column}' not found in table schema`);
    }
    if (direction !== 'asc' && direction !== 'desc') {
        throw new Error(`SQLite order direction must be 'asc' or 'desc'; got '${direction}'`);
    }
    return ` ORDER BY ${quoteSqliteIdentifier(column)} ${direction.toUpperCase()}`;
}

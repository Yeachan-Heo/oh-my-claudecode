import { describe, expect, it } from 'vitest';
import { quoteSqliteIdentifier, resolveOrderClause, validateSqliteReadQuery, validateWhereClause } from '../sqlite-sql.js';

const SEPARATOR = /comments or statement terminators/;
const KEYWORD = /must not contain LIMIT, OFFSET, UNION, INTERSECT, EXCEPT, ATTACH, DETACH or PRAGMA/;
const PARAMETER = /bound parameters/;
const RAW_QUERY = /exactly one SELECT statement/;

describe('quoteSqliteIdentifier', () => {
  it('wraps the name in double quotes and doubles the quote inside it', () => {
    expect(quoteSqliteIdentifier('users')).toBe('"users"');
    expect(quoteSqliteIdentifier('a"b')).toBe('"a""b"');
  });
});

describe('validateWhereClause', () => {
  it('returns the trimmed condition', () => {
    expect(validateWhereClause('  id > 1  ')).toBe('id > 1');
  });

  it('accepts an empty condition as no condition', () => {
    expect(validateWhereClause(undefined)).toBeUndefined();
    expect(validateWhereClause('   ')).toBeUndefined();
  });

  it.each([
    ['id = 1; DROP TABLE users', SEPARATOR],
    ['id = 1 -- trailing comment', SEPARATOR],
    ['id = 1 /* block */', SEPARATOR],
    ['id = 1 */', SEPARATOR],
    ['1=1 UNION SELECT 1', KEYWORD],
    ['limit 1', KEYWORD],
    ['id IN (SELECT id FROM users) OFFSET 2', KEYWORD],
    ['1 INTERSECT SELECT 1', KEYWORD],
    ['1 EXCEPT SELECT 1', KEYWORD],
    ["name = 'x' ATTACH DATABASE 'other.db' AS o", KEYWORD],
    ["name = 'x' DETACH DATABASE o", KEYWORD],
    ['PRAGMA table_info(t)', KEYWORD],
    ['id = ?', PARAMETER],
    ['id = :name', PARAMETER],
    ['id = @id', PARAMETER],
    ['id = $id', PARAMETER],
  ])('refuses %s with its own message', (where, message) => {
    expect(() => validateWhereClause(where)).toThrow(message);
  });

  it('ignores keywords and separators inside quoted text', () => {
    expect(validateWhereClause("name = 'a;b --c limit'")).toBe("name = 'a;b --c limit'");
    expect(validateWhereClause('"limit" > 0')).toBe('"limit" > 0');
  });

  it('ignores keywords and separators inside backtick and bracket identifiers', () => {
    expect(validateWhereClause('[limit] > 0')).toBe('[limit] > 0');
    expect(validateWhereClause('`a;b` = 1')).toBe('`a;b` = 1');
  });

  it('refuses a quoted text that is never closed', () => {
    expect(() => validateWhereClause("name = 'open")).toThrow(/not closed/);
  });
});

describe('validateSqliteReadQuery', () => {
  it('accepts a single SELECT', () => {
    expect(validateSqliteReadQuery('  SELECT name FROM users  ')).toBe('SELECT name FROM users');
  });

  it('accepts a lowercase select', () => {
    expect(validateSqliteReadQuery('select 1')).toBe('select 1');
  });

  it('accepts one final semicolon and returns the statement without it', () => {
    expect(validateSqliteReadQuery('SELECT 1;')).toBe('SELECT 1');
  });

  it("allows a semicolon inside a quoted string", () => {
    expect(validateSqliteReadQuery("SELECT 'a;b' FROM users")).toBe("SELECT 'a;b' FROM users");
  });

  it('allows a semicolon inside a bracket identifier', () => {
    expect(validateSqliteReadQuery('SELECT [a;b] FROM t')).toBe('SELECT [a;b] FROM t');
  });

  it.each([
    ['DELETE FROM users', RAW_QUERY],
    ['WITH c AS (SELECT 1) SELECT * FROM c', RAW_QUERY],
    ['SELECT name FROM users; DROP TABLE users', RAW_QUERY],
    ['SELECT 1; SELECT 2', RAW_QUERY],
    ['SELECT 1;;', RAW_QUERY],
    ['SELECT 1 /* x */', RAW_QUERY],
    ['SELECT 1 -- x', RAW_QUERY],
    ['SELECT ?', PARAMETER],
    ['SELECT :id', PARAMETER],
    ["SELECT 'open", /not closed/],
  ])('refuses %s with its own message', (sql, message) => {
    expect(() => validateSqliteReadQuery(sql)).toThrow(message);
  });
});

describe('resolveOrderClause', () => {
  const columns = ['id', 'name'];

  it('sorts ascending when no direction is given', () => {
    expect(resolveOrderClause('id', columns)).toBe(' ORDER BY "id" ASC');
  });

  it('reads the direction after the last colon', () => {
    expect(resolveOrderClause('name:desc', columns)).toBe(' ORDER BY "name" DESC');
  });

  it('returns nothing for an empty order', () => {
    expect(resolveOrderClause(undefined, columns)).toBe('');
    expect(resolveOrderClause('  ', columns)).toBe('');
  });

  it('refuses a column that the table does not have', () => {
    expect(() => resolveOrderClause('missing:asc', columns)).toThrow(/not found/);
  });

  it('refuses any direction other than asc or desc', () => {
    expect(() => resolveOrderClause('id:sideways', columns)).toThrow(/asc' or 'desc/);
  });
});

import { describe, expect, it } from 'vitest';
import { quoteSqliteIdentifier, resolveOrderClause, validateSqliteReadQuery, validateWhereClause } from '../sqlite-sql.js';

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
    '1=1 UNION SELECT 1',
    'id = 1; DROP TABLE users',
    'id = 1 -- trailing comment',
    'id = 1 /* block */',
    'id = ?',
    'id = :name',
    'limit 1',
    'id IN (SELECT id FROM users) OFFSET 2',
    "name = 'x' ATTACH DATABASE 'other.db' AS o",
  ])('refuses %s', (where) => {
    expect(() => validateWhereClause(where)).toThrow();
  });

  it('ignores keywords and separators inside quoted text', () => {
    expect(validateWhereClause("name = 'a;b --c limit'")).toBe("name = 'a;b --c limit'");
    expect(validateWhereClause('"limit" > 0')).toBe('"limit" > 0');
  });

  it('refuses a quoted text that is never closed', () => {
    expect(() => validateWhereClause("name = 'open")).toThrow();
  });
});

describe('validateSqliteReadQuery', () => {
  it('accepts a single SELECT', () => {
    expect(validateSqliteReadQuery('  SELECT name FROM users  ')).toBe('SELECT name FROM users');
  });

  it('accepts one final semicolon and returns the statement without it', () => {
    expect(validateSqliteReadQuery('SELECT 1;')).toBe('SELECT 1');
  });

  it("allows a semicolon inside a quoted string", () => {
    expect(validateSqliteReadQuery("SELECT 'a;b' FROM users")).toBe("SELECT 'a;b' FROM users");
  });

  it.each([
    'DELETE FROM users',
    'WITH c AS (SELECT 1) SELECT * FROM c',
    'SELECT name FROM users; DROP TABLE users',
    'SELECT 1; SELECT 2',
    'SELECT 1 /* x */',
    'SELECT 1 -- x',
    'SELECT ?',
    'SELECT :id',
    "SELECT 'open",
  ])('refuses %s', (sql) => {
    expect(() => validateSqliteReadQuery(sql)).toThrow();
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

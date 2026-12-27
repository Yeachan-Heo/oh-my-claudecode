import { describe, expect, it } from 'vitest';
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { isVerifyCommand } from '../../scripts/lib/discipline.mjs';

// A passing check counts only when its exit code is the check's: a pass-through prefix (`cd dir &&`, `timeout N`) is skipped,
// and any other operator after the command (a pipe, `||`, `;`, `&&`) stops it from counting.
describe('isVerifyCommand', () => {
  it.each([
    'npm test',
    'npm test 2>&1',
    'npx vitest run',
    'cd . && npm test',
    'cd packages/app && npm test',
    'timeout 60 npm test',
    'cd . && timeout 60 npm test',
    'node --test',
    'node --test src/a.test.mjs',
  ])('counts %s', (command) => {
    expect(isVerifyCommand(command)).toBe(true);
  });

  it.each([
    'npm test | tail -5',
    'npm test || true',
    'npm test; true',
    'npm test && npm run build',
    'cd . && npm test || true',
    'cd . && npm test | tail -5',
    'timeout 60 npm test; echo done',
    'cd . && echo hi',
    'timeout 60 echo',
    'node script.js',
    '',
  ])('does not count %s', (command) => {
    expect(isVerifyCommand(command)).toBe(false);
  });
});

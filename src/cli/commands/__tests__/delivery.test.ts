import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryCheckCommand } from '../delivery.js';

// The CLI runs from the repository root (the test runner's working directory). The check script lives outside it.
let dir: string;
let previous: string | undefined;

function writeCheck(verdict: string): string {
  const script = join(dir, 'check.cjs');
  writeFileSync(script, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(verdict)});\n`);
  chmodSync(script, 0o700);
  return script;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-delivery-cli-'));
  previous = process.env.OMC_DELIVERY_CHECK_COMMAND;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (previous === undefined) delete process.env.OMC_DELIVERY_CHECK_COMMAND;
  else process.env.OMC_DELIVERY_CHECK_COMMAND = previous;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('omc delivery check', () => {
  it('exits 0 only for an accepted verdict', () => {
    process.env.OMC_DELIVERY_CHECK_COMMAND = writeCheck('{"verdict":"accepted"}');
    expect(deliveryCheckCommand({ stage: 'review', json: false })).toBe(0);
  });

  it('exits 1 for a pending verdict and prints its reason', () => {
    process.env.OMC_DELIVERY_CHECK_COMMAND = writeCheck('{"verdict":"pending","reason":"CI jeszcze trwa"}');
    expect(deliveryCheckCommand({ stage: 'merge', json: false })).toBe(1);
    expect(console.log).toHaveBeenCalledWith('Delivery check pending: CI jeszcze trwa');
  });

  it('prints the verdict as JSON with --json', () => {
    process.env.OMC_DELIVERY_CHECK_COMMAND = writeCheck('{"verdict":"repair","reason":"stale head"}');
    expect(deliveryCheckCommand({ stage: 'push', json: true })).toBe(1);
    expect(console.log).toHaveBeenCalledWith('{"verdict":"repair","reason":"stale head"}');
  });

  it('refuses when no check command is configured', () => {
    delete process.env.OMC_DELIVERY_CHECK_COMMAND;
    expect(deliveryCheckCommand({ stage: 'review', json: false })).toBe(1);
    expect(console.log).toHaveBeenCalledWith('Delivery check refused: OMC_DELIVERY_CHECK_COMMAND is not set');
  });

  it('rejects an unknown stage with exit code 2', () => {
    expect(deliveryCheckCommand({ stage: 'deploy', json: false })).toBe(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown delivery stage "deploy"'));
  });
});

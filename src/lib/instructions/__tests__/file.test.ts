import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  applyInstructionBlock,
  checkInstructionBytes,
  chooseInstructionTarget,
  INSTRUCTIONS_END,
  INSTRUCTIONS_MAX_BYTES,
  INSTRUCTIONS_START,
  InstructionsError,
  instructionBlockIds,
  readInstructionBlock,
  refuseClearingBlock,
} from '../file.js';

function expectExit(fn: () => unknown, exitCode: number): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(InstructionsError);
    expect((error as InstructionsError).exitCode).toBe(exitCode);
    return;
  }
  throw new Error(`expected exit ${exitCode}`);
}

describe('checkInstructionBytes', () => {
  it('returns the text of a small UTF-8 file', () => {
    expect(checkInstructionBytes(Buffer.from('# Zażółć\n'))).toBe('# Zażółć\n');
  });

  it('refuses a file over 256 KiB with exit 3', () => {
    expect(INSTRUCTIONS_MAX_BYTES).toBe(256 * 1024);
    expectExit(() => checkInstructionBytes(Buffer.alloc(INSTRUCTIONS_MAX_BYTES + 1, 'a')), 3);
  });

  it('refuses a file that is not UTF-8 with exit 3', () => {
    expectExit(() => checkInstructionBytes(Buffer.from([0xff, 0xfe, 0x41])), 3);
  });

  it('refuses a file with a private key block with exit 3', () => {
    expectExit(() => checkInstructionBytes(Buffer.from('-----BEGIN PRIVATE KEY-----\nabc\n')), 3);
    expectExit(() => checkInstructionBytes(Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nabc\n')), 3);
    expectExit(() => checkInstructionBytes(Buffer.from('-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n')), 3);
    expectExit(() => checkInstructionBytes(Buffer.from('-----begin rsa private key-----\nabc\n')), 3);
  });
});

describe('chooseInstructionTarget', () => {
  it('defaults to AGENTS.md when neither file exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-target-'));
    try {
      expect(chooseInstructionTarget(dir, undefined)).toBe('AGENTS.md');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the file that exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-target-'));
    try {
      writeFileSync(join(dir, 'CLAUDE.md'), '# Claude\n');
      expect(chooseInstructionTarget(dir, undefined)).toBe('CLAUDE.md');
      expect(chooseInstructionTarget(dir, 'AGENTS.md')).toBe('AGENTS.md');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses any other target with exit 2', () => {
    expectExit(() => chooseInstructionTarget(tmpdir(), 'README.md'), 2);
  });
});

describe('applyInstructionBlock', () => {
  const line = '- Use pnpm <!-- omc:dir-1a2b3c4d -->';

  it('appends a block with markers to a file without one', () => {
    expect(applyInstructionBlock('# Title\n', [line])).toBe(
      `# Title\n\n${INSTRUCTIONS_START}\n${line}\n${INSTRUCTIONS_END}\n`,
    );
  });

  it('writes the block alone into an empty file', () => {
    expect(applyInstructionBlock('', [line])).toBe(`${INSTRUCTIONS_START}\n${line}\n${INSTRUCTIONS_END}\n`);
  });

  it('replaces only the lines between the markers', () => {
    const current = `# Title\n${INSTRUCTIONS_START}\n- old <!-- omc:dir-00000000 -->\n${INSTRUCTIONS_END}\ntail\n`;
    expect(applyInstructionBlock(current, [line])).toBe(
      `# Title\n${INSTRUCTIONS_START}\n${line}\n${INSTRUCTIONS_END}\ntail\n`,
    );
  });

  it('keeps CRLF line ends and changes nothing when the same rules are applied again', () => {
    const crlf = `# Title\r\n${INSTRUCTIONS_START}\r\n- old <!-- omc:dir-00000000 -->\r\n${INSTRUCTIONS_END}\r\ntail\r\n`;
    const once = applyInstructionBlock(crlf, [line]);

    expect(once).toBe(`# Title\r\n${INSTRUCTIONS_START}\r\n${line}\r\n${INSTRUCTIONS_END}\r\ntail\r\n`);
    expect(applyInstructionBlock(once, [line])).toBe(once);
    expect(applyInstructionBlock('# Title\r\n', [line])).toBe(
      `# Title\r\n\r\n${INSTRUCTIONS_START}\r\n${line}\r\n${INSTRUCTIONS_END}\r\n`,
    );
  });

  it('takes the line ends of the block from its start marker, not from another CRLF line', () => {
    const current = `# Title\r\nnote\n${INSTRUCTIONS_START}\n- old <!-- omc:dir-00000000 -->\n${INSTRUCTIONS_END}\n`;
    expect(applyInstructionBlock(current, [line])).toBe(`# Title\r\nnote\n${INSTRUCTIONS_START}\n${line}\n${INSTRUCTIONS_END}\n`);
  });

  it('ends the line it appends to a CRLF file without a final newline with CRLF', () => {
    expect(applyInstructionBlock('# Title\r\nTail', [line])).toBe(
      `# Title\r\nTail\r\n\r\n${INSTRUCTIONS_START}\r\n${line}\r\n${INSTRUCTIONS_END}\r\n`,
    );
  });

  it('leaves the file alone when there are no rules and no block', () => {
    expect(applyInstructionBlock('# Title\n', [])).toBe('# Title\n');
  });

  it('refuses markers that do not pair up with exit 3', () => {
    expectExit(() => applyInstructionBlock(`${INSTRUCTIONS_START}\n${line}\n`, [line]), 3);
    expectExit(() => applyInstructionBlock(`${INSTRUCTIONS_START}\n${INSTRUCTIONS_START}\n${INSTRUCTIONS_END}\n`, []), 3);
  });
});

describe('refuseClearingBlock', () => {
  const block = `${INSTRUCTIONS_START}\n- Use pnpm <!-- omc:dir-1a2b3c4d -->\n${INSTRUCTIONS_END}\n`;

  it('refuses a block with rules when the memory holds no rule source, with exit 2', () => {
    expectExit(() => refuseClearingBlock(`# Title\n${block}`, false), 2);
  });

  it('allows the block when the memory holds a rule source, or the file has no text in its block', () => {
    expect(() => refuseClearingBlock(`# Title\n${block}`, true)).not.toThrow();
    expect(() => refuseClearingBlock(`# Title\n${INSTRUCTIONS_START}\n${INSTRUCTIONS_END}\n`, false)).not.toThrow();
    expect(() => refuseClearingBlock('# Title\n', false)).not.toThrow();
  });
});

describe('readInstructionBlock and instructionBlockIds', () => {
  it('reads the lines between the markers and their ids', () => {
    const content = `${INSTRUCTIONS_START}\n- Use pnpm <!-- omc:dir-1a2b3c4d -->\n- Note <!-- omc:note-deadbeef -->\n${INSTRUCTIONS_END}\n`;
    expect(readInstructionBlock(content)).toHaveLength(2);
    expect(instructionBlockIds(content)).toEqual(['dir-1a2b3c4d', 'note-deadbeef']);
  });

  it('reads no block from a file without markers', () => {
    expect(readInstructionBlock('# Title\n')).toBeNull();
    expect(instructionBlockIds('# Title\n')).toEqual([]);
  });

  it('refuses a block whose markers do not pair up with exit 3', () => {
    expectExit(() => readInstructionBlock(`${INSTRUCTIONS_END}\n${INSTRUCTIONS_START}\n`), 3);
  });
});

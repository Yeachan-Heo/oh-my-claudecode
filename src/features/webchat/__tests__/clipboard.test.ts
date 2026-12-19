import { describe, expect, it } from 'vitest';
import { COPY_TOOLS, PASTE_TOOLS } from '../clipboard.js';

describe('clipboard tools', () => {
  it('does not use clip.exe, which takes the text in the console code page and mangles non-ASCII text', () => {
    expect(COPY_TOOLS.map((tool) => tool.command)).not.toContain('clip.exe');
  });

  it('sets UTF-8 as the console encoding of both PowerShell commands', () => {
    const copy = COPY_TOOLS.find((tool) => tool.command === 'powershell');
    const paste = PASTE_TOOLS.find((tool) => tool.command === 'powershell');

    expect(copy?.args.join(' ')).toContain('[Console]::InputEncoding = [System.Text.Encoding]::UTF8');
    expect(paste?.args.join(' ')).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8');
  });
});

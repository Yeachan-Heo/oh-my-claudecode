/**
 * Who can read a file on Windows. POSIX mode bits do not describe a Windows file, so its ACL is read with icacls.
 *
 * icacls prints account names in the system language (`Everyone` is `Jeder` on a German system), so names are not
 * compared. Each account with a read right is translated to a SID, and the SIDs are compared. The current user, SYSTEM,
 * Administrators and CREATOR OWNER are the file's own accounts; any other account that can read the file is a reader.
 *
 * win32 only. A read that fails throws, and the caller reports it; a failed read never makes the file look private.
 */

import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

/** icacls rights that let an account read the file's data: full control, modify, read and execute, read, read data, generic read, generic all. */
const READ_RIGHTS = new Set(['F', 'M', 'RX', 'R', 'RD', 'GR', 'GA']);

/** SIDs of the file's own accounts besides the current user: CREATOR OWNER, SYSTEM, Administrators. */
const OWN_SIDS = new Set(['S-1-3-0', 'S-1-5-18', 'S-1-5-32-544']);

/** The accounts that icacls lists with a read right, as printed, in order of first appearance. Throws when the first line is not the file. */
export function parseIcaclsReaders(output: string, file: string): string[] {
  const readers: string[] = [];
  output.split(/\r?\n/).forEach((raw, index) => {
    let line = raw;
    if (index === 0) {
      // The first line is the file name as it was given, then its first ACE. The name may hold spaces and colons.
      if (!line.startsWith(file)) throw new Error(`unexpected icacls output: ${line}`);
      line = line.slice(file.length);
    }
    const ace = /^\s*(.+?):((?:\([^()]*\))+)\s*$/.exec(line);
    if (!ace) return;
    const tokens = [...ace[2].matchAll(/\(([^()]*)\)/g)].map((match) => match[1]);
    if (tokens.includes('DENY')) return;
    if (tokens.some((token) => READ_RIGHTS.has(token))) readers.push(ace[1].trim());
  });
  return readers;
}

function failureText(error: unknown): string {
  const failed = error as { stdout?: unknown; stderr?: unknown; message?: string };
  const output = [failed.stderr, failed.stdout]
    .filter((part): part is string | Buffer => typeof part === 'string' || Buffer.isBuffer(part))
    .map((part) => String(part).trim())
    .filter(Boolean)
    .join(' ');
  return output || failed.message || String(error);
}

/**
 * The SID of the current user, and the SID of each name in `names`, in the same order. A name that is already a SID is
 * kept as it is. A name that cannot be translated (a deleted account) maps to `-`, which the caller treats as another
 * account: the file is reported, never passed as private.
 */
function translateToSids(names: readonly string[], systemRoot: string): { user: string; sids: string[] } {
  const payload = Buffer.from(JSON.stringify(names), 'utf8').toString('base64');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$names = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')))`,
    'Write-Output ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)',
    'foreach ($name in @($names)) {',
    "  if ($name -match '^S-1-') { Write-Output $name; continue }",
    '  try {',
    '    $sid = (New-Object Security.Principal.NTAccount $name).Translate([Security.Principal.SecurityIdentifier]).Value',
    '    Write-Output $sid',
    '  } catch { Write-Output \'-\' }',
    '}',
  ].join('\n');
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let output: string;
  try {
    output = execFileSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
    );
  } catch (error) {
    throw new Error(`cannot translate account names to SIDs: ${failureText(error)}`);
  }
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== names.length + 1) throw new Error('cannot translate account names to SIDs: unexpected PowerShell output');
  return { user: lines[0], sids: lines.slice(1) };
}

/** True when an account other than the current user, SYSTEM, Administrators or CREATOR OWNER can read `path`. Throws when the ACL cannot be read. */
export function windowsReadableByOthers(path: string): boolean {
  const file = resolve(path);
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  let output: string;
  try {
    output = execFileSync(join(systemRoot, 'System32', 'icacls.exe'), [file], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  } catch (error) {
    throw new Error(`cannot read the ACL of ${file} with icacls: ${failureText(error)}`);
  }
  const readers = [...new Set(parseIcaclsReaders(output, file))];
  if (readers.length === 0) return false;
  const { user, sids } = translateToSids(readers, systemRoot);
  return sids.some((sid) => sid !== user && !OWN_SIDS.has(sid));
}

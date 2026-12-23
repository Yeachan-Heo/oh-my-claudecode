/**
 * Who can read a file on Windows. POSIX mode bits do not describe a Windows file, so its access rules are read with
 * PowerShell. The rules come back as SIDs and numeric rights masks, so neither account names nor the system language
 * nor the console code page take part in the decision.
 *
 * win32 only. A read that fails, times out or finds no access rule throws, and the caller reports it. An unknown ACL
 * never makes the file look private.
 */

import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

/** The file's own accounts besides the current user: CREATOR OWNER, SYSTEM, Administrators, OWNER RIGHTS. */
const OWN_SIDS = new Set(['S-1-3-0', 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-4']);

/** FileSystemRights bits that let an account read the file's data: ReadData, GenericAll, GenericRead. FullControl and Modify include ReadData. */
const READ_DATA_BITS = 0x1 | 0x10000000 | 0x80000000;

const READ_TIMEOUT_MS = 60_000;

/** Prints the current user's SID, the number of access rules, then one `SID Allow|Deny mask` line per rule. The path comes from WINDOWS_ACL_PATH. */
const ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$path = $env:WINDOWS_ACL_PATH',
  'if (Test-Path -LiteralPath $path -PathType Container) {',
  '  $acl = [IO.Directory]::GetAccessControl($path)',
  '} else {',
  '  $acl = [IO.File]::GetAccessControl($path)',
  '}',
  'Write-Output ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)',
  '$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))',
  'Write-Output $rules.Count',
  'foreach ($rule in $rules) {',
  "  Write-Output ('{0} {1} {2}' -f $rule.IdentityReference.Value, $rule.AccessControlType, [int]$rule.FileSystemRights)",
  '}',
].join('\n');

export interface AccessRule {
  sid: string;
  allow: boolean;
  /** FileSystemRights as an unsigned 32-bit mask. */
  rights: number;
}

export interface AccessRules {
  /** SID of the current user. */
  user: string;
  rules: AccessRule[];
}

/** Parses the output of ACL_SCRIPT. Throws on any other shape, so a line that is not a rule is never read as one. */
export function parseAccessRules(output: string): AccessRules {
  const [user, count, ...lines] = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!user || !/^S-1-[\d-]+$/.test(user)) throw new Error('unexpected PowerShell output: no user SID');
  if (!/^\d+$/.test(count ?? '') || Number(count) !== lines.length) throw new Error('unexpected PowerShell output: rule count');
  const rules = lines.map((line): AccessRule => {
    const match = /^(S-1-[\d-]+) (Allow|Deny) (-?\d+)$/.exec(line);
    if (!match) throw new Error(`unexpected access rule: ${line}`);
    return { sid: match[1], allow: match[2] === 'Allow', rights: Number(match[3]) >>> 0 };
  });
  return { user, rules };
}

/**
 * True when an account other than the current user and the file's own accounts has an allow rule with a read-data right.
 * Deny rules are not used. Throws when there is no access rule: an empty ACL does not say who can read the file.
 */
export function othersCanRead({ user, rules }: AccessRules): boolean {
  if (rules.length === 0) throw new Error('the file has no access rules');
  return rules.some((rule) => rule.allow && (rule.rights & READ_DATA_BITS) !== 0 && rule.sid !== user && !OWN_SIDS.has(rule.sid));
}

function readAclOutput(file: string): string {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    return execFileSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ACL_SCRIPT, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, timeout: READ_TIMEOUT_MS, env: { ...process.env, WINDOWS_ACL_PATH: file } },
    );
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ETIMEDOUT') throw new Error(`PowerShell did not answer within ${READ_TIMEOUT_MS / 1000} seconds`);
    const failed = error as { stdout?: unknown; stderr?: unknown; message?: string };
    const text = [failed.stderr, failed.stdout]
      .filter((part): part is string | Buffer => typeof part === 'string' || Buffer.isBuffer(part))
      .map((part) => String(part).trim())
      .filter(Boolean)
      .join(' ');
    throw new Error(text || failed.message || String(error));
  }
}

/** True when an account other than the current user, SYSTEM, Administrators, CREATOR OWNER or OWNER RIGHTS can read `path`. Throws when the ACL cannot be read. */
export function windowsReadableByOthers(path: string): boolean {
  const file = resolve(path);
  try {
    return othersCanRead(parseAccessRules(readAclOutput(file)));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read the ACL of ${file}: ${reason}`);
  }
}

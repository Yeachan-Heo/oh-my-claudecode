import { createHash } from 'node:crypto';
import { BACKUP_FORMAT, PART_BYTES } from './constants.js';
import type { BackupFile, BackupHeader, EncodedBackup } from './types.js';

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Encodes files as NDJSON: a header line, one `file` record per part, and a `seal` line.
 *
 * Every line after the header carries `prev`, the SHA-256 of the line before it, so each record
 * commits to everything before it. The seal's `chain_sha256` is the SHA-256 of the last record
 * line, which commits to the whole chain; it is also the archive's `archive_sha256`.
 */
export function encodeBackup(header: BackupHeader, files: BackupFile[]): EncodedBackup {
  const headerLine = JSON.stringify({ format: BACKUP_FORMAT, ...header });
  const lines = [headerLine];
  let prev = sha256Hex(headerLine);
  let records = 0;
  for (const file of files) {
    const parts = Math.max(1, Math.ceil(file.data.length / PART_BYTES));
    for (let part = 0; part < parts; part++) {
      const chunk = file.data.subarray(part * PART_BYTES, (part + 1) * PART_BYTES);
      const line = JSON.stringify({
        kind: 'file',
        path: file.path,
        mode: file.mode,
        size: chunk.length,
        sha256: sha256Hex(chunk),
        ...(parts > 1 ? { part, parts } : {}),
        data_b64: chunk.toString('base64'),
        prev,
      });
      lines.push(line);
      prev = sha256Hex(line);
      records++;
    }
  }
  lines.push(JSON.stringify({ kind: 'seal', records, chain_sha256: prev }));
  return { text: `${lines.join('\n')}\n`, archiveSha256: prev, records };
}

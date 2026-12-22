/**
 * Shared conversation builder for the provider parsers: merges consecutive assistant text, attaches bounded
 * tool evidence to the turn before it, redacts every string and quarantines records it cannot map.
 */
import { createHash } from 'crypto';
import { redactImportedText, redactJsonEvidence } from './redact.js';
import { MAX_QUARANTINE_RECORDS, type ImportedMessage, type QuarantineRecord } from './types.js';

const MAX_EVIDENCE_LINE_CHARS = 400;
const MAX_EVIDENCE_LINES = 100;
const MAX_EVIDENCE_BYTES = 8 * 1024;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One line of tool evidence: a single line, bounded in length. */
export function boundEvidence(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= MAX_EVIDENCE_LINE_CHARS ? singleLine : `${singleLine.slice(0, MAX_EVIDENCE_LINE_CHARS - 1)}…`;
}

/** The stored text of a quarantined record. The sha256 and the byte length still identify the record in full. */
const MAX_QUARANTINE_LINE_CHARS = 2048;

export class ConversationBuilder {
  readonly messages: ImportedMessage[] = [];
  readonly quarantine: QuarantineRecord[] = [];
  /** Every quarantined record, including those past the kept cap. */
  quarantined = 0;
  /** Records mapped into the conversation. */
  mapped = 0;
  /** `***` markers the masking added to imported text. */
  redactions = 0;
  #current: ImportedMessage | undefined;
  #evidence: string[] = [];
  #evidenceBytes = 0;

  redact(input: string): string {
    const result = redactImportedText(input);
    this.redactions += result.redactions;
    return result.value;
  }

  /** Keeps the newest evidence: past a limit the oldest line is dropped, so the last calls before the reply stay. */
  addEvidence(line: string): void {
    if (line.length === 0) return;
    const bounded = line.length > MAX_EVIDENCE_LINE_CHARS ? `${line.slice(0, MAX_EVIDENCE_LINE_CHARS - 1)}…` : line;
    this.#evidence.push(bounded);
    this.#evidenceBytes += bounded.length;
    while (this.#evidence.length > MAX_EVIDENCE_LINES || this.#evidenceBytes > MAX_EVIDENCE_BYTES) {
      this.#evidenceBytes -= this.#evidence.shift()!.length;
    }
  }

  /** Attach the open evidence to the assistant turn that produced it. With no assistant turn open it is dropped. */
  #closeEvidence(): void {
    if (this.#current?.role === 'assistant' && this.#evidence.length > 0) {
      this.#current.toolEvidence = [...(this.#current.toolEvidence ?? []), ...this.#evidence];
    }
    this.#evidence = [];
    this.#evidenceBytes = 0;
  }

  /** Add visible text. A user turn always starts a new message; consecutive assistant text is one message. */
  pushMessage(role: 'user' | 'assistant', rawText: string): void {
    const sanitized = this.redact(rawText).trim();
    if (role === 'user') {
      this.#closeEvidence();
      this.#current = undefined;
      if (!sanitized) return;
      this.#current = { role, text: sanitized };
      this.messages.push(this.#current);
      return;
    }
    if (!sanitized) return;
    if (this.#current?.role === 'assistant') {
      this.#current.text = this.#current.text ? `${this.#current.text}\n\n${sanitized}` : sanitized;
    } else {
      this.#current = { role, text: sanitized };
      this.messages.push(this.#current);
      this.#closeEvidence();
    }
  }

  quarantineRecord(record: number, line: string, reason: QuarantineRecord['reason']): void {
    this.quarantined++;
    if (this.quarantine.length < MAX_QUARANTINE_RECORDS) {
      let serialized: string;
      try {
        serialized = redactJsonEvidence(JSON.parse(line), (text) => this.redact(text));
      } catch {
        // Not JSON: the redacted raw line is the evidence.
        serialized = this.redact(line);
      }
      this.quarantine.push({
        record,
        reason,
        byteLength: Buffer.byteLength(line, 'utf8'),
        sha256: createHash('sha256').update(line, 'utf8').digest('hex'),
        line: serialized.slice(0, MAX_QUARANTINE_LINE_CHARS),
      });
    }
  }

  /** Attach the open evidence and return the messages. */
  finish(): ImportedMessage[] {
    this.#closeEvidence();
    return this.messages;
  }
}

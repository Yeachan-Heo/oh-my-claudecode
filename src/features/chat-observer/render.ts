import type { Contacts } from './contacts.js';
import type { ChatWindow, WindowLine } from './windows.js';

const PHONE_NUMBER = /^\+?[\d\s().-]+$/;
const QUOTE_LENGTH = 80;

/**
 * The name written before a line. A known address takes its name from the contacts file. A phone number without a
 * name is written as its last four digits, so a full number is never stored by accident.
 */
export function displayName(author: string, contacts: Contacts): string {
  const named = Object.hasOwn(contacts, author) ? contacts[author] : undefined;
  if (named) return named;
  if (author === 'me') return 'Me';
  const digits = author.replace(/\D/g, '');
  if (PHONE_NUMBER.test(author) && digits.length >= 7) return `Phone ending ${digits.slice(-4)}`;
  return author;
}

/** The time of a line in UTC, marked as such: the model must not read it in the local zone. */
function timeOf(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function quoteOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > QUOTE_LENGTH ? `${flat.slice(0, QUOTE_LENGTH - 3)}...` : flat;
}

function bodyOf(line: WindowLine, window: ChatWindow): string {
  if (line.kind === 'message') return indented(line.text);
  const target = window.lines.find(candidate => candidate.kind === 'message' && candidate.id === line.targetId);
  const quote = target ? quoteOf(target.text) : 'a message';
  return `reacted ${line.text} to "${quote}"`;
}

/** Continuation lines of a message are indented, so a line that starts with "[" can only be written by the renderer. */
function indented(text: string): string {
  return text.replace(/\r\n|\r|\n/g, '\n    ');
}

/** One window as text: one line per message or tapback, each as `[time] Name: text`. */
export function renderWindow(window: ChatWindow, contacts: Contacts): string {
  return window.lines
    .map(line => `[${timeOf(line.ts)}] ${displayName(line.author, contacts)}: ${bodyOf(line, window)}`)
    .join('\n');
}

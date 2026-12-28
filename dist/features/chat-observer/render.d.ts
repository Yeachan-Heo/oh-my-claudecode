import type { Contacts } from './contacts.js';
import type { ChatWindow } from './windows.js';
/**
 * The name written before a line. A known address takes its name from the contacts file. A phone number without a
 * name is written as its last four digits, so a full number is never stored by accident.
 */
export declare function displayName(author: string, contacts: Contacts): string;
/** One window as text: one line per message or tapback, each as `[time] Name: text`. */
export declare function renderWindow(window: ChatWindow, contacts: Contacts): string;

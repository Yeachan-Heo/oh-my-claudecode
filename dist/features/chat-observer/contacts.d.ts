/** Address (phone number, email or Slack id) to the name written before its lines. */
export type Contacts = Record<string, string>;
/**
 * Reads `contacts.json`, an object of address to name. A missing file means no names; a file that is not such an
 * object is an error, so a typo never silently turns every name into a phone ending.
 */
export declare function loadContacts(file: string): Contacts;

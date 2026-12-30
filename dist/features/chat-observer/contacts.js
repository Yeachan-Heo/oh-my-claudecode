import { existsSync, readFileSync } from 'node:fs';
/**
 * Reads `contacts.json`, an object of address to name. A missing file means no names; a file that is not such an
 * object is an error, so a typo never silently turns every name into a phone ending.
 */
export function loadContacts(file) {
    if (!existsSync(file))
        return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('contacts file must hold a JSON object of address to name');
    }
    const contacts = {};
    for (const [address, name] of Object.entries(parsed)) {
        if (typeof name !== 'string')
            throw new Error('contacts file must map each address to a string name');
        contacts[address] = name;
    }
    return contacts;
}

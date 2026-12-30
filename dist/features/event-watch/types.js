/** A collector failure that ends the watcher with an error (for example gh is not logged in). */
export class FatalWatchError extends Error {
    constructor(message) {
        super(message);
        this.name = 'FatalWatchError';
    }
}

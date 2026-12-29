// Loosely typed: the registry is exercised with invalid input by its tests, and its callers test the filter for null.
export function registerCommandFilter(filter: any): void;
export function filterFor(command: string): any;
export function commandFilters(): any[];
export function runCommandFilter(command: string, text: string, options?: { defaultOnly?: boolean }): any;

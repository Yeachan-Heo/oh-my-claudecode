/**
 * Only *.instructions.md files under .github/instructions are rules. The
 * directory check compared against a forward-slash path, so on Windows, where
 * path.join() builds backslash paths, every .md file in the directory was
 * injected. Listed in ci.yml `test-windows` so a Windows runner exercises it.
 */
export {};
//# sourceMappingURL=finder-github-instructions.test.d.ts.map
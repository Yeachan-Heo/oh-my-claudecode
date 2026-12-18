# Debt Dimensions

Nine dimensions. Each section says what to look for, how to search for it, and what evidence a finding needs. Every finding, in every dimension, needs `file:line:col` and the quoted line. A finding without that citation is dropped.

## 1. Architecture decay

Modules that cross boundaries they should not cross: a leaf utility importing a feature, a feature reaching into another feature's internals, import cycles, and one module that everything depends on and that does many jobs.

Search: list imports that cross the top-level directories of `src/`. Use `lsp_find_references` on exported symbols of suspected hub modules to count their callers and the callers' areas.

Evidence required: `file:line:col` of the import, the quoted line, and the boundary it crosses.

## 2. Inconsistency

The same concern solved two ways: two retry helpers, two config readers, two error shapes, two naming schemes for one concept. Inconsistency costs readers time on every visit.

Search: look for helpers with similar names in different folders, and for the same call shape written with different conventions. Use `ast_grep_search` to find each shape and compare them.

Evidence required: `file:line:col` for both variants, the quoted lines, and which variant the rest of the area uses.

## 3. Type debt

Escape hatches that hide what the types know: `any`, `as unknown as`, non-null assertions on values that can be absent, `@ts-ignore` and `@ts-expect-error` without a reason, and return types widened to a union that callers must re-check.

Search: `ast_grep_search` for assertions and `any`. Run `lsp_diagnostics_directory` on the hot zones to see what the compiler already reports.

Evidence required: `file:line:col` of the escape hatch and the quoted line, plus the value it hides.

## 4. Test debt

Tests that cannot fail, tests that were switched off, and tests that pin the wrong thing: `.skip` and `.only` left behind, assertions missing from a test body, mocks of the unit under test, large snapshots nobody reads, and fixtures copied per test.

Search: `search` for `it.skip`, `describe.skip`, `.only(`, and `toMatchSnapshot`. Read each hit's test body.

Evidence required: `file:line:col` of the test name and the quoted line, plus what the test fails to check.

## 5. Dependencies and configuration

Unused dependencies, scripts that name files which no longer exist, duplicated configuration keys, and version pins that block the rest.

Search: compare each `package.json` script target with the file system. Search the source for each dependency name to find unused ones.

Evidence required: `file:line:col` of the manifest entry or script line, and the quoted line, plus the check that shows it unused or broken.

## 6. Performance

Synchronous file reads on a request path, caches with no bound, repeated parsing of the same file inside a loop, and network or child-process calls with no timeout.

Search: `search` for `readFileSync`, `execSync`, and `setInterval`. Read the call path for each hit to see whether it runs per request or once.

Evidence required: `file:line:col` of the call and the quoted line, plus the path that makes it hot.

## 7. Error handling

Empty `catch` blocks, catches that return a default and hide the cause, errors compared by message text, `finally` blocks that swallow errors, and promises started without a handler.

Search: `search` for `catch {`, `catch (e) {}`, and `.catch(() =>`. Read each handler body.

Evidence required: `file:line:col` of the handler and the quoted line, plus what the caller now cannot learn.

## 8. Security hygiene

Shell commands assembled by string concatenation, secrets in code or fixtures, paths built from input without a containment check, dynamic code evaluation, and files created with broad permissions.

Search: `search` for `exec(`, `spawn(` with a string argument, `eval(`, and `chmod`. Trace one input path for each hit.

Evidence required: `file:line:col` of the sink and the quoted line, plus the input that reaches it.

## 9. Documentation drift

Docs that name a flag, command, or environment variable the code no longer has, and examples that would not run as written. Compare each claim with the source line that backs it.

Search: list flags and commands the docs name, then search the source for each. Read the parser or schema line when a name does not match.

Evidence required: `file:line:col` of the doc line and the quoted line, plus the source line it contradicts.

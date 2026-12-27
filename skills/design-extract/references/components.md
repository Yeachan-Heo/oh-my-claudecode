# Components

Find components in code, one framework at a time. Record what the code declares; do not infer what it might do.

## Search

- **React** (`.tsx`, `.jsx`, `.ts`, `.js`): `ast_grep_search` with `language` set to `tsx` (or `typescript` or `javascript`). Match function and arrow components that return JSX. Read props from the parameter type or an `interface`.
- **Vue** (`.vue`) and **Svelte** (`.svelte`): `ast_grep_search` does not parse these languages. Use text search for `defineProps` in `<script setup>` (Vue) and `export let` in the script block (Svelte). Mark those records with confidence 0.60, because the text match is not a parse.
- Skip `node_modules`, `dist`, `build`, and test files (`*.test.*`, `*.spec.*`). Keep stories: they show the intended variants.

## Record

For each component:

- `name`, `framework`, `file` (repository-relative, forward slashes)
- `props`: name, declared type, required or optional. Write `unknown` for a type you cannot read; never guess it.
- `variants`: members of a union type on a prop, such as `variant: 'primary' | 'ghost'`
- `states`: state names the code handles, such as `disabled`, `loading`, `error`, `empty`, `selected`, `expanded`. Take them from props or from branches in the code.
- `usages`: number of files that import the component (a text search for the import path is enough)
- `confidence`: 0.95 for a component the AST matched, 0.60 for a text match

## Output

- `10_design/components.json`: array of records, sorted by `file`, then `name`
- `10_design/components.csv`: header `name,framework,file,props,variants,states,usages,confidence`; quote any field that contains a comma

Components that share a name in two files are two records. Do not merge them.

/**
 * Definitions and identifier references of one source file, read with the native ast-grep runtime.
 *
 * The definitions are walked table driven per language family: a node kind that is not in the table is skipped. The
 * references are found with one findAll per file over the identifier kinds of each language (IDENTIFIER_KINDS): the walk
 * over every node object of a file is what the native runtime cannot release (see collectRefs).
 * The module keeps no cache; callers decide when to parse again.
 */

import { createHash } from "crypto";
import { readFileSync, statSync } from "fs";
import { extname } from "path";
import { EXT_TO_LANG, getSgModule, toLangEnum } from "../tools/ast-tools.js";
import { maskSecrets } from "../../scripts/lib/jev-mask.mjs";

type SgNode = import("@ast-grep/napi").SgNode;

export type SymbolKind =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "struct"
  | "enum"
  | "const";

export interface SymbolDef {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  signature: string;
  parent?: string;
}

export interface SymbolRef {
  name: string;
  line: number;
}

export interface FileSymbols {
  path: string;
  lang: string;
  mtimeMs: number;
  size: number;
  sha256: string;
  defs: SymbolDef[];
  refs: SymbolRef[];
}

export interface ExtractSymbolsOptions {
  /** ast-grep language name; overrides the extension of the file. */
  lang?: string;
  /** Text to parse instead of the file content. The file must still exist, its stat is read. */
  source?: string;
}

const SIGNATURE_MAX = 120;
const REF_MIN_LENGTH = 3;

/** Symbol kind of a declaration node; undefined skips it. `parent` is the enclosing owner name. */
type DeclKind = (node: SgNode, parent: string | undefined) => SymbolKind | undefined;

interface LangRules {
  decls: Record<string, DeclKind>;
  /** Nodes walked with the same owner name as their parent. */
  containers: ReadonlySet<string>;
  /** Nodes whose children belong to a named owner (class, trait, impl). */
  members: ReadonlySet<string>;
  /** Owner name for a node, when it is not the node's name field (Go receiver, Rust impl type). */
  ownerName?: (node: SgNode) => string | undefined;
}

const fixed =
  (kind: SymbolKind): DeclKind =>
  () =>
    kind;

// A function inside a class, trait or impl is a method.
const functionOrMethod: DeclKind = (_node, parent) => (parent === undefined ? "function" : "method");

const TS_RULES: LangRules = {
  decls: {
    function_declaration: fixed("function"),
    generator_function_declaration: fixed("function"),
    class_declaration: fixed("class"),
    abstract_class_declaration: fixed("class"),
    interface_declaration: fixed("interface"),
    type_alias_declaration: fixed("type"),
    enum_declaration: fixed("enum"),
    // A method outside a class body is an object literal member, not a symbol.
    method_definition: (_node, parent) => (parent === undefined ? undefined : "method"),
  },
  containers: new Set(["program", "export_statement", "class_body"]),
  members: new Set(["class_declaration", "abstract_class_declaration"]),
};

const PY_RULES: LangRules = {
  decls: {
    function_definition: functionOrMethod,
    class_definition: fixed("class"),
  },
  containers: new Set(["module", "block", "decorated_definition"]),
  members: new Set(["class_definition"]),
};

const GO_RULES: LangRules = {
  decls: {
    function_declaration: fixed("function"),
    method_declaration: fixed("method"),
    type_spec: (node) => {
      const kind = node.field("type")?.kind();
      if (kind === "struct_type") return "struct";
      if (kind === "interface_type") return "interface";
      return "type";
    },
  },
  containers: new Set(["source_file", "type_declaration"]),
  members: new Set(),
  ownerName: (node) => (node.kind() === "method_declaration" ? goReceiverType(node) : undefined),
};

const RUST_RULES: LangRules = {
  decls: {
    function_item: functionOrMethod,
    struct_item: fixed("struct"),
    enum_item: fixed("enum"),
    trait_item: fixed("interface"),
    type_item: fixed("type"),
    const_item: fixed("const"),
  },
  containers: new Set(["source_file", "declaration_list"]),
  members: new Set(["trait_item", "impl_item"]),
  ownerName: (node) => (node.kind() === "impl_item" ? rustImplType(node) : undefined),
};

const RULES_BY_LANG: Record<string, LangRules> = {
  javascript: TS_RULES,
  typescript: TS_RULES,
  tsx: TS_RULES,
  python: PY_RULES,
  go: GO_RULES,
  rust: RUST_RULES,
};

/** Languages that extractSymbols indexes. */
export const SYMBOL_LANGUAGES: readonly string[] = Object.keys(RULES_BY_LANG);

/**
 * The node kinds of the grammar that end in `identifier`, per language: the references of a file. The list is the one the
 * grammar of @ast-grep/napi 0.31.1 has (kind names checked with sg.kind), and a test checks that every one of them is a kind
 * of its language. A kind that the grammar has and this list does not will not be a reference.
 */
export const IDENTIFIER_KINDS: Record<string, readonly string[]> = {
  javascript: ['identifier', 'private_property_identifier', 'property_identifier', 'shorthand_property_identifier', 'statement_identifier'],
  typescript: [
    'identifier',
    'nested_identifier',
    'nested_type_identifier',
    'private_property_identifier',
    'property_identifier',
    'shorthand_property_identifier',
    'statement_identifier',
    'type_identifier',
  ],
  tsx: [
    'identifier',
    'nested_identifier',
    'nested_type_identifier',
    'private_property_identifier',
    'property_identifier',
    'shorthand_property_identifier',
    'statement_identifier',
    'type_identifier',
  ],
  python: ['identifier'],
  go: ['blank_identifier', 'field_identifier', 'identifier', 'package_identifier', 'type_identifier'],
  rust: ['field_identifier', 'identifier', 'scoped_identifier', 'scoped_type_identifier', 'shorthand_field_identifier', 'type_identifier'],
};

/** `(s *Store)` and `(s *Store[T])` name the type Store. */
function goReceiverType(node: SgNode): string | undefined {
  const receiver = node.field("receiver")?.text();
  return receiver?.match(/([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*$/)?.[1];
}

/** `Cache`, `&Cache`, `crate::Cache` and `Foo<T>` name the types Cache and Foo. */
function rustImplType(node: SgNode): string | undefined {
  const type = node.field("type")?.text().trim();
  return type?.match(/([A-Za-z_]\w*)(?:<.*>)?$/)?.[1];
}

function makeDef(node: SgNode, name: string, kind: SymbolKind, parent: string | undefined): SymbolDef {
  const range = node.range();
  const firstLine = node.text().split("\n", 1)[0].trim().replace(/\s*\{$/, "");
  const def: SymbolDef = {
    name,
    kind,
    line: range.start.line + 1,
    endLine: range.end.line + 1,
    // Masked before the cut, so a secret cut by the length limit is not left as a fragment that the masker cannot read.
    signature: maskSecrets(firstLine).slice(0, SIGNATURE_MAX),
  };
  if (parent !== undefined) def.parent = parent;
  return def;
}

/** The export statement around a declaration, so the signature keeps its `export` keyword. */
function declarationNode(node: SgNode): SgNode {
  const parent = node.parent();
  return parent?.kind() === "export_statement" ? parent : node;
}

/** The names a destructuring pattern binds; default values and renamed keys are not among them. */
function boundNames(pattern: SgNode | null | undefined): string[] {
  switch (pattern?.kind()) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      return [pattern.text()];
    case "object_pattern":
    case "array_pattern":
    case "rest_pattern":
      return pattern.children().flatMap(boundNames);
    case "pair_pattern":
      return boundNames(pattern.field("value"));
    case "assignment_pattern":
    case "object_assignment_pattern":
      return boundNames(pattern.field("left"));
    default:
      return [];
  }
}

// `const f = () => ...` is a function; any other top-level `const` is a constant.
function collectConsts(declaration: SgNode, out: SymbolDef[]): void {
  if (declaration.children()[0]?.text() !== "const") return;
  for (const declarator of declaration.children()) {
    if (declarator.kind() !== "variable_declarator") continue;
    const id = declarator.field("name");
    if (id?.kind() !== "identifier") {
      // Exported names are definitions. Unexported ones are mostly `require` imports, defined elsewhere.
      if (declaration.parent()?.kind() === "export_statement") {
        for (const bound of boundNames(id)) out.push(makeDef(declarationNode(declaration), bound, "const", undefined));
      }
      continue;
    }
    const name = id.text();
    const valueKind = declarator.field("value")?.kind();
    const isFunction = valueKind === "arrow_function" || valueKind === "function_expression" || valueKind === "function";
    out.push(makeDef(declarationNode(declaration), name, isFunction ? "function" : "const", undefined));
  }
}

function collectDefs(node: SgNode, rules: LangRules, owner: string | undefined, out: SymbolDef[]): void {
  for (const child of node.children()) {
    const kind = child.kind();
    if (rules.containers.has(kind)) {
      collectDefs(child, rules, owner, out);
      continue;
    }
    if (kind === "lexical_declaration") {
      if (owner === undefined) collectConsts(child, out);
      continue;
    }
    const declare = rules.decls[kind];
    if (declare) {
      const name = child.field("name")?.text();
      const declaredOwner = rules.ownerName?.(child) ?? owner;
      const symbolKind = declare(child, declaredOwner);
      if (name !== undefined && symbolKind !== undefined) {
        out.push(makeDef(declarationNode(child), name, symbolKind, declaredOwner));
      }
    }
    if (rules.members.has(kind)) {
      const memberOwner = rules.ownerName?.(child) ?? child.field("name")?.text();
      collectDefs(child, rules, memberOwner, out);
    }
  }
}

/**
 * The identifiers of a file, in document order. One findAll per file returns only the matching nodes, so the runtime creates an
 * object for each reference, not for each node of the tree. The walk through children() made one object per node (about 110
 * thousand for a 400 KB file); @ast-grep/napi 0.31.1 does not release those objects, and the process ends with a segfault
 * (Linux x64, Node 20 and 22, clean install). The kinds are those of IDENTIFIER_KINDS.
 *
 * A match inside an earlier match is not a reference of its own: the walk did not look inside a match (a nested_type_identifier
 * such as `NodeJS.ProcessEnv` is one reference), and findAll returns the inner nodes too, so they are left out here.
 */
function collectRefs(root: SgNode, identifiers: readonly string[], out: SymbolRef[]): void {
  let end: { line: number; column: number } | undefined;
  for (const node of root.findAll({ rule: { any: identifiers.map((kind) => ({ kind })) } })) {
    const range = node.range();
    if (end !== undefined && comparePosition(range.start, end) < 0) continue;
    end = range.end;
    const name = node.text();
    if (name.length >= REF_MIN_LENGTH) out.push({ name, line: range.start.line + 1 });
  }
}

function comparePosition(a: { line: number; column: number }, b: { line: number; column: number }): number {
  return a.line - b.line || a.column - b.column;
}

/**
 * Definitions and references of one file.
 *
 * @returns null for a language without symbol rules and when the ast-grep runtime is not installed.
 * @throws when the file cannot be read.
 */
export async function extractSymbols(
  filePath: string,
  opts: ExtractSymbolsOptions = {},
): Promise<FileSymbols | null> {
  const lang = opts.lang ?? EXT_TO_LANG[extname(filePath).toLowerCase()];
  const rules = lang === undefined ? undefined : RULES_BY_LANG[lang];
  if (lang === undefined || rules === undefined) return null;

  const sg = await getSgModule();
  if (!sg) return null;

  const stats = statSync(filePath);
  const content = opts.source ?? readFileSync(filePath, "utf-8");
  const root = sg.parse(toLangEnum(sg, lang), content).root();

  const defs: SymbolDef[] = [];
  collectDefs(root, rules, undefined, defs);
  const refs: SymbolRef[] = [];
  collectRefs(root, IDENTIFIER_KINDS[lang], refs);

  return {
    path: filePath,
    lang,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    sha256: createHash("sha256").update(content).digest("hex"),
    defs,
    refs,
  };
}

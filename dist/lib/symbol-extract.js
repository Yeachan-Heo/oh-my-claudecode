/**
 * Definitions and identifier references of one source file, read with the native ast-grep runtime.
 *
 * The walk is table driven per language family: a node kind that is not in the table is skipped.
 * The module keeps no cache; callers decide when to parse again.
 */
import { createHash } from "crypto";
import { readFileSync, statSync } from "fs";
import { extname } from "path";
import { EXT_TO_LANG, getSgModule, toLangEnum } from "../tools/ast-tools.js";
import { maskSecrets } from "../../scripts/lib/jev-mask.mjs";
const SIGNATURE_MAX = 120;
const REF_MIN_LENGTH = 3;
const fixed = (kind) => () => kind;
// A function inside a class, trait or impl is a method.
const functionOrMethod = (_node, parent) => (parent === undefined ? "function" : "method");
const TS_RULES = {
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
const PY_RULES = {
    decls: {
        function_definition: functionOrMethod,
        class_definition: fixed("class"),
    },
    containers: new Set(["module", "block", "decorated_definition"]),
    members: new Set(["class_definition"]),
};
const GO_RULES = {
    decls: {
        function_declaration: fixed("function"),
        method_declaration: fixed("method"),
        type_spec: (node) => {
            const kind = node.field("type")?.kind();
            if (kind === "struct_type")
                return "struct";
            if (kind === "interface_type")
                return "interface";
            return "type";
        },
    },
    containers: new Set(["source_file", "type_declaration"]),
    members: new Set(),
    ownerName: (node) => (node.kind() === "method_declaration" ? goReceiverType(node) : undefined),
};
const RUST_RULES = {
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
const RULES_BY_LANG = {
    javascript: TS_RULES,
    typescript: TS_RULES,
    tsx: TS_RULES,
    python: PY_RULES,
    go: GO_RULES,
    rust: RUST_RULES,
};
/** Languages that extractSymbols indexes. */
export const SYMBOL_LANGUAGES = Object.keys(RULES_BY_LANG);
/** `(s *Store)` and `(s *Store[T])` name the type Store. */
function goReceiverType(node) {
    const receiver = node.field("receiver")?.text();
    return receiver?.match(/([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*$/)?.[1];
}
/** `Cache`, `&Cache`, `crate::Cache` and `Foo<T>` name the types Cache and Foo. */
function rustImplType(node) {
    const type = node.field("type")?.text().trim();
    return type?.match(/([A-Za-z_]\w*)(?:<.*>)?$/)?.[1];
}
function makeDef(node, name, kind, parent) {
    const range = node.range();
    const firstLine = node.text().split("\n", 1)[0].trim().replace(/\s*\{$/, "");
    const def = {
        name,
        kind,
        line: range.start.line + 1,
        endLine: range.end.line + 1,
        // Masked before the cut, so a secret cut by the length limit is not left as a fragment that the masker cannot read.
        signature: maskSecrets(firstLine).slice(0, SIGNATURE_MAX),
    };
    if (parent !== undefined)
        def.parent = parent;
    return def;
}
/** The export statement around a declaration, so the signature keeps its `export` keyword. */
function declarationNode(node) {
    const parent = node.parent();
    return parent?.kind() === "export_statement" ? parent : node;
}
// `const f = () => ...` is a function; any other top-level `const` is a constant.
function collectConsts(declaration, out) {
    if (declaration.children()[0]?.text() !== "const")
        return;
    for (const declarator of declaration.children()) {
        if (declarator.kind() !== "variable_declarator")
            continue;
        const name = declarator.field("name")?.text();
        if (!name)
            continue;
        const valueKind = declarator.field("value")?.kind();
        const isFunction = valueKind === "arrow_function" || valueKind === "function_expression" || valueKind === "function";
        out.push(makeDef(declarationNode(declaration), name, isFunction ? "function" : "const", undefined));
    }
}
function collectDefs(node, rules, owner, out) {
    for (const child of node.children()) {
        const kind = child.kind();
        if (rules.containers.has(kind)) {
            collectDefs(child, rules, owner, out);
            continue;
        }
        if (kind === "lexical_declaration") {
            if (owner === undefined)
                collectConsts(child, out);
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
function collectRefs(node, out) {
    for (const child of node.children()) {
        if (child.kind().endsWith("identifier")) {
            const name = child.text();
            if (name.length >= REF_MIN_LENGTH)
                out.push({ name, line: child.range().start.line + 1 });
        }
        else {
            collectRefs(child, out);
        }
    }
}
/**
 * Definitions and references of one file.
 *
 * @returns null for a language without symbol rules and when the ast-grep runtime is not installed.
 * @throws when the file cannot be read.
 */
export async function extractSymbols(filePath, opts = {}) {
    const lang = opts.lang ?? EXT_TO_LANG[extname(filePath).toLowerCase()];
    const rules = lang === undefined ? undefined : RULES_BY_LANG[lang];
    if (lang === undefined || rules === undefined)
        return null;
    const sg = await getSgModule();
    if (!sg)
        return null;
    const stats = statSync(filePath);
    const content = opts.source ?? readFileSync(filePath, "utf-8");
    const root = sg.parse(toLangEnum(sg, lang), content).root();
    const defs = [];
    collectDefs(root, rules, undefined, defs);
    const refs = [];
    collectRefs(root, refs);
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

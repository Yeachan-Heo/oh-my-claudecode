import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { DEPRECATED_ROLE_ALIASES } from '../../features/delegation-routing/types.js';
import { parseJsonc } from '../../utils/jsonc.js';
// @ts-expect-error -- .mjs helper without a declaration file
import { loadBrowserProfiles } from '../../../scripts/lib/browser-profiles.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCHEMA_PATH = join(REPO_ROOT, 'docs', 'schemas', 'omc.schema.json');

// Paths the type walk reaches through the team block but the schema intentionally does not list:
// `orchestrator` takes only `model`.
const ORCHESTRATOR_EXTRA_FIELD = /roleRouting\.orchestrator\.(?!model$)/;
// `finalize` and `browser` have their own checks below.
const SEPARATELY_CHECKED = /^\.(finalize|browser)(\.|$)/;

const DOC_FILES = [
  'docs/GETTING-STARTED.md',
  'docs/settings-schema.md',
  'docs/quality-gates-configuration.md',
  'SECURITY.md',
];

// Type aliases, not interfaces: ajv.compile takes an object with an index signature, which only aliases satisfy.
type SchemaNode = {
  $ref?: string;
  anyOf?: SchemaNode[];
  properties?: Record<string, SchemaNode>;
  patternProperties?: Record<string, SchemaNode>;
  additionalProperties?: boolean | SchemaNode;
  items?: SchemaNode;
};

type SchemaDocument = SchemaNode & {
  definitions: Record<string, SchemaNode>;
};

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as SchemaDocument;

function schemaPaths(doc: SchemaDocument, node: SchemaNode, prefix: string, out: Set<string>): void {
  if (node.$ref !== undefined) {
    const target = doc.definitions[node.$ref.replace('#/definitions/', '')];
    if (target === undefined) throw new Error(`unknown $ref ${node.$ref}`);
    schemaPaths(doc, target, prefix, out);
    return;
  }
  for (const sub of node.anyOf ?? []) schemaPaths(doc, sub, prefix, out);
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    const path = `${prefix}.${name}`;
    out.add(path);
    schemaPaths(doc, child, path, out);
  }
  if (typeof node.additionalProperties === 'object') {
    schemaPaths(doc, node.additionalProperties, `${prefix}.*`, out);
  }
  if (node.items !== undefined) schemaPaths(doc, node.items, `${prefix}[]`, out);
}

const PRIMITIVE_FLAGS = ts.TypeFlags.StringLike
  | ts.TypeFlags.NumberLike
  | ts.TypeFlags.BooleanLike
  | ts.TypeFlags.Undefined
  | ts.TypeFlags.Null;

// Names only: literal values, enum members and string-tagged providers are not compared.
function typePaths(checker: ts.TypeChecker, type: ts.Type, prefix: string, out: Set<string>): void {
  for (const member of type.isUnion() ? type.types : [type]) {
    if (member.flags & PRIMITIVE_FLAGS) continue;
    // `string & { brand }` is a provider name, not an object with fields.
    if (member.isIntersection() && member.types.some((part) => part.flags & ts.TypeFlags.String)) continue;
    const indexes = checker.getIndexInfosOfType(member);
    const items = indexes.find((info) => info.keyType.flags & ts.TypeFlags.Number);
    if (items !== undefined) {
      typePaths(checker, items.type, `${prefix}[]`, out);
      continue;
    }
    for (const prop of checker.getPropertiesOfType(member)) {
      const path = `${prefix}.${prop.name}`;
      out.add(path);
      typePaths(checker, checker.getTypeOfSymbol(prop), path, out);
    }
    for (const info of indexes) typePaths(checker, info.type, `${prefix}.*`, out);
  }
}

function exportedType(program: ts.Program, file: string, name: string): ts.Type {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(join(REPO_ROOT, file));
  if (source === undefined) throw new Error(`${file} is not in the program`);
  const moduleSymbol = checker.getSymbolAtLocation(source);
  if (moduleSymbol === undefined) throw new Error(`${file} has no module symbol`);
  const symbol = checker.getExportsOfModule(moduleSymbol).find((exported) => exported.getName() === name);
  if (symbol === undefined) throw new Error(`${name} is not exported from ${file}`);
  return checker.getDeclaredTypeOfSymbol(symbol);
}

function typeNameSet(): Set<string> {
  const { config } = ts.readConfigFile(join(REPO_ROOT, 'tsconfig.json'), ts.sys.readFile);
  const options = ts.parseJsonConfigFileContent(config, ts.sys, REPO_ROOT).options;
  const program = ts.createProgram(
    [
      join(REPO_ROOT, 'src/shared/types.ts'),
      join(REPO_ROOT, 'src/lib/security-config.ts'),
      join(REPO_ROOT, 'src/config/loader.ts'),
    ],
    { ...options, noEmit: true },
  );
  const checker = program.getTypeChecker();
  const out = new Set<string>();
  typePaths(checker, exportedType(program, 'src/shared/types.ts', 'PluginConfig'), '', out);
  typePaths(checker, exportedType(program, 'src/lib/security-config.ts', 'SecurityConfig'), '.security', out);
  typePaths(checker, exportedType(program, 'src/config/loader.ts', 'UserVerifyPrConfig'), '.verifyPr', out);
  out.add('.security');
  out.add('.verifyPr');
  return new Set([...out].filter((path) => !ORCHESTRATOR_EXTRA_FIELD.test(path)));
}

function schemaNameSet(doc: SchemaDocument): Set<string> {
  const out = new Set<string>();
  schemaPaths(doc, doc, '', out);
  return new Set([...out].filter((path) => !SEPARATELY_CHECKED.test(path)));
}

// The string array assigned to `const <name> = [...]` in a source file, read as text: the .mjs files have no types.
function constArray(file: string, name: string): string[] {
  const text = readFileSync(join(REPO_ROOT, file), 'utf8');
  const match = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(text);
  if (match === null) throw new Error(`${name} is not declared in ${file}`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
}

function sortedKeys(object: Record<string, unknown>): string[] {
  return Object.keys(object).sort();
}

const ajv = new Ajv({ strict: false, allErrors: true });
const validate = ajv.compile(schema);

function failures(data: unknown): string[] {
  validate(data);
  return (validate.errors ?? []).map((error) => error.keyword);
}

describe('omc.schema.json', () => {
  it('lists the same config field names as the types and the readers', () => {
    const fromTypes = typeNameSet();
    const fromSchema = schemaNameSet(schema);
    const inTypesOnly = [...fromTypes].filter((path) => !fromSchema.has(path)).sort();
    const inSchemaOnly = [...fromSchema].filter((path) => !fromTypes.has(path)).sort();

    expect({ inTypesOnly, inSchemaOnly }).toEqual({ inTypesOnly: [], inSchemaOnly: [] });
  }, 120_000);

  it('finalize keys match the finalize readers', () => {
    expect(sortedKeys(schema.definitions.finalize.properties ?? {})).toEqual(
      [...constArray('scripts/lib/finalize-config.mjs', 'FINALIZE_KEYS')].sort(),
    );
    expect(sortedKeys(schema.definitions.finalizeCommand.properties ?? {})).toEqual(
      [...constArray('scripts/lib/finalize-receipts.mjs', 'COMMAND_KEYS')].sort(),
    );
  });

  it('browser profile keys match the profile loader, without name', async () => {
    const profiles = (await loadBrowserProfiles('{"browser":{"profiles":{"x":{}}}}')) as Map<string, object>;
    const loaded = sortedKeys(profiles.get('x') as Record<string, unknown>).filter((key) => key !== 'name');

    expect(loaded).toEqual(sortedKeys(schema.definitions.browserProfile.properties ?? {}));
  });

  it('deprecated role aliases are the patternProperties of team.roleRouting', () => {
    const patterns = Object.keys(schema.definitions.teamRoleRouting.patternProperties ?? {});
    const names = patterns.flatMap((pattern) => pattern.slice(2, -2).split('|')).sort();

    expect(names).toEqual(Object.keys(DEPRECATED_ROLE_ALIASES).sort());
  });

  it('accepts the documented shapes', () => {
    expect(validate({ $schema: 'x', agents: { executor: { model: 'opus' } } })).toBe(true);
    expect(validate({ team: { roleRouting: { reviewer: { provider: 'codex' } } } })).toBe(true);
  });

  // Fields the loader fills from defaults or from the other config layer: the editor must not underline them.
  it('accepts partial objects that defaults or the other layer complete', () => {
    expect(validate({ externalModels: { fallbackPolicy: { allowCrossProvider: true } } })).toBe(true);
    expect(validate({ autopilot: { execution: 'team', verification: { maxIterations: 20 } } })).toBe(true);
    expect(validate({ routing: { agentOverrides: { architect: { tier: 'MEDIUM' } } } })).toBe(true);
    expect(validate({ delegationRouting: { roles: { explore: { model: 'haiku' } } } })).toBe(true);
    expect(validate({ externalModels: { rolePreferences: { explore: { model: 'haiku' } } } })).toBe(true);
  });

  it('rejects unknown keys, values outside an enum and orchestrator fields other than model', () => {
    expect(failures({ agent: {} })).toContain('additionalProperties');
    expect(failures({ companyContext: { onError: 'boom' } })).toContain('enum');
    expect(failures({ team: { roleRouting: { orchestrator: { provider: 'claude' } } } })).toContain(
      'additionalProperties',
    );
  });

  it('every jsonc example in the documentation validates', () => {
    for (const file of DOC_FILES) {
      const text = readFileSync(join(REPO_ROOT, file), 'utf8');
      const blocks = [...text.matchAll(/```jsonc\r?\n([\s\S]*?)```/g)].map((match) => match[1]);
      expect(blocks.length, `${file} has jsonc examples`).toBeGreaterThan(0);
      for (const block of blocks) {
        const data = parseJsonc(block);
        expect(validate(data), `${file}: ${JSON.stringify(validate.errors)}`).toBe(true);
      }
    }
  });
});

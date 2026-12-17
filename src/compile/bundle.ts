import { basename, dirname, resolve } from "node:path";
import ts from "typescript";
import { toTypeScript } from "../schema.js";
import type { Json, JsonSchema, PinnedTool } from "../types.js";

/** Ambient types every workflow is written against. No imports: a workflow is one file. */
export const CONTEXT_TYPES = `
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The TypeScript type of a JSON Schema literal. */
type FromSchema<S> =
  S extends { readonly const: infer C } ? C
  : S extends { readonly enum: readonly (infer E)[] } ? E
  : S extends { readonly anyOf: readonly (infer U)[] } ? FromSchema<U>
  : S extends { readonly type: "string" } ? string
  : S extends { readonly type: "number" | "integer" } ? number
  : S extends { readonly type: "boolean" } ? boolean
  : S extends { readonly type: "null" } ? null
  : S extends { readonly type: "array"; readonly items: infer I } ? FromSchema<I>[]
  : S extends { readonly type: "object"; readonly properties: infer P } ? {
      -readonly [K in keyof P as K extends RequiredKeys<S, P> ? K : never]: FromSchema<P[K]>;
    } & { -readonly [K in keyof P as K extends RequiredKeys<S, P> ? never : K]?: FromSchema<P[K]> }
  : any;
/** A property with a default is always present by the time the script runs. */
type RequiredKeys<S, P> =
  | (S extends { readonly required: readonly (infer R)[] } ? R : never)
  | { [K in keyof P]: P[K] extends { readonly default: unknown } ? K : never }[keyof P];

type InputOf<S> = FromSchema<S>;

interface WorkflowContext {
  /** Durable tool calls. Finished calls are never repeated, even after a crash. */
  tools: Tools;
  /** One AI judgment with a typed answer. The only place a model runs. */
  llm<const S>(request: { name: string; task: string; input?: unknown; schema: S }): Promise<FromSchema<S>>;
  /** Pauses the run, for as long as it takes, until a person decides. */
  approval(request: { title: string; details?: unknown }): Promise<{ approved: boolean; by: string; note: string | null }>;
  /** Hands one step back to a full agent, limited to this workflow's tools. */
  agent<const S = undefined>(request: { name: string; task: string; context?: unknown; schema?: S }): Promise<S extends undefined ? string : FromSchema<S>>;
  log(...parts: unknown[]): void;
}
`;

export function toolTypes(permissions: PinnedTool[], descriptions: Record<string, string | undefined> = {}): string {
  const servers = new Map<string, string[]>();
  for (const tool of permissions) {
    const dot = tool.name.indexOf(".");
    const server = tool.name.slice(0, dot);
    const doc = descriptions[tool.name]?.replace(/\*\//g, "").replace(/\s+/g, " ").trim();
    const entry = `${doc ? `    /** ${doc}${tool.effect === "write" ? " (write)" : ""} */\n` : ""}    ${JSON.stringify(tool.name.slice(dot + 1))}(args: ${indent(toTypeScript(tool.inputSchema))}): Promise<${indent(toTypeScript(tool.outputSchema))}>;`;
    servers.set(server, [...(servers.get(server) ?? []), entry]);
  }
  return `interface Tools {\n${[...servers].map(([server, entries]) => `  ${JSON.stringify(server)}: {\n${entries.join("\n")}\n  };`).join("\n")}\n}\n`;
}

const indent = (text: string): string => text.replace(/\n/g, "\n    ");

export interface CompiledModule {
  js: string;
  inputSchema: JsonSchema;
}

/** Type-checks, lints and transpiles a workflow. Returns every problem, worded for whoever fixes it. */
export function buildModule(source: string, declarations: string): { module: CompiledModule; problems: [] } | { module: null; problems: string[] } {
  const problems = [...lint(source), ...typecheck(source, declarations)];
  let inputSchema: JsonSchema | null = null;
  try {
    inputSchema = readInputSchema(source);
  } catch (error) {
    problems.push((error as Error).message);
  }
  if (problems.length || !inputSchema) return { module: null, problems };
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, removeComments: true },
  });
  return { module: { js: outputText, inputSchema }, problems: [] };
}

function typecheck(source: string, declarations: string): string[] {
  const options: ts.CompilerOptions = {
    strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, lib: ["lib.es2022.d.ts"], types: [], skipLibCheck: true,
  };
  const files: Record<string, string> = { "/workflow.ts": source, "/context.d.ts": `${CONTEXT_TYPES}\n${declarations}\ndeclare const console: { log(...parts: unknown[]): void };` };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  // The two files above and TypeScript's own library, and nothing else on this machine: a type can name any path
  // (`typeof import("/srv/app/settings")`, `/// <reference path>`), and what it resolves to comes back in an error.
  const library = resolve(dirname(ts.getDefaultLibFilePath(options)));
  const ours = (name: string) => resolve(dirname(name)) === library && /^lib\.[a-z0-9.]+\.d\.ts$/.test(basename(name));
  host.getSourceFile = (name, version) => (files[name] !== undefined ? ts.createSourceFile(name, files[name], version) : ours(name) ? getSourceFile(name, version) : undefined);
  host.fileExists = (name) => files[name] !== undefined || (ours(name) && fileExists(name));
  host.readFile = (name) => files[name] ?? (ours(name) ? readFile(name) : undefined);
  host.directoryExists = () => false;
  host.getDirectories = () => [];
  host.realpath = (name) => name;
  const program = ts.createProgram(Object.keys(files), options, host);
  return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    if (!diagnostic.file || diagnostic.start === undefined) return text;
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    return `${diagnostic.file.fileName.slice(1)}:${line + 1} TS${diagnostic.code}: ${text}`;
  });
}

const BANNED_GLOBALS = new Set(["eval", "Function", "fetch", "process", "require", "globalThis", "setTimeout", "setInterval", "Intl", "XMLHttpRequest", "WebAssembly"]);
const BANNED_METHODS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString", "localeCompare"]);

/** Rules that keep a script portable and replayable. The sandbox enforces isolation; this explains it early. */
function lint(source: string): string[] {
  const file = ts.createSourceFile("workflow.ts", source, ts.ScriptTarget.ES2022, true);
  const problems: string[] = [];
  const report = (node: ts.Node, message: string) =>
    problems.push(`workflow.ts:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${message}`);
  let hasDefault = false;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
      report(node, "a workflow is one file and cannot import");
    }
    if (ts.isIdentifier(node) && BANNED_GLOBALS.has(node.text) && !isNameOnly(node)) report(node, `${node.text} is not available in a workflow`);
    if (ts.isPropertyAccessExpression(node) && BANNED_METHODS.has(node.name.text)) report(node, `${node.name.text} depends on the machine's locale; format it by hand`);
    if (ts.isFunctionDeclaration(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) hasDefault = true;
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (file.referencedFiles.length || file.typeReferenceDirectives.length || file.libReferenceDirectives.length) {
    problems.push("workflow.ts:1 a workflow is one file and cannot reference another: remove the /// <reference> line");
  }
  if (!hasDefault) problems.push("workflow.ts must `export default async function run(input, { tools, llm, approval, agent })`");
  return problems;
}

/** `x.process` and `{ process: 1 }` only mention the name. */
function isNameOnly(node: ts.Identifier): boolean {
  const { parent } = node;
  return (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isPropertyAssignment(parent) && parent.name === node)
    || ts.isPropertySignature(parent) || ts.isJSDoc(parent);
}

/** Reads `export const inputSchema = {…}` as data. The module is never executed to learn its schema. */
export function readInputSchema(source: string): JsonSchema {
  const file = ts.createSourceFile("workflow.ts", source, ts.ScriptTarget.ES2022, true);
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === "inputSchema" && declaration.initializer) {
        return literal(declaration.initializer) as JsonSchema;
      }
    }
  }
  throw new Error("workflow.ts must `export const inputSchema = { type: \"object\", … } as const`");
}

function literal(node: ts.Expression): Json {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return literal(node.expression);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) return -Number(literal(node.operand));
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(node.properties.map((property) => {
      if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) throw new Error("inputSchema must be a plain literal");
      return [ts.isIdentifier(property.name) ? property.name.text : (property.name as ts.StringLiteral).text, literal(property.initializer)];
    }));
  }
  throw new Error("inputSchema must be a plain literal: no variables, calls or spreads");
}

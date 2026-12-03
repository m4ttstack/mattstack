import { createHash } from 'node:crypto';
import type * as TS from 'typescript';

import { LIB_FILES } from './libs.generated.ts';

export type Diagnostic = { line: number; column: number; message: string };

export type CompileResult =
  { ok: true; js: string } | { ok: false; diagnostics: Diagnostic[] };

export type Signature = { params: string[]; returns: string };

const HEADER_PREFIX = '// source-sha256: ';
const CODE_FILE = '/code.ts';
const TYPES_FILE = '/code-api.d.ts';
const CHECK_FILE = '/code-signature.ts';

// A literal require, so a bundle carries TypeScript but evaluates it only
// when the first compile or check needs it.
let loaded: typeof TS | undefined;
function ts(): typeof TS {
  loaded ??= require('typescript') as typeof TS;
  return loaded;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function sourceHashOf(js: string): string | null {
  const first = js.slice(0, js.indexOf('\n') >>> 0);
  if (!first.startsWith(HEADER_PREFIX)) return null;
  const hash = first.slice(HEADER_PREFIX.length).trim();
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

export function compileCode(source: string): CompileResult {
  const t = ts();
  const file = t.createSourceFile(
    CODE_FILE,
    source,
    t.ScriptTarget.ES2020,
    true
  );
  const refused = moduleShapeDiagnostics(t, file);
  if (refused.length > 0) return { ok: false, diagnostics: refused };
  const output = t.transpileModule(source, {
    fileName: CODE_FILE,
    reportDiagnostics: true,
    compilerOptions: {
      module: t.ModuleKind.CommonJS,
      target: t.ScriptTarget.ES2020,
      strict: true,
    },
  });
  const syntax = (output.diagnostics ?? []).map(d => toDiagnostic(t, d));
  if (syntax.length > 0) return { ok: false, diagnostics: syntax };
  return {
    ok: true,
    js: `${HEADER_PREFIX}${sha256(source)}\n${output.outputText}`,
  };
}

// Team code is one module with one default export and nothing else that
// crosses a module boundary: the sandbox has no loader, and a named export
// is never read.
function moduleShapeDiagnostics(
  t: typeof TS,
  file: TS.SourceFile
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const at = (node: TS.Node, message: string) => {
    const { line, character } = file.getLineAndCharacterOfPosition(
      node.getStart(file)
    );
    out.push({ line: line + 1, column: character + 1, message });
  };
  let defaults = 0;
  const countDefault = (statement: TS.Statement) => {
    defaults += 1;
    if (defaults > 1) at(statement, 'Team code has one export default.');
  };
  for (const statement of file.statements) {
    if (
      t.isImportDeclaration(statement) ||
      t.isImportEqualsDeclaration(statement)
    ) {
      at(
        statement,
        'Team code cannot import. Everything it needs comes in as arguments.'
      );
    } else if (t.isExportDeclaration(statement)) {
      at(statement, 'Team code exports only its default function.');
    } else if (t.isExportAssignment(statement)) {
      if (statement.isExportEquals)
        at(statement, 'Use export default, not export =.');
      else countDefault(statement);
    } else if (t.canHaveModifiers(statement)) {
      const modifiers = t.getModifiers(statement) ?? [];
      const exported = modifiers.some(
        m => m.kind === t.SyntaxKind.ExportKeyword
      );
      const isDefault = modifiers.some(
        m => m.kind === t.SyntaxKind.DefaultKeyword
      );
      if (exported && !isDefault)
        at(statement, 'Team code exports only its default function.');
      if (exported && isDefault) countDefault(statement);
    }
  }
  // A directive that turns the type check off would let a save through
  // that the check exists to refuse. Comments come from the tree, so the
  // same words in a string are never read as one.
  const seen = new Set<number>();
  const directives = (node: TS.Node) => {
    const ranges = [
      ...(t.getLeadingCommentRanges(file.text, node.pos) ?? []),
      ...(t.getTrailingCommentRanges(file.text, node.end) ?? []),
    ];
    for (const range of ranges) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      const text = file.text.slice(range.pos, range.end);
      if (!/@ts-(nocheck|ignore|expect-error)\b/.test(text)) continue;
      const { line, character } = file.getLineAndCharacterOfPosition(range.pos);
      out.push({
        line: line + 1,
        column: character + 1,
        message: 'Team code cannot turn off the type check.',
      });
    }
    // getChildren, not forEachChild: a comment can sit before a token (the
    // dot of a property access) that only getChildren visits.
    for (const child of node.getChildren(file)) directives(child);
  };
  directives(file);
  directives(file.endOfFileToken);
  // The sandbox runs the CommonJS output inside a plain function, where a
  // top-level await is a syntax error at load.
  const visit = (node: TS.Node, inFunction = false) => {
    const topAwait =
      !inFunction &&
      (t.isAwaitExpression(node) ||
        (t.isForOfStatement(node) && node.awaitModifier !== undefined) ||
        (t.isVariableDeclarationList(node) &&
          (node.flags & t.NodeFlags.AwaitUsing) === t.NodeFlags.AwaitUsing));
    if (topAwait) at(node, 'Team code cannot await outside a function.');
    const importCall =
      t.isCallExpression(node) &&
      node.expression.kind === t.SyntaxKind.ImportKeyword;
    const importMeta =
      t.isMetaProperty(node) &&
      node.keywordToken === t.SyntaxKind.ImportKeyword;
    if (importCall || importMeta)
      at(
        node,
        'Team code cannot import. Everything it needs comes in as arguments.'
      );
    const inside = inFunction || t.isFunctionLike(node);
    t.forEachChild(node, child => visit(child, inside));
  };
  visit(file);
  return out;
}

function toDiagnostic(
  t: typeof TS,
  d: TS.Diagnostic,
  at?: { line: number; column: number }
): Diagnostic {
  const message = t.flattenDiagnosticMessageText(d.messageText, '\n');
  if (at) return { ...at, message };
  if (d.file && d.start !== undefined) {
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
    return { line: line + 1, column: character + 1, message };
  }
  return { line: 1, column: 1, message };
}

const libSourceFiles = new Map<string, TS.SourceFile>();
function libSourceFile(t: typeof TS, name: string): TS.SourceFile {
  let file = libSourceFiles.get(name);
  if (!file) {
    file = t.createSourceFile(
      `/${name}`,
      LIB_FILES[name]!,
      t.ScriptTarget.ES2020,
      true
    );
    libSourceFiles.set(name, file);
  }
  return file;
}

function defaultExportPosition(
  t: typeof TS,
  file: TS.SourceFile
): { line: number; column: number } | null {
  for (const statement of file.statements) {
    const isDefault =
      (t.isExportAssignment(statement) && !statement.isExportEquals) ||
      (t.canHaveModifiers(statement) &&
        (t.getModifiers(statement) ?? []).some(
          m => m.kind === t.SyntaxKind.DefaultKeyword
        ));
    if (isDefault) {
      const { line, character } = file.getLineAndCharacterOfPosition(
        statement.getStart(file)
      );
      return { line: line + 1, column: character + 1 };
    }
  }
  return null;
}

export function checkCode(
  source: string,
  types: string,
  signature: Signature
): Diagnostic[] {
  const t = ts();
  const codeFile = t.createSourceFile(
    CODE_FILE,
    source,
    t.ScriptTarget.ES2020,
    true
  );
  const exportAt = defaultExportPosition(t, codeFile);
  if (!exportAt)
    return [
      {
        line: 1,
        column: 1,
        message: 'Team code needs an export default function.',
      },
    ];

  const params = signature.params.map((type, i) => `p${i}: ${type}`).join(', ');
  const expected = `(${params}) => ${signature.returns}`;
  const checkSource = `import fn from './code';\nconst signature: ${expected} = fn;\nexport {};\n`;
  const files = new Map<string, TS.SourceFile>([
    [CODE_FILE, codeFile],
    [
      TYPES_FILE,
      t.createSourceFile(TYPES_FILE, types, t.ScriptTarget.ES2020, true),
    ],
    [
      CHECK_FILE,
      t.createSourceFile(CHECK_FILE, checkSource, t.ScriptTarget.ES2020, true),
    ],
  ]);
  const libNames = Object.keys(LIB_FILES);
  const options: TS.CompilerOptions = {
    noLib: true,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: t.ScriptTarget.ES2020,
    module: t.ModuleKind.ESNext,
    moduleResolution: t.ModuleResolutionKind.Bundler,
    types: [],
  };
  const lookup = (name: string): TS.SourceFile | undefined => {
    const own = files.get(name);
    if (own) return own;
    const base = name.slice(name.lastIndexOf('/') + 1);
    return base in LIB_FILES ? libSourceFile(t, base) : undefined;
  };
  const host: TS.CompilerHost = {
    getSourceFile: lookup,
    getDefaultLibFileName: () => '/lib.es2020.d.ts',
    getDefaultLibLocation: () => '/',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getDirectories: () => [],
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: name => lookup(name) !== undefined,
    readFile: name => lookup(name)?.text,
    directoryExists: () => true,
  };
  const program = t.createProgram({
    rootNames: [
      ...libNames.map(name => `/${name}`),
      TYPES_FILE,
      CODE_FILE,
      CHECK_FILE,
    ],
    options,
    host,
  });
  const out: Diagnostic[] = [];
  for (const d of [
    ...program.getSyntacticDiagnostics(codeFile),
    ...program.getSemanticDiagnostics(codeFile),
  ])
    out.push(toDiagnostic(t, d));
  for (const d of program.getSemanticDiagnostics(files.get(CHECK_FILE)))
    out.push({
      ...exportAt,
      message: `The default export must be ${expected}. ${t.flattenDiagnosticMessageText(d.messageText, ' ')}`,
    });
  for (const d of program.getSemanticDiagnostics(files.get(TYPES_FILE)))
    out.push({
      line: 1,
      column: 1,
      message: `The code API types do not check: ${toDiagnostic(t, d).message}`,
    });
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}

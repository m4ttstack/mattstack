import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

import type { Signature } from './codeApi';

export { monaco };

let configured = false;
let typesLib: { text: string; lib: monaco.IDisposable } | null = null;

/** Matches the server's check: strict, ES2020 lib only, ES modules. */
function configure() {
  if (configured) return;
  configured = true;
  (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
    getWorker: (_id: string, label: string) =>
      label === 'typescript' || label === 'javascript'
        ? new tsWorker()
        : new editorWorker(),
  };
  const ts = monaco.languages.typescript;
  ts.typescriptDefaults.setCompilerOptions({
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    strict: true,
    noEmit: true,
    allowNonTsExtensions: true,
    lib: ['es2020'],
  });
}

/** The board's code API types, shared by every code model. */
export function setTypes(text: string) {
  configure();
  if (typesLib?.text === text) return;
  typesLib?.lib.dispose();
  typesLib = {
    text,
    lib: monaco.languages.typescript.typescriptDefaults.addExtraLib(
      text,
      'file:///code-api.d.ts'
    ),
  };
}

const short = (key: string) => key.slice(key.lastIndexOf('.') + 1);

export const codeUri = (key: string) =>
  monaco.Uri.parse(`file:///team/${short(key)}.ts`);

const checkUri = (key: string) =>
  monaco.Uri.parse(`file:///team/__signature_${short(key)}.ts`);

export const expectedType = (sig: Signature) =>
  `(${sig.params.map((t, i) => `p${i}: ${t}`).join(', ')}) => ${sig.returns}`;

/**
 * The key's model, plus a model the editor never shows that assigns the
 * default export to the declared function type, as the server's check does,
 * so a wrong return type is caught even with the annotation deleted.
 */
export function modelsFor(key: string, sig: Signature, text: string) {
  configure();
  const uri = codeUri(key);
  const model =
    monaco.editor.getModel(uri) ??
    monaco.editor.createModel(text, 'typescript', uri);
  const check = `import fn from './${short(key)}';\nconst signature: ${expectedType(sig)} = fn;\nexport {};\n`;
  const hidden = monaco.editor.getModel(checkUri(key));
  if (hidden) hidden.setValue(check);
  else monaco.editor.createModel(check, 'typescript', checkUri(key));
  return { model, checkUri: checkUri(key) };
}

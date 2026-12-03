import type { MonacoApi } from '@mattstack/app-kit/lazy';

import type { Signature } from './codeApi';

let typesLib: { text: string; lib: { dispose(): void } } | null = null;

/** Matches the server's check: strict, ES2020 lib only, ES modules. */
export function configureTypeScript(api: MonacoApi) {
  const ts = api.languages.typescript;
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
export function setTypes(api: MonacoApi, text: string) {
  if (typesLib?.text === text) return;
  typesLib?.lib.dispose();
  typesLib = {
    text,
    lib: api.languages.typescript.typescriptDefaults.addExtraLib(
      text,
      'file:///code-api.d.ts'
    ),
  };
}

const short = (key: string) => key.slice(key.lastIndexOf('.') + 1);

export const codePath = (key: string) => `file:///team/${short(key)}.ts`;

const checkPath = (key: string) => `file:///team/__signature_${short(key)}.ts`;

export const expectedType = (sig: Signature) =>
  `(${sig.params.map((t, i) => `p${i}: ${t}`).join(', ')}) => ${sig.returns}`;

/**
 * A model the editor never shows that assigns the key's default export to
 * the declared function type, as the server's check does, so a wrong
 * return type is caught even with the annotation deleted.
 */
export function signatureModel(api: MonacoApi, key: string, sig: Signature) {
  const uri = api.Uri.parse(checkPath(key));
  const check = `import fn from './${short(key)}';\nconst signature: ${expectedType(sig)} = fn;\nexport {};\n`;
  const hidden = api.editor.getModel(uri);
  if (hidden) hidden.setValue(check);
  else api.editor.createModel(check, 'typescript', uri);
  return uri;
}

const RECHECK_MS = 300;

/**
 * Monaco revalidates only the model that changed, never the hidden model
 * that imports it, so its signature markers would go stale. After each edit
 * the hidden model is rewritten with a fresh round number, which makes
 * Monaco check it again against the current source.
 */
export function recheckSignatureOnEdit(
  api: MonacoApi,
  source: { onDidChangeContent(listener: () => void): { dispose(): void } },
  checkUri: ReturnType<MonacoApi['Uri']['parse']>
): () => void {
  let round = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sub = source.onDidChangeContent(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const hidden = api.editor.getModel(checkUri);
      if (!hidden) return;
      round += 1;
      const body = hidden.getValue().replace(/\n\/\/ round \d+\n$/, '\n');
      hidden.setValue(`${body}\n// round ${round}\n`);
    }, RECHECK_MS);
  });
  return () => {
    clearTimeout(timer);
    sub.dispose();
  };
}

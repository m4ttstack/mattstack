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

/** A CSS colour as the hex Monaco's theme API requires. */
function hex(css: string, alpha = 1): string {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return '#000000';
  ctx.fillStyle = css;
  const v = ctx.fillStyle;
  const rgba = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(v);
  const [r, g, b, a] = rgba
    ? [+rgba[1]!, +rgba[2]!, +rgba[3]!, rgba[4] === undefined ? 1 : +rgba[4]]
    : [
        parseInt(v.slice(1, 3), 16),
        parseInt(v.slice(3, 5), 16),
        parseInt(v.slice(5, 7), 16),
        1,
      ];
  const to = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}${to(a * alpha * 255)}`;
}

/**
 * VS Code's own `vs` / `vs-dark` syntax colours, on the console's surfaces:
 * the editor, gutter and active line take the page's tokens so the editor
 * reads like the kit's other inputs. Rebuilt per scheme from the live CSS.
 */
export function themeFor(dark: boolean): string {
  const css = getComputedStyle(document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim();
  const body = hex(read('--mantine-color-body'));
  const dimmed = hex(read('--mantine-color-dimmed'));
  const text = hex(read('--mantine-color-text'));
  const accent = read('--mantine-primary-color-filled');
  const name = dark ? 'console-dark' : 'console-light';
  monaco.editor.defineTheme(name, {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': body,
      'editorGutter.background': body,
      'editorLineNumber.foreground': dimmed,
      'editorLineNumber.activeForeground': text,
      'editor.lineHighlightBackground': hex(accent, dark ? 0.1 : 0.06),
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': hex(dimmed, 0.25),
      'editorIndentGuide.activeBackground1': hex(dimmed, 0.5),
      'editorWidget.background': body,
      'editorHoverWidget.background': body,
      'editorSuggestWidget.background': body,
      focusBorder: '#00000000',
      // The kit's CodeMirror draws lint marks on the same role tokens.
      'editorError.foreground': hex(read('--tk-text-bad-vivid')),
      'editorWarning.foreground': hex(read('--tk-text-warn-vivid')),
    },
  });
  return name;
}

export const MONO_FONT =
  '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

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

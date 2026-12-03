import type * as monaco from 'monaco-editor';

type Model = monaco.editor.ITextModel;

/** The part of Monaco's api a model's lifetime touches. */
export type ModelApi = {
  Uri: { parse(value: string): monaco.Uri };
  editor: {
    getModel(uri: monaco.Uri): Model | null;
    createModel(value: string, language?: string, uri?: monaco.Uri): Model;
  };
};

/**
 * The editor's model: the one kept at `path`, so a remount reuses it, or a
 * fresh one with no path, which `release` disposes, since nothing else can
 * find it again.
 */
export function acquireModel(
  api: ModelApi,
  value: string,
  language: string,
  path?: string
): { model: Model; release: () => void } {
  const uri = path ? api.Uri.parse(path) : undefined;
  const kept = uri ? api.editor.getModel(uri) : null;
  const model = kept ?? api.editor.createModel(value, language, uri);
  if (model.getValue() !== value) model.setValue(value);
  return {
    model,
    release: () => {
      if (!uri) model.dispose();
    },
  };
}

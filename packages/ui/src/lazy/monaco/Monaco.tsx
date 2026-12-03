import { lazy } from 'react';

import { LazyLoader } from '@mattstack/app-kit/core';
import type { MonacoApi, MonacoBaseProps, MonacoEditor } from './Monaco.Base';

const MonacoLazy = lazy(() => import('./Monaco.Base'));

export type MonacoProps = MonacoBaseProps;
export type { MonacoApi, MonacoEditor };

/**
 * Monaco, VS Code's editor, lazily loaded behind `React.lazy` so
 * `monaco-editor` and its editor and TypeScript workers stay out of the
 * app's entry bundle until this first renders. The kit owns the worker
 * wiring, the theme (VS Code's syntax colours on the kit's surfaces), the
 * font and the grow-with-content height; `beforeMount` and `onMount` hand
 * over Monaco's API for language setup, markers and the like.
 */
export function Monaco(props: MonacoProps) {
  return (
    <LazyLoader minHeight={props.minHeight ?? 200}>
      <MonacoLazy {...props} />
    </LazyLoader>
  );
}

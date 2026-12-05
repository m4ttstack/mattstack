// Built into a bundle by src/code/bundle.test.ts and run from a folder with
// no node_modules: prints `ok` when the board's default sources and one
// default function travel in the bundle.
import { DEFAULT_SOURCES } from '../src/code/defaults-text.generated.ts';
import turn from '../src/code/defaults/turn.ts';
import { CODE_KEYS } from '../src/code/types.ts';

const missing = Object.keys(CODE_KEYS).filter(
  key => typeof DEFAULT_SOURCES[key] !== 'string' || DEFAULT_SOURCES[key] === ''
);
if (missing.length > 0) {
  console.error(
    `code bundle probe: no default source for ${missing.join(', ')}`
  );
  process.exit(1);
}
if (typeof turn !== 'function') {
  console.error('code bundle probe: the turn default is not a function');
  process.exit(1);
}
console.log('ok');

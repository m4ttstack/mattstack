import raw from '../../../brand/brand.json' with { type: 'json' };
import { deriveBrand, type Brand, type BrandFile } from '../src/index.ts';

/**
 * The committed brand with some name lists replaced, for tests of a lookup
 * that takes a brand. A new frozen value each call; the live brand is untouched.
 */
export function fixtureBrand(
  over: Partial<
    Pick<BrandFile, 'nextNames' | 'previousNames' | 'previousRepos'>
  >
): Brand {
  const { $schema: _editorOnly, ...file } = raw as BrandFile & {
    $schema?: string;
  };
  return deriveBrand({ ...file, ...over });
}

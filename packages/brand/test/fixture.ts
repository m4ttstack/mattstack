import raw from '../../../brand/brand.json' with { type: 'json' };
import { deriveBrand, type Brand, type BrandFile } from '../src/index.ts';

/**
 * The committed brand with its name or name lists replaced, for tests of a lookup
 * that takes a brand. A new frozen value each call; the live brand is untouched.
 */
export function fixtureBrand(
  over: Partial<
    Pick<
      BrandFile,
      'name' | 'displayName' | 'nextNames' | 'previousNames' | 'previousRepos'
    >
  >
): Brand {
  return deriveBrand({ ...(raw as BrandFile), ...over });
}

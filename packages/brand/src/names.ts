// The brand for bundles that only need names (browser pages, mod hooks): no zod.
// The committed brand/brand.json is validated by index.ts, which rt and the guard test load.
import raw from '../../../brand/brand.json' with { type: 'json' };
import { derive, type BrandFile } from './derive.ts';

export type { Brand, BrandFile, Flavor } from './derive.ts';

export const brand = derive(raw as BrandFile);

import { z } from 'zod';

import raw from '../../../brand/brand.json' with { type: 'json' };
import { derive, type Brand, type BrandFile } from './derive.ts';

const NAME = /^[a-z][a-z0-9]*$/;
const name = z
  .string()
  .regex(NAME, 'lowercase letters and digits, starting with a letter');

export const BrandFileSchema = z
  .strictObject({
    $schema: z.string().optional(),
    name,
    displayName: z.string().min(1),
    repo: z.strictObject({ owner: z.string().min(1), name: z.string().min(1) }),
    assets: z.string().min(1),
    previousNames: z.array(name),
    previousRepos: z.array(z.string().min(1)),
    nextNames: z.array(name),
  })
  .superRefine((f, ctx) => {
    if (f.displayName.toLowerCase() !== f.name) {
      ctx.addIssue({
        code: 'custom',
        path: ['displayName'],
        message: `must be "${f.name}" in some case`,
      });
    }
    for (const n of f.nextNames) {
      if (n === f.name)
        ctx.addIssue({
          code: 'custom',
          path: ['nextNames'],
          message: `"${n}" is the current name`,
        });
    }
    for (const n of f.previousNames) {
      if (n === f.name)
        ctx.addIssue({
          code: 'custom',
          path: ['previousNames'],
          message: `"${n}" is the current name`,
        });
      if (f.nextNames.includes(n)) {
        ctx.addIssue({
          code: 'custom',
          path: ['previousNames'],
          message: `"${n}" is also in nextNames`,
        });
      }
    }
    for (const key of [
      'nextNames',
      'previousNames',
      'previousRepos',
    ] as const) {
      const seen = new Set<string>();
      for (const n of f[key]) {
        if (seen.has(n))
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `"${n}" is listed twice`,
          });
        seen.add(n);
      }
    }
    if (f.previousRepos.includes(f.repo.name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['previousRepos'],
        message: `"${f.repo.name}" is the current repo`,
      });
    }
  });

export type { Brand, BrandFile, Flavor } from './derive.ts';

// The schema and the hand-written BrandFile must agree exactly, optional fields included.
type SchemaFile = Omit<z.infer<typeof BrandFileSchema>, '$schema'>;
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const _agrees: Equals<SchemaFile, BrandFile> = true;
void _agrees;

export function validateBrandFile(input: unknown): BrandFile {
  const result = BrandFileSchema.safeParse(input);
  if (result.success) {
    const { $schema: _editorOnly, ...file } = result.data;
    return file;
  }
  const issues = result.error.issues.map(
    i => `${i.path.join('.') || '(root)'}: ${i.message}`
  );
  throw new Error(`brand/brand.json is invalid: ${issues.join('; ')}`);
}

export function deriveBrand(input: BrandFile): Brand {
  return derive(validateBrandFile(input));
}

export const brand: Brand = deriveBrand(raw as BrandFile);

/**
 * The brand of a checkout at another ref, from the text of its brand/brand.json.
 * Fields a newer ref added are dropped, since only the names matter here. A ref
 * from before the file existed (text null) predates every rename, so it carries
 * the first name and repo the product shipped under.
 */
export function checkoutBrand(
  text: string | null,
  current: Brand = brand
): Brand {
  if (text !== null) {
    const f = JSON.parse(text) as BrandFile;
    return deriveBrand({
      name: f.name,
      displayName: f.displayName,
      repo: f.repo,
      assets: f.assets,
      previousNames: f.previousNames,
      previousRepos: f.previousRepos,
      nextNames: f.nextNames,
    });
  }
  const first = current.previousNames[0];
  return deriveBrand({
    name: first ?? current.name,
    displayName: first ?? current.displayName,
    repo: {
      owner: current.repo.owner,
      name: current.previousRepos[0] ?? current.repo.name,
    },
    assets: current.assets,
    previousNames: [],
    previousRepos: [],
    nextNames: [],
  });
}

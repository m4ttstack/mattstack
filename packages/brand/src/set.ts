/**
 * An asset set is one look: brand/<set>/set.json picks the code variants and
 * slots, and tokens.json holds each surface's palettes. Read from disk at call
 * time and never imported by index.ts or names.ts, so no bundle embeds a set.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';

import { BRAND_REPO_ROOT, brandAssetsDir } from './node.ts';

/** The splash marks the tray draws. Brand.swift's enum is generated from this list. */
export const SPLASH_VARIANTS = ['stack'] as const;
/** The menu bar marks the tray draws. Brand.swift's enum is generated from this list. */
export const MENU_BAR_VARIANTS = ['wordmark'] as const;
export const SURFACES = ['home', 'join', 'docs'] as const;
export type Surface = (typeof SURFACES)[number];

export const SetFileSchema = z.strictObject({
  $schema: z.string().optional(),
  name: z.string().min(1),
  splash: z.enum(SPLASH_VARIANTS),
  menuBar: z.enum(MENU_BAR_VARIANTS),
  docsLogo: z
    .string()
    .regex(/^docs\/[A-Za-z0-9._-]+\.png$/, 'a .png file under docs/'),
  slots: z.strictObject({ og: z.boolean(), favicon: z.boolean() }),
});

export type AssetSet = Omit<z.infer<typeof SetFileSchema>, '$schema'>;

export type TokenValue = string | { value: string; note: string };

const TokenValueSchema = z.union([
  z.string().min(1),
  z.strictObject({ value: z.string().min(1), note: z.string().min(1) }),
]);
const PaletteSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9-]*$/, 'lowercase words joined by hyphens'),
  TokenValueSchema
);
const SurfaceSchema = z
  .strictObject({ light: PaletteSchema, dark: PaletteSchema })
  .superRefine((s, ctx) => {
    const only = (a: object, b: object) =>
      Object.keys(a).filter(k => !(k in b));
    for (const k of only(s.light, s.dark))
      ctx.addIssue({
        code: 'custom',
        path: ['dark'],
        message: `has no "${k}", which light has`,
      });
    for (const k of only(s.dark, s.light))
      ctx.addIssue({
        code: 'custom',
        path: ['light'],
        message: `has no "${k}", which dark has`,
      });
  });

export const TokensFileSchema = z.strictObject({
  $schema: z.string().optional(),
  surfaces: z.strictObject({
    home: SurfaceSchema,
    join: SurfaceSchema,
    docs: SurfaceSchema,
  }),
});

export type TokensFile = Omit<z.infer<typeof TokensFileSchema>, '$schema'>;

function readValid<S extends z.ZodType>(
  dir: string,
  file: string,
  schema: S
): z.infer<S> {
  const rel = relative(BRAND_REPO_ROOT, dir);
  const path = join(dir, file);
  if (!existsSync(join(dir, 'set.json')))
    throw new Error(`${rel} is not an asset set: it has no set.json`);
  if (!existsSync(path)) throw new Error(`${rel} has no ${file}`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(
      `${rel}/${file} is not valid JSON: ${(err as Error).message}`
    );
  }
  const result = schema.safeParse(json);
  if (result.success) return result.data;
  const issues = result.error.issues.map(
    i => `${i.path.join('.') || '(root)'}: ${i.message}`
  );
  throw new Error(`${rel}/${file} is invalid: ${issues.join('; ')}`);
}

export function readAssetSet(dir: string = brandAssetsDir()): AssetSet {
  const { $schema: _editorOnly, ...set } = readValid(
    dir,
    'set.json',
    SetFileSchema
  );
  return set;
}

export function readTokens(dir: string = brandAssetsDir()): TokensFile {
  const { $schema: _editorOnly, ...tokens } = readValid(
    dir,
    'tokens.json',
    TokensFileSchema
  );
  return tokens;
}

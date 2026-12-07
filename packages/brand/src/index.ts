import { z } from "zod";
import raw from "../../../brand/brand.json" with { type: "json" };

const NAME = /^[a-z][a-z0-9]*$/;
const name = z.string().regex(NAME, "lowercase letters and digits, starting with a letter");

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
      ctx.addIssue({ code: "custom", path: ["displayName"], message: `must be "${f.name}" in some case` });
    }
    for (const n of f.nextNames) {
      if (n === f.name) ctx.addIssue({ code: "custom", path: ["nextNames"], message: `"${n}" is the current name` });
    }
    for (const n of f.previousNames) {
      if (n === f.name) ctx.addIssue({ code: "custom", path: ["previousNames"], message: `"${n}" is the current name` });
      if (f.nextNames.includes(n)) {
        ctx.addIssue({ code: "custom", path: ["previousNames"], message: `"${n}" is also in nextNames` });
      }
    }
    for (const key of ["nextNames", "previousNames", "previousRepos"] as const) {
      const seen = new Set<string>();
      for (const n of f[key]) {
        if (seen.has(n)) ctx.addIssue({ code: "custom", path: [key], message: `"${n}" is listed twice` });
        seen.add(n);
      }
    }
    if (f.previousRepos.includes(f.repo.name)) {
      ctx.addIssue({ code: "custom", path: ["previousRepos"], message: `"${f.repo.name}" is the current repo` });
    }
  });

export type BrandFile = Omit<z.infer<typeof BrandFileSchema>, "$schema">;
export type Flavor = "prod" | "dev";

export interface Brand extends Omit<BrandFile, "repo" | "previousNames" | "previousRepos" | "nextNames"> {
  repo: Readonly<BrandFile["repo"]>;
  previousNames: readonly string[];
  previousRepos: readonly string[];
  nextNames: readonly string[];
  devName: string;
  repoSlug: string;
  feedUrl: string;
  allNames: readonly string[];
  allDevNames: readonly string[];
  allRepoNames: readonly string[];
  acceptedRepoNames: readonly string[];
  bundleName(f: Flavor): string;
  allBundleNames(f: Flavor): readonly string[];
  assetName(version: string): string;
}

export function validateBrandFile(input: unknown): BrandFile {
  const result = BrandFileSchema.safeParse(input);
  if (result.success) {
    const { $schema: _editorOnly, ...file } = result.data;
    return file;
  }
  const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  throw new Error(`brand/brand.json is invalid: ${issues.join("; ")}`);
}

export function deriveBrand(input: BrandFile): Brand {
  const file = validateBrandFile(input);
  const list = <T>(items: T[]): readonly T[] => Object.freeze(items);
  const devName = `${file.name}-dev`;
  const repoSlug = `${file.repo.owner}/${file.repo.name}`;
  const allNames = list([...file.nextNames, file.name, ...[...file.previousNames].reverse()]);
  const allDevNames = list(allNames.map((n) => `${n}-dev`));
  const allRepoNames = list([file.repo.name, ...[...file.previousRepos].reverse()]);
  const acceptedRepoNames = list([...new Set([...allRepoNames, ...allNames])]);
  return Object.freeze({
    ...file,
    repo: Object.freeze({ ...file.repo }),
    previousNames: list([...file.previousNames]),
    previousRepos: list([...file.previousRepos]),
    nextNames: list([...file.nextNames]),
    devName,
    repoSlug,
    feedUrl: `https://github.com/${repoSlug}/releases/latest/download/appcast.xml`,
    allNames,
    allDevNames,
    allRepoNames,
    acceptedRepoNames,
    bundleName: (f: Flavor) => `${f === "dev" ? devName : file.name}.app`,
    allBundleNames: (f: Flavor) => list((f === "dev" ? allDevNames : allNames).map((n) => `${n}.app`)),
    assetName: (version: string) => `${file.name}-${version}.zip`,
  } satisfies Brand);
}

export const brand: Brand = deriveBrand(raw as BrandFile);

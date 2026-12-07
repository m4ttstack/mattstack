export interface BrandFile {
  name: string;
  displayName: string;
  repo: { owner: string; name: string };
  assets: string;
  previousNames: string[];
  previousRepos: string[];
  nextNames: string[];
}

export type Flavor = 'prod' | 'dev';

export interface Brand extends Omit<
  BrandFile,
  'repo' | 'previousNames' | 'previousRepos' | 'nextNames'
> {
  repo: Readonly<BrandFile['repo']>;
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

/** Derives every name from the file. Does not validate: callers pass a file index.ts has validated, or the committed one. */
export function derive(input: BrandFile & { $schema?: string }): Brand {
  const { $schema: _editorOnly, ...file } = input;
  const list = <T>(items: T[]): readonly T[] => Object.freeze(items);
  const devName = `${file.name}-dev`;
  const repoSlug = `${file.repo.owner}/${file.repo.name}`;
  const allNames = list([
    ...file.nextNames,
    file.name,
    ...[...file.previousNames].reverse(),
  ]);
  const allDevNames = list(allNames.map(n => `${n}-dev`));
  const allRepoNames = list([
    file.repo.name,
    ...[...file.previousRepos].reverse(),
  ]);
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
    bundleName: (f: Flavor) => `${f === 'dev' ? devName : file.name}.app`,
    allBundleNames: (f: Flavor) =>
      list((f === 'dev' ? allDevNames : allNames).map(n => `${n}.app`)),
    assetName: (version: string) => `${file.name}-${version}.zip`,
  } satisfies Brand);
}

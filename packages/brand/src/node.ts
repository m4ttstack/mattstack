import { join, resolve } from "node:path";
import { brand } from "./index.ts";

export const BRAND_REPO_ROOT = resolve(import.meta.dir, "../../..");

export function brandAssetsDir(): string {
  return join(BRAND_REPO_ROOT, brand.assets);
}

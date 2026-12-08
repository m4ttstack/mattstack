import { brand } from '@mattstack/brand/names';
import { isPlatformManagedBy } from '../services/manager.ts';
import type { AppRecord } from './records.ts';

/** Manager ids are generic; display names make the 409 read like the product. */
export const MANAGER_DISPLAY: Record<string, string> = {
  rt: brand.displayName,
};

export const PLATFORM_REFUSAL = 'This is Deck itself: `deck uninstall`';

export type StructuralVerdict =
  | { ok: true }
  | {
      ok: false;
      status: 409;
      body: {
        error: 'managed';
        managedBy: string;
        message: string;
        escapeHatch: string;
      };
    };

/**
 * The managed-vs-user contract, enforced AT the API (ruled): the registrar owns
 * structure; operations stay universal and never come through here. `force` is
 * the documented escape hatch the 409 body advertises.
 */
export function authorizeStructural(
  record: Pick<AppRecord, 'name' | 'managedBy'>,
  caller: string,
  force: boolean
): StructuralVerdict {
  if (force || record.managedBy === caller) return { ok: true };
  const message = isPlatformManagedBy(record.managedBy)
    ? PLATFORM_REFUSAL
    : record.managedBy === 'user'
      ? `Managed by user: remove it from the board or \`deck remove ${record.name}\``
      : `Managed by ${MANAGER_DISPLAY[record.managedBy] ?? record.managedBy}: remove it anyway with \`deck remove ${record.name} --force\``;
  return {
    ok: false,
    status: 409,
    body: {
      error: 'managed',
      managedBy: record.managedBy,
      message,
      escapeHatch: '?force=true',
    },
  };
}

/** The daemon's login-expired attention gate (lib/daemon/login-recovery.ts):
    one per stuck pane, its Claude account in `meta.account`. */
export function isLoginGate(gate: {
  kind: string;
  meta?: Record<string, unknown>;
}): boolean {
  return (
    gate.kind === 'pane-attention' && gate.meta?.reason === 'login-expired'
  );
}

export function loginAccount(gate: { meta?: Record<string, unknown> }): string {
  const account = gate.meta?.account;
  return typeof account === 'string' ? account : 'default';
}

type GateLike = { kind: string; meta?: Record<string, unknown> };

/** One item per account, since a single login fixes every pane on it:
    keeps the first login gate of each account and every other item. */
export function collapseLogin<T>(
  items: T[],
  gateOf: (item: T) => GateLike
): T[] {
  return collapseLoginWithAliases(items, gateOf, () => '').kept;
}

/** collapseLogin, plus each dropped gate's id mapped to the id of the item
    kept for its account, so a link to a dropped gate still opens. */
export function collapseLoginWithAliases<T>(
  items: T[],
  gateOf: (item: T) => GateLike,
  idOf: (item: T) => string
): { kept: T[]; alias: Map<string, string> } {
  const keptByAccount = new Map<string, string>();
  const alias = new Map<string, string>();
  const kept = items.filter(item => {
    const gate = gateOf(item);
    if (!isLoginGate(gate)) return true;
    const account = loginAccount(gate);
    const first = keptByAccount.get(account);
    if (first === undefined) {
      keptByAccount.set(account, idOf(item));
      return true;
    }
    alias.set(idOf(item), first);
    return false;
  });
  return { kept, alias };
}

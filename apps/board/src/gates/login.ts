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
  const seen = new Set<string>();
  return items.filter(item => {
    const gate = gateOf(item);
    if (!isLoginGate(gate)) return true;
    const account = loginAccount(gate);
    if (seen.has(account)) return false;
    seen.add(account);
    return true;
  });
}

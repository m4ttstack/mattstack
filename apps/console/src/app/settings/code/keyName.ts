/** A code setting's own name, the key's last segment: `ready` for `board.code.ready`. */
export const keyName = (key: string) => key.slice(key.lastIndexOf('.') + 1);

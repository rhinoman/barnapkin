// Element merge rule, identical to Excalidraw's reconcileElements so the server
// and every browser converge on the same winner for concurrent edits.

export interface Versioned {
  id: string;
  version: number;
  versionNonce: number;
  index?: string | null;
}

/**
 * Whether `incoming` should replace `existing`: a higher version wins; on equal
 * versions the lower versionNonce wins. An identical element is not a change.
 */
export function incomingWins(incoming: Versioned, existing: Versioned | undefined): boolean {
  if (!existing) return true;
  if (incoming.version !== existing.version) return incoming.version > existing.version;
  return incoming.versionNonce < existing.versionNonce;
}

/**
 * Order by Excalidraw fractional index. Fractional indices compare correctly as
 * plain strings (not localeCompare). Elements without an index sort last; use a
 * stable sort so they keep their existing (e.g. file) order.
 */
export function compareByIndex(a: Versioned, b: Versioned): number {
  const ai = a.index ?? null;
  const bi = b.index ?? null;
  if (ai === bi) return 0;
  if (ai === null) return 1;
  if (bi === null) return -1;
  return ai < bi ? -1 : 1;
}

import { createHash } from 'node:crypto';

export interface MemoryWindow {
  threadId: string; epoch: number;
  entries: Record<string, { revision: string; turn: number }>;
}
// Bounded leases, not a permanent "already injected" set. Unknown native
// sliding-window behavior is covered by periodic refresh; confirmed compaction
// or a new thread invalidates every lease immediately.
export function selectMemoryWindow(material: Record<string, unknown[] | undefined>, previous: MemoryWindow | undefined,
  threadId: string | undefined, epoch: number, turn: number, explicit = false) {
  const entries: MemoryWindow['entries'] = previous && previous.threadId === threadId && previous.epoch === epoch
    ? Object.fromEntries(Object.entries(previous.entries).filter(([, entry]) => turn - entry.turn < 6)) : {};
  const selected: Record<string, unknown[] | undefined> = {};
  for (const [kind, rows] of Object.entries(material)) selected[kind] = rows?.filter(value => {
    const row = value as Record<string, any>;
    if (!row?.id) return true;
    const id = `${kind}:${row.id}`;
    const revision = String(row.revision ?? row.updatedAt ?? createHash('sha256').update(JSON.stringify(row)).digest('hex'));
    const protectedMemory = row.stable || row.protected || row.assertion === 'plan' || ['planned', 'ongoing'].includes(row.state);
    if (!explicit && !protectedMemory && entries[id]?.revision === revision) return false;
    entries[id] = { revision, turn }; return true;
  });
  return { selected, entries };
}

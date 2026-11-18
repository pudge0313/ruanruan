// Strength affects discoverability, never the truth/validity of a record. It is
// calculated at read time; retrieval itself does not reinforce anything.
export interface RetainedMemory {
  at?: number; updatedAt?: string; importance?: number; reinforcementCount?: number;
  lastReinforcedAt?: number; protected?: boolean;
}
export function memoryStrength(memory: RetainedMemory, now = Date.now()) {
  if (memory.protected) return 1;
  // Untyped legacy rows keep their old visibility until idle migration assigns
  // metadata. A code update must not silently erase years of existing memory.
  if (memory.importance === undefined) return 1;
  const importance = Math.max(0, Math.min(1, memory.importance));
  const halfLifeDays = (7 + 173 * importance ** 2)
    * (1 + Math.log2(1 + Math.min(32, memory.reinforcementCount ?? 0)));
  const at = memory.lastReinforcedAt ?? memory.at ?? (Date.parse(memory.updatedAt ?? '') || now);
  const ageDays = Math.max(0, now - at) / 86400000;
  return Math.max(0, Math.min(1, 2 ** (-ageDays / halfLifeDays)));
}

export interface ActiveGenerationEntry {
  projectId: string
  requestId: string
  toolId: string
  startedAt: number
}

export const ACTIVE_GENERATIONS_STORAGE_KEY = 'momai-docs:active-gen'

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function readActiveGenerations(storage: StorageLike | null | undefined): Record<string, ActiveGenerationEntry> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(ACTIVE_GENERATIONS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    if (Array.isArray(parsed)) return {}
    // Backward compatibility: legacy single entry stored directly.
    if (typeof parsed.requestId === 'string' && typeof parsed.projectId === 'string') {
      return { [parsed.requestId]: parsed as ActiveGenerationEntry }
    }
    const map: Record<string, ActiveGenerationEntry> = {}
    for (const [key, value] of Object.entries(parsed)) {
      const entry = value as ActiveGenerationEntry
      if (entry && typeof entry.requestId === 'string' && typeof entry.projectId === 'string') {
        map[key] = entry
      }
    }
    return map
  } catch {
    return {}
  }
}

function writeMap(storage: StorageLike | null | undefined, map: Record<string, ActiveGenerationEntry>) {
  if (!storage) return
  try {
    const keys = Object.keys(map)
    if (keys.length === 0) storage.removeItem(ACTIVE_GENERATIONS_STORAGE_KEY)
    else storage.setItem(ACTIVE_GENERATIONS_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Storage may be unavailable in private/sandboxed contexts.
  }
}

export function writeActiveGeneration(storage: StorageLike | null | undefined, entry: ActiveGenerationEntry) {
  if (!storage) return
  const map = readActiveGenerations(storage)
  map[entry.requestId] = entry
  writeMap(storage, map)
}

export function removeActiveGeneration(storage: StorageLike | null | undefined, requestId: string) {
  if (!storage) return
  const map = readActiveGenerations(storage)
  if (!(requestId in map)) return
  delete map[requestId]
  writeMap(storage, map)
}

export function activeGenerationsForProject(
  storage: StorageLike | null | undefined,
  projectId: string
): ActiveGenerationEntry[] {
  const map = readActiveGenerations(storage)
  return Object.values(map)
    .filter((entry) => entry.projectId === projectId)
    .sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0))
}

export function latestActiveGenerationForProject(
  storage: StorageLike | null | undefined,
  projectId: string
): ActiveGenerationEntry | null {
  return activeGenerationsForProject(storage, projectId)[0] || null
}

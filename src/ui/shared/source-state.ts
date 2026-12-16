export interface OptimisticSourceInput {
  projectId: string
  kind: 'url' | 'youtube' | 'text' | 'file'
  title: string
  url?: string
  fileName?: string
  id?: string
  now?: number
}

/**
 * Builds the temporary list item shown immediately after the user confirms a
 * new source, before the host finishes ingesting and indexing it.
 */
export function createOptimisticSource(input: OptimisticSourceInput): Record<string, any> {
  const now = input.now ?? Date.now()
  const tempId =
    input.id ||
    `temp-${now}-${Math.random().toString(36).slice(2, 7)}`
  return {
    id: tempId,
    projectId: input.projectId,
    kind: input.kind,
    title: input.title,
    ...(input.url ? { originUrl: input.url } : {}),
    ...(input.fileName ? { fileName: input.fileName } : {}),
    status: 'indexing',
    active: true,
    totalChars: 0,
    totalChunks: 0,
    createdAt: now,
    updatedAt: now
  }
}

/**
 * Replaces the optimistic item with the persisted source while keeping the
 * rest of the list stable and avoiding duplicates.
 */
export function mergeSavedSource(prev: any[], tempId: string, saved: any): any[] {
  if (!saved || !saved.id) {
    return prev.filter((source) => source?.id !== tempId)
  }
  return [saved, ...prev.filter((source) => source?.id !== tempId && source?.id !== saved.id)]
}

export function removeOptimisticSource(prev: any[], tempId: string): any[] {
  return prev.filter((source) => source?.id !== tempId)
}

export function isPendingSourceStatus(status: unknown): boolean {
  return status === 'queued' || status === 'extracting' || status === 'indexing'
}

/**
 * Merges a polled server snapshot with local placeholders and any source that
 * was created after the poll request started (avoids a stale response erasing
 * a source that was just persisted).
 */
export function mergeRefreshedSources(prev: any[], fetched: any[], requestStartedAt: number): any[] {
  const tempItems = prev.filter((source) => String(source?.id || '').startsWith('temp-'))
  const fetchedIds = new Set(fetched.map((source) => String(source?.id || '')))
  const newerPending = prev.filter((source) => {
    const id = String(source?.id || '')
    if (!id || id.startsWith('temp-') || fetchedIds.has(id)) return false
    if (!isPendingSourceStatus(source?.status)) return false
    return Number(source?.createdAt || 0) >= requestStartedAt
  })
  return [...tempItems, ...newerPending, ...fetched]
}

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

import type { HostBridge } from './types.ts'

export const DEFAULT_UPSERT_MANY_BATCH_SIZE = 50

/**
 * Upserts records in bounded IPC batches.
 *
 * The host storage bridge serializes `collections.upsertMany` calls over IPC.
 * Sending hundreds of chunk records (especially with embeddings attached) in a
 * single request can exceed the worker storage timeout and block the host event
 * loop. Small batches keep each request bounded and allow partial progress to
 * fail fast instead of timing out the whole source import.
 */
export async function upsertManyBatched(
  bridge: Pick<HostBridge, 'collections'>,
  collection: string,
  records: Array<Record<string, unknown>>,
  batchSize = DEFAULT_UPSERT_MANY_BATCH_SIZE
): Promise<{ upserted: number }> {
  if (records.length === 0) return { upserted: 0 }
  const size = Math.max(1, Math.floor(batchSize))
  let upserted = 0
  for (let start = 0; start < records.length; start += size) {
    const batch = records.slice(start, start + size)
    const result = await bridge.collections.upsertMany(collection, batch)
    upserted += Number(result?.upserted ?? batch.length)
  }
  return { upserted }
}

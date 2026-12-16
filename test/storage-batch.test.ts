import { describe, expect, it } from 'vitest'
import { upsertManyBatched } from '../src/core/storage-batch'

describe('upsertManyBatched', () => {
  it('splits large chunk imports into bounded batches and sums results', async () => {
    const calls: number[] = []
    const bridge = {
      collections: {
        async upsertMany(_collection: string, records: Array<Record<string, unknown>>) {
          calls.push(records.length)
          return { upserted: records.length }
        }
      }
    } as any
    const records = Array.from({ length: 125 }, (_, index) => ({ id: `chunk-${index}` }))
    const result = await upsertManyBatched(bridge, 'chunks', records, 50)
    expect(calls).toEqual([50, 50, 25])
    expect(result).toEqual({ upserted: 125 })
  })

  it('does nothing for an empty list and surfaces batch failures', async () => {
    let calls = 0
    const bridge = {
      collections: {
        async upsertMany() {
          calls += 1
          if (calls === 2) throw new Error('storage failed')
          return { upserted: 2 }
        }
      }
    } as any
    await expect(upsertManyBatched(bridge, 'chunks', [])).resolves.toEqual({ upserted: 0 })
    await expect(
      upsertManyBatched(
        bridge,
        'chunks',
        [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }, { id: '5' }],
        2
      )
    ).rejects.toThrow('storage failed')
    expect(calls).toBe(2)
  })
})

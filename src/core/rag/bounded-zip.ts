import { unzipSync, type Unzipped } from 'fflate'

export interface ZipLimits {
  /** Maximum compressed archive size accepted from the caller. */
  maxCompressedBytes: number
  /** Maximum number of ZIP entries. */
  maxEntries: number
  /** Maximum inflated size of any single entry. */
  maxEntryBytes: number
  /** Maximum combined inflated size of all entries. */
  maxTotalBytes: number
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxCompressedBytes: 20 * 1024 * 1024,
  maxEntries: 1000,
  maxEntryBytes: 15 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024
}

export class ZipLimitError extends Error {
  readonly code = 'zip_limit_exceeded'

  constructor(message: string) {
    super(message)
    this.name = 'ZipLimitError'
  }
}

/**
 * Bounded ZIP extraction. Entry metadata is inspected before decompression so
 * oversized entries/archives fail before large allocations happen, and the
 * actual inflated output is verified afterwards as well.
 */
export function unzipBounded(
  input: Uint8Array | Buffer,
  overrides: Partial<ZipLimits> = {}
): Unzipped {
  const limits: ZipLimits = { ...DEFAULT_ZIP_LIMITS, ...overrides }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input as any)

  if (bytes.byteLength > limits.maxCompressedBytes) {
    throw new ZipLimitError(
      `ZIP archive exceeds compressed size limit (${bytes.byteLength} > ${limits.maxCompressedBytes})`
    )
  }

  let entryCount = 0
  let declaredTotal = 0
  let files: Unzipped
  try {
    files = unzipSync(bytes, {
      filter: (file) => {
        entryCount += 1
        if (entryCount > limits.maxEntries) {
          throw new ZipLimitError(`ZIP archive has too many entries (> ${limits.maxEntries})`)
        }
        if (file.originalSize > limits.maxEntryBytes) {
          throw new ZipLimitError(
            `ZIP entry "${file.name}" exceeds per-entry size limit (${file.originalSize} > ${limits.maxEntryBytes})`
          )
        }
        declaredTotal += file.originalSize
        if (declaredTotal > limits.maxTotalBytes) {
          throw new ZipLimitError(
            `ZIP archive exceeds total inflated size limit (> ${limits.maxTotalBytes})`
          )
        }
        return true
      }
    })
  } catch (err) {
    if (err instanceof ZipLimitError) throw err
    const detail = err instanceof Error ? err.message : String(err)
    throw new ZipLimitError(`Invalid or unsupported ZIP archive: ${detail}`)
  }

  let actualTotal = 0
  for (const [name, entry] of Object.entries(files)) {
    if (entry.byteLength > limits.maxEntryBytes) {
      throw new ZipLimitError(
        `ZIP entry "${name}" exceeds per-entry size limit (${entry.byteLength} > ${limits.maxEntryBytes})`
      )
    }
    actualTotal += entry.byteLength
    if (actualTotal > limits.maxTotalBytes) {
      throw new ZipLimitError(
        `ZIP archive exceeds total inflated size limit (> ${limits.maxTotalBytes})`
      )
    }
  }

  return files
}

/**
 * Chunked base64 decoding helpers for media previews and downloads.
 *
 * Decoding multi-megabyte base64 payloads in one synchronous pass freezes the
 * extension UI thread. These helpers decode in bounded chunks and yield to the
 * event loop between chunks.
 */

const CHUNK_SIZE = 1024 * 1024 // base64 chars, always a multiple of 4

function normalizeBase64(input: string): string {
  const raw = String(input || '').trim()
  const comma = raw.indexOf(',')
  const payload = raw.startsWith('data:') && comma >= 0 ? raw.slice(comma + 1) : raw
  return payload.replace(/\s+/g, '')
}

function decodedByteLength(clean: string): number {
  if (!clean) return 0
  let padding = 0
  if (clean.endsWith('==')) padding = 2
  else if (clean.endsWith('=')) padding = 1
  return Math.floor((clean.length * 3) / 4) - padding
}

function decodeChunk(chunk: string): Uint8Array {
  const binary = atob(chunk)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

export async function decodeBase64ToBytes(base64: string): Promise<Uint8Array> {
  const clean = normalizeBase64(base64)
  if (!clean) return new Uint8Array(0)
  const out = new Uint8Array(decodedByteLength(clean))
  let offset = 0
  let chunkIndex = 0
  for (let i = 0; i < clean.length; i += CHUNK_SIZE) {
    if (chunkIndex > 0) await yieldToEventLoop()
    const chunk = clean.slice(i, i + CHUNK_SIZE)
    const decoded = decodeChunk(chunk)
    out.set(decoded, offset)
    offset += decoded.length
    chunkIndex += 1
  }
  return offset === out.length ? out : out.slice(0, offset)
}

export async function decodeBase64ToBlob(base64: string, mimeType?: string): Promise<Blob> {
  let resolvedMime = mimeType
  const raw = String(base64 || '').trim()
  if (!resolvedMime && raw.startsWith('data:')) {
    const match = raw.match(/^data:([^;,]+)[;,]/i)
    if (match) resolvedMime = match[1]
  }
  const bytes = await decodeBase64ToBytes(base64)
  return new Blob([bytes as unknown as BlobPart], resolvedMime ? { type: resolvedMime } : undefined)
}

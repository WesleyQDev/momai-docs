/**
 * Shared helper for fetching illustrative images, logos, and coats of arms
 * from Wikimedia Commons as PNG/JPEG data URLs.
 */
import { renderSvgToPng } from '../engines/video-engine.ts'
import {
  fetchPublicResource,
  readResponseBytes,
  WIKIMEDIA_IMAGE_HOSTS
} from '../rag/url-policy.ts'

export interface WikimediaImageMatch {
  title: string
  dataUrl: string
}

const MAX_WIKIMEDIA_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_WIKIMEDIA_SVG_BYTES = 1024 * 1024
const MAX_WIKIMEDIA_API_BYTES = 1024 * 1024
const WIKIMEDIA_USER_AGENT = 'MomAIDocs/1.0 (https://momai.dev)'

function getContentType(headers: any): string {
  if (!headers) return ''
  const raw =
    typeof headers.get === 'function'
      ? headers.get('content-type')
      : headers['content-type'] || headers['Content-Type']
  return String(raw || '').split(';')[0].trim().toLowerCase()
}

async function downloadWikimediaEntry(
  imgUrl: string,
  infoMime: string,
  isSvgWithPngThumb: boolean,
  rawSvgUrl?: string
): Promise<string | null> {
  try {
    const imgRes = await fetchPublicResource(imgUrl, {
      maxBytes: MAX_WIKIMEDIA_IMAGE_BYTES,
      maxRedirects: 3,
      timeoutMs: 6000,
      requireHttps: true,
      allowedHosts: WIKIMEDIA_IMAGE_HOSTS,
      headers: { 'User-Agent': WIKIMEDIA_USER_AGENT }
    })
    if (imgRes.ok) {
      const rawType = getContentType(imgRes.headers)
      const buf = imgRes.body

      if (rawType === 'image/jpeg' || rawType === 'image/png') {
        if (buf.length >= 512 && buf.length <= MAX_WIKIMEDIA_IMAGE_BYTES) {
          return `data:${rawType};base64,${buf.toString('base64')}`
        }
        // Too small/large: allow the SVG fallback below to run when available.
      } else if (rawType === 'image/svg+xml' || infoMime === 'image/svg+xml') {
        if (buf.length >= 256 && buf.length <= MAX_WIKIMEDIA_SVG_BYTES) {
          const svgText = buf.toString('utf8')
          if (Buffer.byteLength(svgText, 'utf8') <= MAX_WIKIMEDIA_SVG_BYTES) {
            const pngBuf = await renderSvgToPng(svgText)
            if (pngBuf.length >= 256) {
              return `data:image/png;base64,${pngBuf.toString('base64')}`
            }
          }
        }
      } else {
        const finalMime =
          infoMime === 'image/jpeg' || infoMime === 'image/png'
            ? infoMime
            : isSvgWithPngThumb
              ? 'image/png'
              : ''
        if (finalMime && buf.length >= 512 && buf.length <= MAX_WIKIMEDIA_IMAGE_BYTES) {
          return `data:${finalMime};base64,${buf.toString('base64')}`
        }
      }
    }
    if (rawSvgUrl && rawSvgUrl !== imgUrl) {
      const svgRes = await fetchPublicResource(rawSvgUrl, {
        maxBytes: MAX_WIKIMEDIA_SVG_BYTES,
        maxRedirects: 3,
        timeoutMs: 6000,
        requireHttps: true,
        allowedHosts: WIKIMEDIA_IMAGE_HOSTS,
        headers: { 'User-Agent': WIKIMEDIA_USER_AGENT }
      })
      if (svgRes.ok && svgRes.body.length >= 256 && svgRes.body.length <= MAX_WIKIMEDIA_SVG_BYTES) {
        const svgText = svgRes.body.toString('utf8')
        if (Buffer.byteLength(svgText, 'utf8') <= MAX_WIKIMEDIA_SVG_BYTES) {
          const pngBuf = await renderSvgToPng(svgText)
          if (pngBuf.length >= 256) {
            return `data:image/png;base64,${pngBuf.toString('base64')}`
          }
        }
      }
    }
    return null
  } catch {
    return null
  }
}

export async function fetchWikimediaImageDataUrl(
  query: string,
  usedUrls: Set<string> = new Set(),
  width = 800,
  opts?: { emblemOnly?: boolean }
): Promise<string | null> {
  if (typeof fetch !== 'function' || !query.trim()) return null
  try {
    const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(
      query.trim()
    )}&gsrlimit=10&prop=imageinfo&iiprop=url|mime&iiurlwidth=${width}&format=json`
    const res = await fetch(url, {
      headers: { 'User-Agent': WIKIMEDIA_USER_AGENT },
      signal: AbortSignal.timeout(5000)
    })
    if (!res.ok) return null
    const jsonBytes = await readResponseBytes(res, MAX_WIKIMEDIA_API_BYTES)
    const data = JSON.parse(jsonBytes.toString('utf8')) as {
      query?: { pages?: Record<string, { title?: string; imageinfo?: Array<{ mime?: string; thumburl?: string; url?: string }> }> }
    }
    const pages = Object.values(data?.query?.pages || {})
    const emblemRe = /(bras[aã]o|coat[_ ]of[_ ]arms|escudo|emblem|logo|seal|bandeira|flag|simbolo|crest)/i
    const sorted = [...pages].sort((a, b) => {
      const aTitle = String(a?.title || '')
      const bTitle = String(b?.title || '')
      const aMime = String(a?.imageinfo?.[0]?.mime || '').toLowerCase()
      const bMime = String(b?.imageinfo?.[0]?.mime || '').toLowerCase()
      const aScore = (emblemRe.test(aTitle) ? 4 : 0) + (aMime === 'image/svg+xml' ? 3 : aMime === 'image/png' ? 2 : 0)
      const bScore = (emblemRe.test(bTitle) ? 4 : 0) + (bMime === 'image/svg+xml' ? 3 : bMime === 'image/png' ? 2 : 0)
      return bScore - aScore
    })
    for (const page of sorted) {
      const title = String(page?.title || '')
      const info = page?.imageinfo?.[0]
      const infoMime = String(info?.mime || '').toLowerCase()
      const isRaster = infoMime === 'image/jpeg' || infoMime === 'image/png'
      const isSvg = infoMime === 'image/svg+xml'
      if (!isRaster && !isSvg) continue
      if (opts?.emblemOnly && infoMime === 'image/jpeg' && !emblemRe.test(title)) {
        continue
      }
      const imgUrl = info?.thumburl || info?.url
      if (!imgUrl || usedUrls.has(imgUrl)) continue
      const dataUrl = await downloadWikimediaEntry(imgUrl, infoMime, isSvg && Boolean(info?.thumburl), isSvg ? info?.url : undefined)
      if (!dataUrl) continue
      usedUrls.add(imgUrl)
      return dataUrl
    }
  } catch {
    return null
  }
  return null
}

/**
 * Searches Wikimedia Commons for coats of arms, logos, and emblems, returning
 * ready-to-use PNG/JPEG data URLs for UI preview and header/footer selection.
 */
export async function searchWikimediaImages(
  query: string,
  limit = 6
): Promise<WikimediaImageMatch[]> {  if (typeof fetch !== 'function' || !query.trim()) return []
  try {
    const safeLimit = Math.min(12, Math.max(1, Math.floor(limit)))
    const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(
      query.trim()
    )}&gsrlimit=${safeLimit}&prop=imageinfo&iiprop=url|mime&iiurlwidth=400&format=json`
    const res = await fetch(url, {
      headers: { 'User-Agent': WIKIMEDIA_USER_AGENT },
      signal: AbortSignal.timeout(6000)
    })
    if (!res.ok) return []
    const jsonBytes = await readResponseBytes(res, MAX_WIKIMEDIA_API_BYTES)
    const data = JSON.parse(jsonBytes.toString('utf8')) as {
      query?: {
        pages?: Record<
          string,
          { title?: string; imageinfo?: Array<{ mime?: string; thumburl?: string; url?: string }> }
        >
      }
    }
    const pages = Object.values(data?.query?.pages || {})
    const settled = await Promise.all(
      pages.map(async (page): Promise<WikimediaImageMatch | null> => {
        const info = page?.imageinfo?.[0]
        const infoMime = String(info?.mime || '').toLowerCase()
        const isRaster = infoMime === 'image/jpeg' || infoMime === 'image/png'
        const isSvg = infoMime === 'image/svg+xml'
        const isSvgWithPngThumb = isSvg && Boolean(info?.thumburl)
        if (!isRaster && !isSvg) return null
        const imgUrl = info?.thumburl || info?.url
        if (!imgUrl) return null
        const dataUrl = await downloadWikimediaEntry(imgUrl, infoMime, isSvgWithPngThumb, isSvg ? info?.url : undefined)
        if (!dataUrl) return null
        const cleanTitle = String(page?.title || 'Imagem')
          .replace(/^File:/i, '')
          .replace(/\.[a-z0-9]+$/i, '')
          .replace(/_/g, ' ')
          .trim()
        return { title: cleanTitle || 'Imagem', dataUrl }
      })
    )
    return settled.filter((x): x is WikimediaImageMatch => x !== null)
  } catch {
    return []
  }
}

/**
 * Extracts a likely entity name from an instruction that asks for a logo,
 * coat of arms or emblem, e.g. "use o logo da prefeitura" -> "prefeitura".
 */
export function extractRequestedLogoQuery(instructions?: string): string | null {
  const text = String(instructions || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return null
  const match = text.match(
    /(logo|logotipo|marca|bras[aã]o|emblema|escudo)\s+(?:d[aeo]s?\s+|do\s+|da\s+|de\s+)?([^.,;:\n]{2,80})/i
  )
  if (!match) return null
  const kindWord = match[1].toLowerCase()
  const entity = match[2]
    .replace(/\b(?:no|na|nos|nas|para|em|com|centralizad[oa]|alinhad[oa]|posicionad[oa]|topo|capa|cabe[çc]alho|rodap[ée])\b[\s\S]*$/i, '')
    .replace(/\bprefeitura\s+(?:municipal\s+)?(?:de|da|do)\s+/i, '')
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/, '')
    .trim()
  if (entity.length < 2) return null
  const prefix = /bras[aã]o|escudo/.test(kindWord) ? 'Coat of arms' : kindWord
  return `${prefix} ${entity}`.slice(0, 80)
}


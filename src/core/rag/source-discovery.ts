import { randomUUID } from 'node:crypto'
import type { SourceSuggestion } from '../types.ts'
import { parseSafePublicUrl, readResponseBytes } from './url-policy.ts'

const REPUTABLE_DOMAIN_RULES: Array<{
  suffixes: string[]
  score: number
  label: 'high' | 'medium'
}> = [
  { suffixes: ['gov', 'edu', 'mil'], score: 95, label: 'high' },
  { suffixes: ['gov.br', 'edu.br', 'jus.br', 'leg.br', 'org.br'], score: 95, label: 'high' },
  {
    suffixes: [
      'scielo.org',
      'scielo.br',
      'scholar.google.com',
      'pubmed.ncbi.nlm.nih.gov',
      'arxiv.org',
      'nature.com',
      'ieee.org',
      'acm.org',
      'abnt.org.br',
      'abnt.org'
    ],
    score: 92,
    label: 'high'
  },
  {
    suffixes: ['wikipedia.org', 'github.com', 'developer.mozilla.org', 'microsoft.com', 'w3.org'],
    score: 85,
    label: 'high'
  },
  { suffixes: ['org'], score: 78, label: 'medium' }
]

const MAX_DISCOVERY_RESPONSE_BYTES = 2 * 1024 * 1024

export function normalizeDiscoveryHostname(hostname: string): string {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.+$/, '')
}

export function hostMatchesDomainSuffix(hostname: string, suffix: string): boolean {
  const host = normalizeDiscoveryHostname(hostname)
  const normalizedSuffix = String(suffix || '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  if (!host || !normalizedSuffix) return false
  return host === normalizedSuffix || host.endsWith(`.${normalizedSuffix}`)
}

export function evaluateDomain(url: string): { domain: string; score: number; label: 'high' | 'medium' | 'general' } {
  try {
    const host = normalizeDiscoveryHostname(new URL(url).hostname)
    if (!host) return { domain: 'web', score: 40, label: 'general' }
    for (const rule of REPUTABLE_DOMAIN_RULES) {
      if (rule.suffixes.some((suffix) => hostMatchesDomainSuffix(host, suffix))) {
        return { domain: host, score: rule.score, label: rule.label }
      }
    }
    return { domain: host, score: 60, label: 'general' }
  } catch {
    return { domain: 'web', score: 40, label: 'general' }
  }
}

function decodeHtml(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, '')
    .trim()
}

function unwrapSearchUrl(rawHref: string): string {
  if (!rawHref) return ''
  try {
    const fixed = rawHref.startsWith('//') ? `https:${rawHref}` : rawHref.startsWith('/') ? `https://duckduckgo.com${rawHref}` : rawHref
    const parsed = new URL(fixed)
    const uddg = parsed.searchParams.get('uddg')
    if (uddg && uddg.startsWith('http')) return uddg
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return fixed
  } catch {}
  return ''
}

import { normalizeLocale } from '../i18n.ts'
import { translateCore } from '../translate.ts'

export async function discoverCuratedSources(opts: {
  query: string
  limit?: number
  includeYouTube?: boolean
  locale?: string
}): Promise<SourceSuggestion[]> {
  const cleanQuery = String(opts.query || '').trim()
  if (!cleanQuery) return []
  const locale = normalizeLocale(opts.locale)
  const wikipediaLang = locale === 'pt-BR' ? 'pt' : locale === 'en-US' ? 'en' : locale.split('-')[0]
  const acceptLanguage = `${locale},${wikipediaLang};q=0.9,en;q=0.8`
  const limit = Math.min(Math.max(1, opts.limit || 6), 12)

  const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`
  const suggestions: SourceSuggestion[] = []
  const seenUrls = new Set<string>()
  const seenTitles = new Set<string>()

  const pushSuggestion = (title: string, url: string, snippet: string) => {
    const unwrappedUrl = unwrapSearchUrl(url)
    const cleanTitle = decodeHtml(title)
    if (!unwrappedUrl || !cleanTitle) return
    const safeUrl = parseSafePublicUrl(unwrappedUrl)
    if (!safeUrl) return
    const cleanUrl = unwrappedUrl
    const normUrl = cleanUrl.split('#')[0]
    const normTitle = cleanTitle.toLowerCase()
    if (seenUrls.has(normUrl) || seenTitles.has(normTitle)) return
    seenUrls.add(normUrl)
    seenTitles.add(normTitle)
    const rel = evaluateDomain(cleanUrl)
    const host = normalizeDiscoveryHostname(safeUrl.hostname)
    const isYouTube = hostMatchesDomainSuffix(host, 'youtube.com') || hostMatchesDomainSuffix(host, 'youtu.be')
    suggestions.push({
      id: `sug-${randomUUID().slice(0, 8)}`,
      title: cleanTitle,
      url: cleanUrl,
      domain: rel.domain,
      kind: isYouTube ? 'youtube' : 'url',
      reliabilityScore: rel.score,
      reliabilityLabel: rel.label,
      snippet: decodeHtml(snippet) || translateCore(locale, 'Página web sugerida'),
      summary: decodeHtml(snippet) || cleanTitle
    })
  }

  try {
    const res = await fetch(ddgUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': acceptLanguage
      },
      signal: AbortSignal.timeout(8000)
    })
    if (res.ok) {
      const html = (await readResponseBytes(res, MAX_DISCOVERY_RESPONSE_BYTES)).toString('utf8')
      const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
      let current: { title: string; url: string; snippet: string } | null = null
      for (const m of anchors) {
        const attrs = m[1]
        if (/class=["'][^"']*result__a/i.test(attrs)) {
          if (current) {
            pushSuggestion(current.title, current.url, current.snippet)
          }
          const hrefMatch = /href=["']([^"']+)["']/i.exec(attrs)
          const rawHref = hrefMatch ? decodeHtml(hrefMatch[1]) : ''
          const unwrapped = unwrapSearchUrl(rawHref)
          current = unwrapped ? { title: decodeHtml(m[2]), url: unwrapped, snippet: '' } : null
        } else if (current && !current.snippet && /class=["'][^"']*result__snippet/i.test(attrs)) {
          current.snippet = decodeHtml(m[2])
        }
      }
      if (current) {
        pushSuggestion(current.title, current.url, current.snippet)
      }
    }
  } catch {
    // Fallback below
  }

  // Reliable Wikipedia OpenSearch fallback (target language + English) when HTML search yields few/no results
  if (suggestions.length < limit) {
    for (const lang of Array.from(new Set([wikipediaLang, 'en']))) {
      if (suggestions.length >= limit) break
      try {
        const wikiUrl = `https://${lang}.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(cleanQuery)}&limit=${limit}&namespace=0&format=json`
        const wRes = await fetch(wikiUrl, {
          headers: { 'User-Agent': 'MomAI-Docs/1.0' },
          signal: AbortSignal.timeout(5000)
        })
        if (wRes.ok) {
          const wikiBytes = await readResponseBytes(wRes, MAX_DISCOVERY_RESPONSE_BYTES)
          const data = JSON.parse(wikiBytes.toString('utf8')) as [string, string[], string[], string[]]
          const titles = Array.isArray(data?.[1]) ? data[1] : []
          const descs = Array.isArray(data?.[2]) ? data[2] : []
          const urls = Array.isArray(data?.[3]) ? data[3] : []
          for (let i = 0; i < titles.length; i++) {
            if (urls[i]) pushSuggestion(titles[i], urls[i], descs[i] || translateCore(locale, 'Artigo da Wikipédia ({lang})', { lang: lang.toUpperCase() }))
          }
        }
      } catch {}
    }
  }

  return suggestions
    .sort((a, b) => b.reliabilityScore - a.reliabilityScore)
    .slice(0, limit)
}

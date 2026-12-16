import { afterEach, describe, expect, it, vi } from 'vitest'
import { discoverCuratedSources } from '../src/core/rag/source-discovery.ts'

function ddgHtml(results: Array<{ title: string; url: string; snippet: string }>): string {
  return results
    .map(
      (result) =>
        `<a class="result__a" href="${result.url}">${result.title}</a>` +
        `<a class="result__snippet">${result.snippet}</a>`
    )
    .join('')
}

function installDiscoveryFetch(
  pagesByQuery: Record<string, Array<{ title: string; url: string; snippet: string }>>,
  wiki: [string, string[], string[], string[]] = ['', [], [], []]
) {
  const requestedQueries: string[] = []
  const fetchMock = vi.fn(async (rawUrl: any) => {
    const url = String(rawUrl)
    if (url.includes('duckduckgo.com')) {
      const query = new URL(url).searchParams.get('q') || ''
      requestedQueries.push(query)
      return new Response(ddgHtml(pagesByQuery[query] || []), { status: 200 })
    }
    if (url.includes('wikipedia.org')) {
      return new Response(JSON.stringify(wiki), { status: 200 })
    }
    return new Response('', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { requestedQueries, fetchMock }
}

describe('curated source discovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('expands queries and uses the LLM curator to reject commercial listings', async () => {
    const { requestedQueries } = installDiscoveryFetch(
      {
        'photosynthesis notes': [
          {
            title: 'Buy Photosynthesis Handbook',
            url: 'https://shop.example.com/product/photosynthesis-book',
            snippet: 'Add to cart. Best price for the printed book.'
          },
          {
            title: 'Photosynthesis overview',
            url: 'https://notes.example.edu/photosynthesis',
            snippet: 'A concise explanation of light reactions and the Calvin cycle.'
          }
        ],
        'photosynthesis free lesson': [
          {
            title: 'Photosynthesis study guide',
            url: 'https://learn.example.org/photosynthesis-guide',
            snippet: 'Step-by-step lesson with diagrams and practice questions.'
          }
        ]
      },
      ['photosynthesis', ['Photosynthesis'], ['Process used by plants'], ['https://en.wikipedia.org/wiki/Photosynthesis']]
    )
    const completeText = vi.fn(async (opts: any) => {
      if (String(opts.system).includes('research librarian')) {
        return {
          text: '',
          json: { queries: ['photosynthesis free lesson', 'photosynthesis notes'] }
        }
      }
      const payload = JSON.parse(opts.user)
      const results = payload.candidates.map((candidate: any) => {
        const isShop = candidate.domain === 'shop.example.com'
        return {
          id: candidate.id,
          keep: !isShop,
          relevance: isShop ? 85 : 94,
          usefulness: isShop ? 5 : 90,
          contentType: isShop ? 'product' : candidate.domain.endsWith('wikipedia.org') ? 'reference' : 'educational',
          reason: isShop ? 'Paid book product page' : 'Free explanatory material'
        }
      })
      return { text: '', json: { results } }
    })
    const llm = { completeText } as any

    const suggestions = await discoverCuratedSources({
      query: 'photosynthesis',
      limit: 6,
      locale: 'en-US',
      llm
    })

    expect(requestedQueries).toContain('photosynthesis')
    expect(requestedQueries).toContain('photosynthesis free lesson')
    expect(requestedQueries).toContain('photosynthesis notes')
    expect(suggestions.some((s) => s.domain === 'shop.example.com')).toBe(false)
    expect(suggestions.some((s) => s.url.includes('notes.example.edu'))).toBe(true)
    expect(suggestions.some((s) => s.url.includes('learn.example.org'))).toBe(true)
    expect(suggestions.some((s) => s.url.includes('wikipedia.org'))).toBe(true)
    expect(suggestions[0]).toMatchObject({
      relevanceScore: expect.any(Number),
      usefulnessScore: expect.any(Number),
      contentType: expect.any(String)
    })
  })

  it('rejects product content types even if the model marks them keep=true', async () => {
    installDiscoveryFetch({
      'topic query': [
        {
          title: 'Premium ebook store',
          url: 'https://store.example.com/ebook',
          snippet: 'Purchase the complete edition.'
        },
        {
          title: 'Open reference article',
          url: 'https://reference.example.org/topic',
          snippet: 'Detailed explanation with examples.'
        }
      ]
    })
    const llm = {
      completeText: vi.fn(async (opts: any) => {
        if (String(opts.system).includes('research librarian')) return { text: '', json: { queries: [] } }
        const payload = JSON.parse(opts.user)
        return {
          text: '',
          json: {
            results: payload.candidates.map((candidate: any) => ({
              id: candidate.id,
              keep: true,
              relevance: 90,
              usefulness: 80,
              contentType: candidate.url.includes('store.example.com') ? 'commercial_store' : 'reference'
            }))
          }
        }
      })
    } as any
    const suggestions = await discoverCuratedSources({
      query: 'topic query',
      limit: 6,
      locale: 'en-US',
      llm
    })
    expect(suggestions.map((s) => s.domain)).toEqual(['reference.example.org'])
  })

  it('falls back to domain ranking when the LLM is unavailable', async () => {
    installDiscoveryFetch({
      'open topic': [
        {
          title: 'General article',
          url: 'https://example.com/article',
          snippet: 'General overview'
        },
        {
          title: 'Official reference',
          url: 'https://www.planalto.gov.br/reference',
          snippet: 'Official reference material'
        }
      ]
    })
    const llm = {
      completeText: vi.fn(async () => {
        throw new Error('llm offline')
      })
    } as any
    const suggestions = await discoverCuratedSources({
      query: 'open topic',
      limit: 6,
      locale: 'en-US',
      llm
    })
    expect(suggestions.length).toBe(2)
    expect(suggestions[0].domain).toBe('planalto.gov.br')
    expect(suggestions[0].reliabilityLabel).toBe('high')
  })

  it('merges Wikipedia results even when search returns enough results and caps repeated domains', async () => {
    installDiscoveryFetch(
      {
        'world history': [
          { title: 'One', url: 'https://repeat.example.com/1', snippet: 'A' },
          { title: 'Two', url: 'https://repeat.example.com/2', snippet: 'B' },
          { title: 'Three', url: 'https://repeat.example.com/3', snippet: 'C' },
          { title: 'Four', url: 'https://repeat.example.com/4', snippet: 'D' },
          { title: 'Other', url: 'https://other.example.com/page', snippet: 'E' }
        ]
      },
      ['world history', ['World history'], ['History of the world'], ['https://en.wikipedia.org/wiki/World_history']]
    )
    const suggestions = await discoverCuratedSources({
      query: 'world history',
      limit: 6,
      locale: 'en-US'
    })
    expect(suggestions.some((s) => s.domain === 'en.wikipedia.org')).toBe(true)
    expect(suggestions.filter((s) => s.domain === 'repeat.example.com').length).toBeLessThanOrEqual(2)
  })

  it('respects includeYouTube=false without relying on query-specific rules', async () => {
    installDiscoveryFetch({
      'visual topic': [
        { title: 'Video lesson', url: 'https://www.youtube.com/watch?v=abc', snippet: 'Video' },
        { title: 'Text lesson', url: 'https://example.org/lesson', snippet: 'Text' }
      ]
    })
    const suggestions = await discoverCuratedSources({
      query: 'visual topic',
      limit: 6,
      locale: 'en-US',
      includeYouTube: false
    })
    expect(suggestions.some((s) => s.kind === 'youtube')).toBe(false)
    expect(suggestions.some((s) => s.url.includes('example.org/lesson'))).toBe(true)
  })
})

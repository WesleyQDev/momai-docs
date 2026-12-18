// @vitest-environment jsdom
import React from 'react'
import { render, act, cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sanitizeSvgMarkup, sanitizeSvgColorToken, isSafeSvgColorToken } from '../src/ui/shared/safe-svg'
import { decodeBase64ToBlob, decodeBase64ToBytes } from '../src/ui/shared/base64'
import { resolveOverlayRoot } from '../src/ui/shared/overlay-root'
import {
  FILE_INTAKE_POLICIES,
  formatFileIntakeError,
  validateFileForIntake
} from '../src/ui/shared/file-intake'
import { unwrapApiResponse } from '../src/ui/shared/api-response'
import {
  isProviderConfigured,
  requiresLoginAuth,
  resolveLlmKeyEntry,
  shouldFetchDynamicModels
} from '../src/ui/shared/llm-provider-config'
import {
  ACTIVE_GENERATIONS_STORAGE_KEY,
  activeGenerationsForProject,
  latestActiveGenerationForProject,
  readActiveGenerations,
  removeActiveGeneration,
  writeActiveGeneration
} from '../src/ui/shared/active-generations'
import { ModalShell } from '../src/ui/shared/ModalShell'
import {
  createOptimisticSource,
  isPendingSourceStatus,
  mergeRefreshedSources,
  mergeSavedSource,
  removeOptimisticSource
} from '../src/ui/shared/source-state'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('safe SVG sanitizer', () => {
  it('strips scripts, foreignObject, event handlers, javascript URLs and dangerous styles', () => {
    const malicious = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      '<script>alert(1)</script>',
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></div></foreignObject>',
      '<rect width="10" height="10" fill="#ffffff" stroke="#123456" onclick="alert(2)" onmouseover="alert(3)" style="background:url(javascript:alert(1));fill:red"/>',
      '<a href="javascript:alert(4)"><text x="1" y="1">hi</text></a>',
      '<image href="data:image/svg+xml;base64,PHN2Zz4=" />',
      '<rect fill="url(javascript:alert(5))" stroke="not a token !"/>',
      '</svg>'
    ].join('')
    const clean = sanitizeSvgMarkup(malicious)
    expect(clean).not.toMatch(/script/i)
    expect(clean).not.toMatch(/foreignObject/i)
    expect(clean).not.toMatch(/onload|onclick|onmouseover|onerror/i)
    expect(clean).not.toMatch(/javascript:/i)
    expect(clean).not.toMatch(/data:image\/svg\+xml/i)
    expect(clean).not.toMatch(/<a[^>]*href/i)
    expect(clean).toContain('<rect')
    expect(clean).toContain('fill="#ffffff"')
    expect(clean).toContain('stroke="#123456"')
    expect(clean).toContain('>hi</text>')
  })

  it('preserves safe SVG previews and rejects malformed XML or non-svg roots', () => {
    const safe =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#112233"/><text x="1" y="5" font-family="Inter, sans-serif">ok</text></svg>'
    const clean = sanitizeSvgMarkup(safe)
    expect(clean).toContain('<svg')
    expect(clean).toContain('fill="#112233"')
    expect(clean).toContain('font-family="Inter, sans-serif"')
    expect(sanitizeSvgMarkup('<div>not svg</div>')).toBe('')
    expect(sanitizeSvgMarkup('<svg><broken></svg>')).toBe('')
  })

  it('validates color tokens', () => {
    expect(isSafeSvgColorToken('#0EA5E9')).toBe(true)
    expect(isSafeSvgColorToken('rgb(255, 255, 255)')).toBe(true)
    expect(isSafeSvgColorToken('url(#gradient)')).toBe(true)
    expect(isSafeSvgColorToken('url(javascript:alert(1))')).toBe(false)
    expect(isSafeSvgColorToken('red;background:url(x)')).toBe(false)
    expect(sanitizeSvgColorToken('bad value', '#000000')).toBe('#000000')
  })
})

describe('base64 decode helper', () => {
  it('decodes plain and data-url base64 in chunks', async () => {
    const text = 'Hello world'
    const encoded = btoa(text)
    const bytes = await decodeBase64ToBytes(encoded)
    expect(new TextDecoder().decode(bytes)).toBe(text)
    const blob = await decodeBase64ToBlob(`data:video/mp4;base64,${encoded}`)
    expect(blob.type).toBe('video/mp4')
    expect(blob.size).toBe(text.length)
    expect(await decodeBase64ToBytes('')).toEqual(new Uint8Array(0))
  })
})

describe('overlay root helper', () => {
  it('uses the host overlay root when available and falls back to body', () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    expect(resolveOverlayRoot({ ui: { overlayRoot: () => root } })).toBe(root)
    expect(resolveOverlayRoot({ ui: { overlayRoot: () => null } })).toBe(document.body)
    expect(
      resolveOverlayRoot({
        ui: {
          overlayRoot: () => {
            throw new Error('boom')
          }
        }
      })
    ).toBe(document.body)
    expect(resolveOverlayRoot(null)).toBe(document.body)
  })
})

describe('file intake validation', () => {
  const tr = (text: string, vars?: Record<string, string | number>) =>
    Object.entries(vars || {}).reduce((acc, [key, value]) => acc.replace(`{${key}}`, String(value)), text)

  it('rejects oversized and unsupported files before base64 conversion', () => {
    const huge = validateFileForIntake(
      { name: 'big.pdf', type: 'application/pdf', size: FILE_INTAKE_POLICIES.brandDocument.maxBytes + 1 },
      FILE_INTAKE_POLICIES.brandDocument
    )
    expect(huge?.code).toBe('too_large')
    expect(formatFileIntakeError(huge, tr)).toContain('MB')

    const wrongType = validateFileForIntake(
      { name: 'script.exe', type: 'application/octet-stream', size: 10 },
      FILE_INTAKE_POLICIES.brandDocument
    )
    expect(wrongType?.code).toBe('unsupported_type')
    expect(formatFileIntakeError(wrongType, tr)).toContain('script.exe')

    expect(
      validateFileForIntake(
        { name: 'doc.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 10 },
        FILE_INTAKE_POLICIES.brandDocument
      )
    ).toBeNull()
    expect(
      validateFileForIntake(
        { name: 'photo.png', type: 'image/png', size: 10 },
        FILE_INTAKE_POLICIES.brandImage
      )
    ).toBeNull()
  })
})

describe('api response unwrapping', () => {
  it('accepts both res.ok and res.data.ok envelopes and respects failures', () => {
    expect(unwrapApiResponse({ ok: true, data: { project: { id: 'p1' } } })).toMatchObject({
      ok: true,
      data: { project: { id: 'p1' } }
    })
    expect(unwrapApiResponse({ ok: true, data: { ok: true, artifact: { id: 'a1' } } })).toMatchObject({
      ok: true,
      data: { artifact: { id: 'a1' } }
    })
    expect(unwrapApiResponse({ data: { ok: true, base64: 'abc' } })).toMatchObject({ ok: true, data: { base64: 'abc' } })
    expect(unwrapApiResponse({ ok: true, data: { ok: false, error: 'nope' } })).toMatchObject({
      ok: false,
      error: 'nope'
    })
    expect(unwrapApiResponse({ ok: false, data: { error: 'bad' } })).toMatchObject({ ok: false, error: 'bad' })
    expect(unwrapApiResponse(null)).toMatchObject({ ok: false })
  })
})

describe('llm provider configuration', () => {
  const codexProvider = { id: 'openai_codex', requires_key: false, auth_mode: 'codex_subscription' }

  it('treats a login-based provider without a signed-in account as not configured', () => {
    // `/llm/keys` reports `configured: false` for Codex until a ChatGPT
    // login is saved, even though it needs no API key. The bootstrap must
    // not call POST /llm/models for it (the host answers 401).
    const unauthenticated = { configured: false, requires_key: false, auth_mode: 'codex_subscription' }
    expect(isProviderConfigured(codexProvider, unauthenticated)).toBe(false)
    expect(shouldFetchDynamicModels(codexProvider, unauthenticated)).toBe(false)
  })

  it('loads dynamic models for a login-based provider once signed in', () => {
    const authenticated = { configured: true, requires_key: false, auth_mode: 'codex_subscription' }
    expect(isProviderConfigured(codexProvider, authenticated)).toBe(true)
    expect(shouldFetchDynamicModels(codexProvider, authenticated)).toBe(true)
  })

  it('never fetches models for login-based providers without a keys entry', () => {
    // Keys endpoint unavailable: the provider payload alone shows a login
    // auth mode, so there is no proof of an authenticated account.
    expect(isProviderConfigured(codexProvider, undefined)).toBe(false)
    expect(shouldFetchDynamicModels(codexProvider, undefined)).toBe(false)
    expect(isProviderConfigured(codexProvider, { requires_key: false })).toBe(false)
  })

  it('uses the keys status for api-key and keyless providers', () => {
    const apiKeyProvider = { id: 'openai', requires_key: true, auth_mode: 'api_key' }
    expect(isProviderConfigured(apiKeyProvider, { configured: true, requires_key: true })).toBe(true)
    expect(shouldFetchDynamicModels(apiKeyProvider, { configured: true, requires_key: true })).toBe(true)
    expect(isProviderConfigured(apiKeyProvider, { configured: false, requires_key: true })).toBe(false)
    expect(isProviderConfigured(apiKeyProvider, undefined)).toBe(false)

    const keylessProvider = { id: 'some-keyless', requires_key: false, auth_mode: 'none' }
    expect(isProviderConfigured(keylessProvider, undefined)).toBe(true)
    expect(shouldFetchDynamicModels(keylessProvider, undefined)).toBe(true)
    // A reported status wins over the keyless declaration.
    expect(isProviderConfigured(keylessProvider, { configured: false, requires_key: false })).toBe(false)
  })

  it('keeps local configured but out of the dynamic model fetch', () => {
    const local = { id: 'local', requires_key: false, auth_mode: 'none' }
    expect(isProviderConfigured(local, undefined)).toBe(true)
    expect(shouldFetchDynamicModels(local, undefined)).toBe(false)
    expect(shouldFetchDynamicModels(local, { configured: true, requires_key: false })).toBe(false)
  })

  it('preserves legacy payloads without requires_key or auth_mode', () => {
    expect(isProviderConfigured({ id: 'legacy' }, undefined)).toBe(true)
    expect(isProviderConfigured(null, undefined)).toBe(false)
    expect(shouldFetchDynamicModels(null, undefined)).toBe(false)
  })

  it('classifies login auth modes generically', () => {
    expect(requiresLoginAuth('codex_subscription')).toBe(true)
    expect(requiresLoginAuth('oauth')).toBe(true)
    expect(requiresLoginAuth('api_key')).toBe(false)
    expect(requiresLoginAuth('none')).toBe(false)
    expect(requiresLoginAuth('')).toBe(false)
    expect(requiresLoginAuth(undefined)).toBe(false)
  })

  it('resolves keys entries case-insensitively', () => {
    const entry = { configured: false, requires_key: false, auth_mode: 'codex_subscription' }
    expect(resolveLlmKeyEntry({ openai_codex: entry }, 'openai_codex')).toEqual(entry)
    expect(resolveLlmKeyEntry({ openai_codex: entry }, 'OpenAI_Codex')).toEqual(entry)
    expect(resolveLlmKeyEntry({ openai_codex: entry }, 'openai')).toBeUndefined()
    expect(resolveLlmKeyEntry(null, 'openai_codex')).toBeUndefined()
    expect(resolveLlmKeyEntry({ openai_codex: 'masked' }, 'openai_codex')).toBeUndefined()
  })
})

describe('active generation session tracking', () => {
  function createStorage(): Storage {
    const map = new Map<string, string>()
    return {
      get length() {
        return map.size
      },
      clear() {
        map.clear()
      },
      getItem(key: string) {
        return map.has(key) ? map.get(key)! : null
      },
      key(index: number) {
        return Array.from(map.keys())[index] ?? null
      },
      removeItem(key: string) {
        map.delete(key)
      },
      setItem(key: string, value: string) {
        map.set(key, value)
      }
    }
  }

  it('keeps concurrent request ids isolated when one finishes', () => {
    const storage = createStorage()
    writeActiveGeneration(storage, { projectId: 'p1', requestId: 'r1', toolId: 'report', startedAt: 100 })
    writeActiveGeneration(storage, { projectId: 'p1', requestId: 'r2', toolId: 'pptx', startedAt: 200 })
    writeActiveGeneration(storage, { projectId: 'p2', requestId: 'r3', toolId: 'report', startedAt: 300 })
    expect(Object.keys(readActiveGenerations(storage)).sort()).toEqual(['r1', 'r2', 'r3'])
    expect(latestActiveGenerationForProject(storage, 'p1')?.requestId).toBe('r2')
    expect(activeGenerationsForProject(storage, 'p1')).toHaveLength(2)

    removeActiveGeneration(storage, 'r1')
    expect(Object.keys(readActiveGenerations(storage)).sort()).toEqual(['r2', 'r3'])
    removeActiveGeneration(storage, 'r2')
    removeActiveGeneration(storage, 'r3')
    expect(storage.getItem(ACTIVE_GENERATIONS_STORAGE_KEY)).toBeNull()
  })

  it('reads legacy single-entry payloads', () => {
    const storage = createStorage()
    storage.setItem(
      ACTIVE_GENERATIONS_STORAGE_KEY,
      JSON.stringify({ projectId: 'p1', requestId: 'old', toolId: 'report', startedAt: 10 })
    )
    expect(readActiveGenerations(storage).old?.projectId).toBe('p1')
  })
})

describe('optimistic source state', () => {
  it('creates an indexing placeholder that appears before the host responds', () => {
    const temp = createOptimisticSource({
      projectId: 'p1',
      kind: 'url',
      title: 'Example',
      url: 'https://example.com',
      id: 'temp-1',
      now: 100
    })
    expect(temp).toMatchObject({
      id: 'temp-1',
      projectId: 'p1',
      kind: 'url',
      title: 'Example',
      originUrl: 'https://example.com',
      status: 'indexing',
      active: true,
      totalChars: 0,
      totalChunks: 0,
      createdAt: 100,
      updatedAt: 100
    })
  })

  it('replaces the placeholder with the saved source without duplicates', () => {
    const temp = { id: 'temp-1', status: 'indexing', title: 'Example' }
    const existing = { id: 'src-a', status: 'ready', title: 'Existing' }
    const saved = { id: 'src-1', status: 'ready', title: 'Example' }

    expect(mergeSavedSource([temp, existing], 'temp-1', saved)).toEqual([saved, existing])
    expect(mergeSavedSource([temp, saved], 'temp-1', { ...saved })).toEqual([{ ...saved }])
    expect(mergeSavedSource([temp, existing], 'temp-1', null)).toEqual([existing])
    expect(removeOptimisticSource([temp, existing], 'temp-1')).toEqual([existing])
  })

  it('merges polled sources without dropping local placeholders or brand-new sources', () => {
    expect(isPendingSourceStatus('indexing')).toBe(true)
    expect(isPendingSourceStatus('queued')).toBe(true)
    expect(isPendingSourceStatus('ready')).toBe(false)
    expect(isPendingSourceStatus(undefined)).toBe(false)

    const temp = { id: 'temp-1', status: 'indexing', createdAt: 100 }
    const justSaved = { id: 'src-new', status: 'indexing', createdAt: 200 }
    const stalePending = { id: 'src-stale', status: 'indexing', createdAt: 100 }
    const ready = { id: 'src-ready', status: 'ready', createdAt: 50 }
    expect(
      mergeRefreshedSources([temp, justSaved, stalePending, ready], [ready], 150)
    ).toEqual([temp, justSaved, ready])
  })
})

describe('ModalShell', () => {
  it('portals into the provided root with dialog semantics and closes on Escape', () => {
    const hostRoot = document.createElement('div')
    document.body.appendChild(hostRoot)
    const onClose = vi.fn()
    render(
      <ModalShell onClose={onClose} labelledBy="test-dialog-title" portalRoot={hostRoot}>
        <h3 id="test-dialog-title">Test dialog</h3>
        <button type="button">Action</button>
      </ModalShell>
    )
    const dialog = hostRoot.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dialog?.getAttribute('aria-labelledby')).toBe('test-dialog-title')
    expect(document.body.querySelector('[role="dialog"]')).toBe(dialog)

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('only lets Escape close the topmost stacked modal', () => {
    const hostRoot = document.createElement('div')
    document.body.appendChild(hostRoot)
    const onCloseBottom = vi.fn()
    const onCloseTop = vi.fn()
    render(
      <>
        <ModalShell onClose={onCloseBottom} labelledBy="bottom-title" portalRoot={hostRoot}>
          <h3 id="bottom-title">Bottom</h3>
        </ModalShell>
        <ModalShell onClose={onCloseTop} labelledBy="top-title" portalRoot={hostRoot}>
          <h3 id="top-title">Top</h3>
        </ModalShell>
      </>
    )
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onCloseTop).toHaveBeenCalledTimes(1)
    expect(onCloseBottom).not.toHaveBeenCalled()
  })
})

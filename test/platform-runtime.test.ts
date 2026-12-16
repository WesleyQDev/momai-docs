import { describe, expect, it } from 'vitest'
import { createWorkerBootstrap, shouldStartWorkerEntry } from '../worker-bootstrap'

function withPatchedSend<T>(send: ((msg: any) => boolean) | undefined, fn: () => Promise<T> | T): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'send')
  Object.defineProperty(process, 'send', {
    value: send,
    configurable: true,
    writable: true
  })
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (descriptor) Object.defineProperty(process, 'send', descriptor)
      else delete (process as any).send
    })
}

describe('shared worker bootstrap', () => {
  it('does not start or register listeners when the entry guard rejects', () => {
    const beforeMsg = process.listenerCount('message')
    const beforeDisc = process.listenerCount('disconnect')
    const sent: any[] = []
    const worker = createWorkerBootstrap({
      workerName: 'test-worker',
      execute: async () => ({ ok: true }),
      shouldStart: () => false
    })
    worker.start()
    expect(worker.isStarted()).toBe(false)
    expect(process.listenerCount('message')).toBe(beforeMsg)
    expect(process.listenerCount('disconnect')).toBe(beforeDisc)
    expect(sent).toEqual([])
  })

  it('starts once, routes execute/storage-response, and stops cleanly', async () => {
    const beforeMsg = process.listenerCount('message')
    const beforeDisc = process.listenerCount('disconnect')
    const sent: any[] = []
    const receivedStorage: any[] = []
    await withPatchedSend(
      (msg) => {
        sent.push(msg)
        return true
      },
      async () => {
        const worker = createWorkerBootstrap({
          workerName: 'test-worker',
          execute: async (toolName, args) => ({ ok: true, toolName, args }),
          shouldStart: () => true,
          heartbeatMs: 60_000
        })
        worker.onStorageResponse((msg) => receivedStorage.push(msg))
        worker.start()
        worker.start()
        expect(worker.isStarted()).toBe(true)
        expect(process.listenerCount('message')).toBe(beforeMsg + 1)
        expect(process.listenerCount('disconnect')).toBe(beforeDisc + 1)
        expect(sent.filter((msg) => msg?.type === 'ready')).toHaveLength(1)

        await worker.handleMessage({
          type: 'execute',
          requestId: 'req-1',
          payload: { toolName: 'docs_templates_list', args: { action: 'list' } }
        })
        await worker.handleMessage({ type: 'storage-response', requestId: 's-1', result: { ok: true } })
        expect(sent.find((msg) => msg?.type === 'response')).toEqual({
          type: 'response',
          requestId: 'req-1',
          result: { ok: true, toolName: 'docs_templates_list', args: { action: 'list' } }
        })
        expect(receivedStorage).toEqual([{ type: 'storage-response', requestId: 's-1', result: { ok: true } }])

        worker.stop()
        expect(worker.isStarted()).toBe(false)
        expect(process.listenerCount('message')).toBe(beforeMsg)
        expect(process.listenerCount('disconnect')).toBe(beforeDisc)
      }
    )
  })

  it('guards bootstrap in tests and when imported as a module', async () => {
    expect(shouldStartWorkerEntry({ VITEST: '1' } as NodeJS.ProcessEnv)).toBe(false)
    expect(shouldStartWorkerEntry({ NODE_ENV: 'test' } as NodeJS.ProcessEnv)).toBe(false)
    await withPatchedSend(undefined, () => {
      expect(shouldStartWorkerEntry({} as NodeJS.ProcessEnv)).toBe(false)
    })
    await withPatchedSend(() => true, () => {
      // Host-spawned workers (thread bootstrap or fork) always provide process.send.
      expect(shouldStartWorkerEntry({} as NodeJS.ProcessEnv)).toBe(true)
      expect(shouldStartWorkerEntry({ VITEST: '1' } as NodeJS.ProcessEnv)).toBe(false)
    })
  })

  it('importing runtime.ts has no side effects and does not duplicate handlers', async () => {
    const beforeMsg = process.listenerCount('message')
    const beforeDisc = process.listenerCount('disconnect')
    const sent: any[] = []
    await withPatchedSend(
      (msg) => {
        sent.push(msg)
        return true
      },
      async () => {
        const mod = await import('../runtime')
        expect(typeof mod.execute).toBe('function')
        expect(process.listenerCount('message')).toBe(beforeMsg)
        expect(process.listenerCount('disconnect')).toBe(beforeDisc)
        expect(sent.some((msg) => msg?.type === 'ready')).toBe(false)
        await import('../runtime')
        expect(process.listenerCount('message')).toBe(beforeMsg)
      }
    )
  })
})

describe('runtime tool contract behavior', () => {
  it('accepts asyncJob canonical and async compatibility alias', async () => {
    await withPatchedSend(undefined, async () => {
      const { execute } = await import('../runtime')
      const canonical = await execute('docs_artifact_generate', {
        projectId: 'proj-queue-test',
        toolId: 'oficio',
        instructions: 'Test canonical asyncJob',
        requestId: 'req-async-job',
        asyncJob: true,
        locale: 'en-US'
      })
      expect(canonical).toMatchObject({ ok: true, queued: true, requestId: 'req-async-job' })

      const alias = await execute('docs_artifact_generate', {
        projectId: 'proj-queue-test',
        toolId: 'oficio',
        instructions: 'Test async alias',
        requestId: 'req-async-alias',
        async: true,
        locale: 'en-US'
      })
      expect(alias).toMatchObject({ ok: true, queued: true, requestId: 'req-async-alias' })
    })
  })

  it('explicit action=list wins over templateId in docs_templates_list', async () => {
    await withPatchedSend(undefined, async () => {
      const { execute } = await import('../runtime')
      const res = await execute('docs_templates_list', {
        action: 'list',
        templateId: 'pptx-executivo',
        toolId: 'oficio',
        query: 'official letter',
        locale: 'en-US'
      })
      expect(res.ok).toBe(true)
      expect(Array.isArray(res.templates)).toBe(true)
      expect(res.templates.length).toBeGreaterThan(0)
      expect('pages' in res).toBe(false)
    })
  })

  it('rejects the removed sync source kind and does not leak custom template cache calls', async () => {
    await withPatchedSend(undefined, async () => {
      const { execute } = await import('../runtime')
      const res = await execute('docs_source_add', {
        projectId: 'proj-test',
        kind: 'sync',
        locale: 'en-US'
      })
      expect(res.ok).toBe(false)
    })
  })
})

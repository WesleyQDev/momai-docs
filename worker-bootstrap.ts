export type WorkerExecute = (toolName: string, args?: Record<string, any>) => Promise<any>

export interface WorkerBootstrapOptions {
  workerName: string
  execute: WorkerExecute
  heartbeatMs?: number
  shouldStart?: () => boolean
}

export interface WorkerBootstrap {
  safeSend: (msg: unknown) => boolean
  onStorageResponse: (fn: (msg: any) => void) => void
  handleMessage: (msg: any) => Promise<void>
  start: () => void
  stop: () => void
  isStarted: () => boolean
}

/**
 * The host worker protocol verified in apps/server (background-worker-manager):
 * host -> worker: type 'execute' (payload/toolName/args), 'storage-response', 'shutdown'
 * worker -> host: type 'ready', 'heartbeat', 'response', 'storage-request', 'log', 'event'
 */
export function createWorkerBootstrap(options: WorkerBootstrapOptions): WorkerBootstrap {
  let storageResponseListener: ((msg: any) => void) | null = null
  let heartbeat: NodeJS.Timeout | null = null
  let started = false

  const safeSend = (msg: unknown): boolean => {
    try {
      if (typeof process.send === 'function') {
        process.send(msg)
        return true
      }
    } catch {
      // The host channel is gone; callers that care (storage IPC) fast-fail.
    }
    return false
  }

  const handleMessage = async (msg: any): Promise<void> => {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'storage-response') {
      storageResponseListener?.(msg)
      return
    }
    if (msg.type === 'execute') {
      const { requestId } = msg
      const source = msg.payload || msg
      const { toolName, args } = source || {}
      try {
        const result = await options.execute(toolName, args || {})
        safeSend({ type: 'response', requestId, result })
      } catch (err: any) {
        safeSend({
          type: 'response',
          requestId,
          result: { ok: false, error: err?.message || String(err) }
        })
      }
      return
    }
    if (msg.type === 'shutdown') {
      process.exit(0)
    }
  }

  const start = (): void => {
    if (started) return
    if (options.shouldStart && !options.shouldStart()) return
    started = true
    heartbeat = setInterval(() => {
      safeSend({ type: 'heartbeat', timestamp: Date.now() })
    }, options.heartbeatMs ?? 30000)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
    safeSend({ type: 'ready', worker: options.workerName })
    process.on('message', handleMessage)
    process.on('disconnect', handleDisconnect)
  }

  const handleDisconnect = (): void => {
    process.exit(0)
  }

  const stop = (): void => {
    if (!started) return
    started = false
    if (heartbeat) {
      clearInterval(heartbeat)
      heartbeat = null
    }
    process.off('message', handleMessage)
    process.off('disconnect', handleDisconnect)
  }

  return {
    safeSend,
    onStorageResponse: (fn: (msg: any) => void) => {
      storageResponseListener = fn
    },
    handleMessage,
    start,
    stop,
    isStarted: () => started
  }
}

/**
 * Bootstrap only when actually spawned as the worker entry point. Importing a
 * runtime in tests (or from another module) must not register IPC listeners,
 * start heartbeats or emit `ready`.
 */
export function shouldStartWorkerEntry(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VITEST || env.NODE_ENV === 'test') return false
  // Host-spawned workers (worker_threads bootstrap or child_process.fork)
  // always expose process.send for the IPC channel. Source-loaded ESM workers
  // (symlink dev mode) have no require.main/module, so process.send is the
  // reliable entry signal here.
  if (typeof process !== 'undefined' && typeof process.send === 'function') return true
  try {
    if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main) {
      return require.main === module
    }
  } catch {
    // Fall through to the safest default.
  }
  return false
}

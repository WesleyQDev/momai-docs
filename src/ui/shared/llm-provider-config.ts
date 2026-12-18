/**
 * Provider configuration checks for the apps page bootstrap.
 *
 * `/llm/keys` is the source of truth when it carries an entry for a
 * provider: its `configured` flag already reflects the saved API key
 * for `api_key` providers and the signed-in account status for
 * subscription-auth providers. Treating "no API key required" as
 * configured is wrong for the latter, because their model list
 * endpoint rejects unauthenticated calls (401).
 */

export interface LlmProviderLike {
  id?: unknown
  requires_key?: unknown
  auth_mode?: unknown
  configured?: unknown
}

export interface LlmKeyEntryLike {
  configured?: unknown
  requires_key?: unknown
  auth_mode?: unknown
}

function normalizeId(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function normalizeAuthMode(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * Auth modes that need a signed-in account (or a similar login)
 * rather than a plain API key. `none` and `api_key` do not.
 */
export function requiresLoginAuth(authMode: unknown): boolean {
  const mode = normalizeAuthMode(authMode)
  return mode !== '' && mode !== 'none' && mode !== 'api_key'
}

/** Case-insensitive lookup of a provider entry in the `/llm/keys` map. */
export function resolveLlmKeyEntry(
  keyMap: Record<string, unknown> | null | undefined,
  providerId: unknown
): LlmKeyEntryLike | undefined {
  if (!keyMap || typeof keyMap !== 'object') return undefined
  const id = typeof providerId === 'string' ? providerId : String(providerId ?? '')
  const entry = keyMap[id] ?? keyMap[normalizeId(id)]
  return entry && typeof entry === 'object' ? (entry as LlmKeyEntryLike) : undefined
}

export function isProviderConfigured(
  provider: LlmProviderLike | null | undefined,
  keyEntry?: LlmKeyEntryLike | null
): boolean {
  if (!provider) return false
  if (normalizeId(provider.id) === 'local') return true

  // `/llm/keys` is authoritative when it reports a status.
  if (typeof keyEntry?.configured === 'boolean') return keyEntry.configured
  if (typeof provider.configured === 'boolean') return provider.configured

  const requiresKey =
    typeof keyEntry?.requires_key === 'boolean' ? keyEntry.requires_key : provider.requires_key
  const authMode = normalizeAuthMode(keyEntry?.auth_mode) || normalizeAuthMode(provider.auth_mode)

  // Login-based providers have no API key to check: without a
  // `configured` proof from `/llm/keys` they must be treated as not
  // configured, otherwise the model list endpoint is called without
  // an authenticated account and rejects it.
  if (requiresLoginAuth(authMode)) return false

  if (requiresKey === false) return true
  if (requiresKey === true) return false
  // Legacy payloads without `requires_key`: keep the previous
  // behaviour of treating keyless providers as configured.
  return true
}

/**
 * Whether the bootstrap may query the dynamic model list for a
 * provider. Local models come from the plain model list instead.
 */
export function shouldFetchDynamicModels(
  provider: LlmProviderLike | null | undefined,
  keyEntry?: LlmKeyEntryLike | null
): boolean {
  if (!provider) return false
  if (normalizeId(provider.id) === 'local') return false
  return isProviderConfigured(provider, keyEntry)
}

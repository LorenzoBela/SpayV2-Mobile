import { createTRPCReact } from '@trpc/react-query'
import { createTRPCClient, httpBatchLink, httpLink, splitLink } from '@trpc/client'
import superjson from 'superjson'
export type AppRouter = any
import { supabase, expoSecureStorage } from './supabase'
import { SPLIT_READER_HEADERS } from './split-reader-contract'
import type { getSessionWithTimeout } from './authProfile'
import * as authProfileNamespace from './authProfile'
import { withDeadline } from './networkResilience'

const getApiUrl = () => {
  const url = process.env.EXPO_PUBLIC_API_URL?.trim()
  if (url) return url.replace(/\/$/, '')
  return 'https://nootspaytracker.vercel.app'
}

export const trpc = createTRPCReact<AppRouter>() as any

// In-memory cache for impersonated user ID (0ms RAM read)
let cachedImpersonatedUserId: string | null | undefined = undefined

export const setCachedImpersonatedUserId = (id: string | null) => {
  cachedImpersonatedUserId = id
}

export const getCachedImpersonatedUserId = () => cachedImpersonatedUserId

export const getTrpcHeaders = async () => {
  let getCachedTokenFn: (() => string | null) | undefined
  let getSessionFn: typeof getSessionWithTimeout | undefined
  try {
    const authProfileMod = authProfileNamespace as Record<string, any>
    getCachedTokenFn = authProfileMod.getCachedAccessToken
    getSessionFn = authProfileMod.getSessionWithTimeout
  } catch {
    // Partial Vitest mocks of authProfile may omit helpers.
  }

  let accessToken = typeof getCachedTokenFn === 'function' ? getCachedTokenFn() : null
  if (!accessToken) {
    const session = typeof getSessionFn === 'function'
      ? await getSessionFn(3000)
      : await withDeadline(
          async () => {
            const res = await supabase.auth.getSession()
            return res?.data?.session ?? null
          },
          3000,
          undefined,
          'trpc.getSession',
        )
    accessToken = session?.access_token ?? null
  }
  
  if (cachedImpersonatedUserId === undefined) {
    try {
      const stored = await expoSecureStorage.getItem('impersonated_user')
      if (stored) {
        const parsed = JSON.parse(stored)
        if (parsed?.id) {
          cachedImpersonatedUserId = parsed.id
        } else {
          cachedImpersonatedUserId = null
        }
      } else {
        cachedImpersonatedUserId = null
      }
    } catch (e) {
      cachedImpersonatedUserId = null
    }
  }

  return {
    ...SPLIT_READER_HEADERS,
    Authorization: accessToken ? `Bearer ${accessToken}` : '',
    ...(cachedImpersonatedUserId ? { 'x-impersonate-user-id': cachedImpersonatedUserId } : {}),
  }
}

export const TRPC_FETCH_TIMEOUT_MS = 18000
const INTERNAL_TIMEOUT_HEADER = 'x-spay-internal-timeout-ms'

type TimeoutFetchOptions = RequestInit & { timeoutMs?: number }

type LinkHeaderOpts = {
  op?: { context?: Record<string, unknown> }
  opList?: Array<{ context?: Record<string, unknown> }>
}

const toValidTimeoutMs = (value: unknown): number | undefined => {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

const resolveContextTimeoutMs = (opts?: LinkHeaderOpts): number | undefined => {
  const single = toValidTimeoutMs(opts?.op?.context?.timeoutMs)
  if (single !== undefined) return single
  if (!Array.isArray(opts?.opList)) return undefined
  let maxTimeout: number | undefined
  for (const op of opts.opList) {
    const candidate = toValidTimeoutMs(op?.context?.timeoutMs)
    if (candidate !== undefined && (maxTimeout === undefined || candidate > maxTimeout)) {
      maxTimeout = candidate
    }
  }
  return maxTimeout
}

const getLinkHeaders = async (opts?: LinkHeaderOpts) => {
  const headers = await getTrpcHeaders()
  const timeoutMs = resolveContextTimeoutMs(opts)
  return timeoutMs !== undefined
    ? { ...headers, [INTERNAL_TIMEOUT_HEADER]: String(timeoutMs) }
    : headers
}

const extractTimeoutAndCleanHeaders = (
  headers?: HeadersInit,
  explicitTimeoutMs?: number,
): { timeoutMs: number; headers?: HeadersInit } => {
  let headerTimeoutMs: number | undefined
  let cleanedHeaders: HeadersInit | undefined = headers

  if (headers instanceof Headers) {
    headerTimeoutMs = toValidTimeoutMs(headers.get(INTERNAL_TIMEOUT_HEADER))
    if (headers.has(INTERNAL_TIMEOUT_HEADER)) {
      const next = new Headers(headers)
      next.delete(INTERNAL_TIMEOUT_HEADER)
      cleanedHeaders = next
    }
  } else if (Array.isArray(headers)) {
    const filtered: Array<[string, string]> = []
    for (const entry of headers) {
      if (entry[0].toLowerCase() === INTERNAL_TIMEOUT_HEADER) {
        headerTimeoutMs = toValidTimeoutMs(entry[1]) ?? headerTimeoutMs
      } else {
        filtered.push(entry)
      }
    }
    cleanedHeaders = filtered
  } else if (headers && typeof headers === 'object') {
    const next: Record<string, string> = {}
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === INTERNAL_TIMEOUT_HEADER) {
        headerTimeoutMs = toValidTimeoutMs(value) ?? headerTimeoutMs
      } else if (value !== undefined) {
        next[key] = value
      }
    }
    cleanedHeaders = next
  }

  return {
    timeoutMs: toValidTimeoutMs(explicitTimeoutMs) ?? headerTimeoutMs ?? TRPC_FETCH_TIMEOUT_MS,
    headers: cleanedHeaders,
  }
}

export const fetchWithTimeout = (url: RequestInfo | URL, options?: TimeoutFetchOptions) => {
  const { timeoutMs: explicitTimeoutMs, ...restOptions } = options ?? {}
  const { timeoutMs, headers } = extractTimeoutAndCleanHeaders(restOptions.headers, explicitTimeoutMs)
  const fetchOptions: RequestInit = options
    ? { ...restOptions, ...(headers !== undefined ? { headers } : {}) }
    : {}

  return withDeadline(
    (signal) => fetch(url, { ...fetchOptions, signal }),
    timeoutMs,
    restOptions.signal ?? undefined,
    'trpc.fetch',
  )
}

const baseLinkConfig = {
  url: `${getApiUrl()}/api/trpc`,
  headers: getLinkHeaders,
  fetch: fetchWithTimeout,
  transformer: superjson as any,
}

export const trpcVanillaClient = createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (op) => op.type === 'mutation',
      true: httpLink(baseLinkConfig),
      false: httpBatchLink({
        ...baseLinkConfig,
        maxURLLength: 2083,
      }),
    }),
  ],
})


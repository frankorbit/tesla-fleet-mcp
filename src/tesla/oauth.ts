import { Buffer } from 'node:buffer'
import { z } from 'zod'
import type { AppConfig } from '../config.js'
import type { StoredToken } from './token-store.js'

/**
 * 特斯拉第三方授权（authorization_code + refresh_token）。
 * - token 端点只接受 client_secret_post。
 * - audience 必须是 Fleet API 根地址。
 * - refresh token 单次使用、每次刷新都会轮换，调用方必须保存新值（旧值最多再用 24 小时）。
 */

export type Fetch = typeof fetch

/**
 * 从境外访问 auth.tesla.cn 实测单次 10~13 秒（建连约 4 秒，服务端响应约 9 秒），偶发断连。
 * 单次给 30 秒，网络层失败（断连、超时）再重试一次；HTTP 错误不重试。
 * 重试 refresh 是安全的：被轮换掉的旧 refresh token 在 24 小时内仍然有效。
 */
const TOKEN_TIMEOUT_MS = 30_000
const TOKEN_ATTEMPTS = 2
/** 提前刷新的余量，避免 token 在请求途中过期。 */
export const REFRESH_SKEW_MS = 5 * 60 * 1000

export class TeslaAuthError extends Error {
  constructor(
    readonly code: 'login_required' | 'token_exchange_failed' | 'invalid_token_response',
    readonly status?: number,
  ) {
    super(`Tesla authorization failed: ${code}${status ? ` (${status})` : ''}`)
    this.name = 'TeslaAuthError'
  }
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
})

export function buildAuthorizeUrl(config: AppConfig, state: string): string {
  const url = new URL(config.authorizeUrl)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', config.redirectUri)
  url.searchParams.set('scope', config.scopes.join(' '))
  url.searchParams.set('state', state)
  // 已授权过的车主再次授权时，只补问缺少的 scope。
  url.searchParams.set('prompt_missing_scopes', 'true')
  return url.toString()
}

function decodeJwtSubject(token: string | undefined): string | undefined {
  const payload = token?.split('.')[1]
  if (!payload) return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: unknown }
    return typeof claims.sub === 'string' && claims.sub ? claims.sub : undefined
  } catch {
    return undefined
  }
}

/** fetch 网络层失败是 TypeError，超时是 TimeoutError；这两类才值得重试。 */
function isNetworkFailure(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TypeError' || error.name === 'TimeoutError')
}

async function sendWithRetry(send: () => Promise<Response>): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send()
    } catch (error) {
      if (attempt >= TOKEN_ATTEMPTS || !isNetworkFailure(error)) throw error
    }
  }
}

async function postToken(
  config: AppConfig,
  fetcher: Fetch,
  body: URLSearchParams,
): Promise<z.infer<typeof tokenResponseSchema>> {
  const res = await sendWithRetry(() =>
    fetcher(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    })
  )
  const payload = (await res.json().catch(() => ({}))) as { error?: unknown }
  if (!res.ok) {
    // 上游错误体可能带敏感信息，这里只保留错误码。
    if (payload.error === 'login_required' || payload.error === 'invalid_grant') {
      throw new TeslaAuthError('login_required', res.status)
    }
    throw new TeslaAuthError('token_exchange_failed', res.status)
  }
  const parsed = tokenResponseSchema.safeParse(payload)
  if (!parsed.success) throw new TeslaAuthError('invalid_token_response', res.status)
  return parsed.data
}

function toStoredToken(
  response: z.infer<typeof tokenResponseSchema>,
  fallback: { refreshToken?: string; scopes?: readonly string[]; subject?: string | undefined },
  now: number,
): StoredToken {
  const refreshToken = response.refresh_token ?? fallback.refreshToken
  if (!refreshToken) throw new TeslaAuthError('invalid_token_response')
  const subject = decodeJwtSubject(response.id_token) ??
    decodeJwtSubject(response.access_token) ??
    fallback.subject
  return {
    accessToken: response.access_token,
    refreshToken,
    // 未返回有效期时按 1 小时保守处理，由提前刷新兜底。
    expiresAt: new Date(now + (response.expires_in ?? 3600) * 1000).toISOString(),
    scopes: response.scope ? response.scope.split(' ').filter(Boolean) : [...(fallback.scopes ?? [])],
    ...(subject ? { subject } : {}),
  }
}

export async function exchangeCode(
  config: AppConfig,
  code: string,
  fetcher: Fetch = fetch,
  now = Date.now(),
): Promise<StoredToken> {
  const response = await postToken(
    config,
    fetcher,
    new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      audience: config.fleetApiBaseUrl,
      redirect_uri: config.redirectUri,
    }),
  )
  return toStoredToken(response, { scopes: config.scopes }, now)
}

export async function refreshToken(
  config: AppConfig,
  current: StoredToken,
  fetcher: Fetch = fetch,
  now = Date.now(),
): Promise<StoredToken> {
  const response = await postToken(
    config,
    fetcher,
    new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: config.clientId,
      refresh_token: current.refreshToken,
    }),
  )
  // 特斯拉会轮换 refresh token；万一没返回就沿用旧值。
  return toStoredToken(response, current, now)
}

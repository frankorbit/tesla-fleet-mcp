import type { AppConfig } from '../config.js'
import { type Fetch, REFRESH_SKEW_MS, refreshToken, TeslaAuthError } from './oauth.js'
import type { StoredToken, TokenStore } from './token-store.js'

export class NotAuthorizedError extends Error {
  constructor() {
    super('Tesla account is not connected. Open /auth/login to authorize.')
    this.name = 'NotAuthorizedError'
  }
}

/**
 * 管理当前车主的 access token：快过期时刷新并保存轮换后的 refresh token。
 * 同一时刻只允许一个刷新在途（refresh token 单次使用，并发刷新会把彼此作废）。
 */
export class TeslaSession {
  private refreshing: Promise<StoredToken> | null = null

  constructor(
    private readonly config: AppConfig,
    private readonly store: TokenStore,
    private readonly fetcher: Fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async status(): Promise<{ connected: boolean; scopes?: string[]; expiresAt?: string }> {
    const token = await this.store.load()
    return token ? { connected: true, scopes: token.scopes, expiresAt: token.expiresAt } : { connected: false }
  }

  async connect(token: StoredToken): Promise<void> {
    await this.store.save(token)
  }

  async disconnect(): Promise<void> {
    await this.store.clear()
  }

  async getAccessToken(options: { forceRefresh?: boolean } = {}): Promise<string> {
    const token = await this.store.load()
    if (!token) throw new NotAuthorizedError()
    const expiresAt = Date.parse(token.expiresAt)
    if (!options.forceRefresh && expiresAt - this.now() > REFRESH_SKEW_MS) return token.accessToken
    return (await this.refresh(token)).accessToken
  }

  private refresh(current: StoredToken): Promise<StoredToken> {
    this.refreshing ??= (async () => {
      try {
        const next = await refreshToken(this.config, current, this.fetcher, this.now())
        await this.store.save(next)
        return next
      } catch (error) {
        if (error instanceof TeslaAuthError && error.code === 'login_required') {
          // refresh token 已失效（过期、被轮换淘汰或改了密码）：清掉本地授权，要求重新登录。
          await this.store.clear()
          throw new NotAuthorizedError()
        }
        throw error
      } finally {
        this.refreshing = null
      }
    })()
    return this.refreshing
  }
}

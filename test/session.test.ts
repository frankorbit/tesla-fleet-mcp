import { describe, expect, it, vi } from 'vitest'
import { NotAuthorizedError, TeslaSession } from '../src/tesla/session.js'
import { json, MemoryTokenStore, testConfig, validToken } from './helpers.js'

const config = testConfig()

describe('TeslaSession', () => {
  it('returns the stored access token while it is fresh', async () => {
    const fetcher = vi.fn()
    const session = new TeslaSession(config, new MemoryTokenStore(validToken()), fetcher)
    expect(await session.getAccessToken()).toBe('access-1')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('refreshes near expiry and persists the rotated refresh token', async () => {
    const store = new MemoryTokenStore(validToken({ expiresAt: new Date(Date.now() + 60_000).toISOString() }))
    const fetcher = vi.fn(async () => json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
    const session = new TeslaSession(config, store, fetcher)

    expect(await session.getAccessToken()).toBe('access-2')
    expect(store.token).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' })
  })

  it('shares one in-flight refresh between concurrent callers', async () => {
    const store = new MemoryTokenStore(validToken({ expiresAt: new Date(0).toISOString() }))
    const fetcher = vi.fn(async () => json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
    const session = new TeslaSession(config, store, fetcher)

    const tokens = await Promise.all([session.getAccessToken(), session.getAccessToken()])

    expect(tokens).toEqual(['access-2', 'access-2'])
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('clears the stored token and asks for sign-in when the refresh token is rejected', async () => {
    const store = new MemoryTokenStore(validToken({ expiresAt: new Date(0).toISOString() }))
    const fetcher = vi.fn(async () => json(401, { error: 'login_required' }))
    const session = new TeslaSession(config, store, fetcher)

    await expect(session.getAccessToken()).rejects.toBeInstanceOf(NotAuthorizedError)
    expect(store.token).toBeNull()
  })

  it('keeps the stored token when the token endpoint fails transiently', async () => {
    const store = new MemoryTokenStore(validToken({ expiresAt: new Date(0).toISOString() }))
    const fetcher = vi.fn(async () => json(503))
    const session = new TeslaSession(config, store, fetcher)

    await expect(session.getAccessToken()).rejects.toMatchObject({ code: 'token_exchange_failed' })
    expect(store.token).not.toBeNull()
  })

  it('reports not authorized without a stored token', async () => {
    const session = new TeslaSession(config, new MemoryTokenStore(), vi.fn())
    await expect(session.getAccessToken()).rejects.toBeInstanceOf(NotAuthorizedError)
  })
})

import { describe, expect, it, vi } from 'vitest'
import { buildAuthorizeUrl, exchangeCode, refreshToken, TeslaAuthError } from '../src/tesla/oauth.js'
import { json, jwt, testConfig, validToken } from './helpers.js'

const config = testConfig()

type FetchMock = { mock: { calls: unknown[][] } }

function requestOf(fetcher: FetchMock) {
  const [url, init] = fetcher.mock.calls[0] as [string, RequestInit]
  return { url, form: Object.fromEntries(new URLSearchParams(String(init.body))) }
}

describe('buildAuthorizeUrl', () => {
  it('requests every vehicle scope on the CN authorize endpoint', () => {
    const url = new URL(buildAuthorizeUrl(config, 'state-1'))
    expect(`${url.origin}${url.pathname}`).toBe('https://auth.tesla.cn/oauth2/v3/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-id',
      redirect_uri: 'http://localhost:3000/auth/callback',
      scope: 'openid offline_access user_data vehicle_device_data vehicle_location vehicle_cmds vehicle_charging_cmds',
      state: 'state-1',
      prompt_missing_scopes: 'true',
    })
  })
})

describe('exchangeCode', () => {
  it('posts client_secret_post credentials with the Fleet API audience', async () => {
    const fetcher = vi.fn(async () =>
      json(200, {
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        id_token: jwt({ sub: 'tesla-user' }),
        expires_in: 28800,
        scope: 'openid offline_access vehicle_device_data',
      })
    )

    const token = await exchangeCode(config, 'code-1', fetcher, 0)

    expect(requestOf(fetcher).url).toBe('https://auth.tesla.cn/oauth2/v3/token')
    expect(requestOf(fetcher).form).toEqual({
      grant_type: 'authorization_code',
      client_id: 'client-id',
      client_secret: 'client-secret',
      code: 'code-1',
      audience: 'https://fleet-api.prd.cn.vn.cloud.tesla.cn',
      redirect_uri: 'http://localhost:3000/auth/callback',
    })
    expect(token).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: new Date(28_800_000).toISOString(),
      scopes: ['openid', 'offline_access', 'vehicle_device_data'],
      subject: 'tesla-user',
    })
  })

  it('fails without a refresh token, since offline access is required', async () => {
    const fetcher = vi.fn(async () => json(200, { access_token: 'access-1', expires_in: 3600 }))
    await expect(exchangeCode(config, 'code-1', fetcher)).rejects.toMatchObject({ code: 'invalid_token_response' })
  })

  it('maps an upstream rejection without leaking the response body', async () => {
    const fetcher = vi.fn(async () => json(400, { error: 'invalid_auth_code', detail: 'secret-ish' }))
    const error = await exchangeCode(config, 'bad', fetcher).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TeslaAuthError)
    expect(String((error as Error).message)).not.toContain('secret-ish')
  })
})

describe('refreshToken', () => {
  it('refreshes with client_id only and keeps the rotated refresh token', async () => {
    const fetcher = vi.fn(async () => json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))

    const next = await refreshToken(config, validToken({ subject: 'tesla-user' }), fetcher, 0)

    expect(requestOf(fetcher).form).toEqual({ grant_type: 'refresh_token', client_id: 'client-id', refresh_token: 'refresh-1' })
    expect(next).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2', subject: 'tesla-user' })
  })

  it('reports login_required when Tesla rejects the refresh token', async () => {
    const fetcher = vi.fn(async () => json(401, { error: 'login_required' }))
    await expect(refreshToken(config, validToken(), fetcher)).rejects.toMatchObject({ code: 'login_required' })
  })

  it('retries once when the token request fails at the network level', async () => {
    let calls = 0
    const fetcher = vi.fn(async () => {
      calls += 1
      if (calls === 1) throw new TypeError('fetch failed')
      return json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    })
    expect(await refreshToken(config, validToken(), fetcher, 0)).toMatchObject({ accessToken: 'access-2' })
    expect(calls).toBe(2)
  })

  it('does not retry HTTP errors or a second network failure', async () => {
    const rejected = vi.fn(async () => json(503))
    await expect(refreshToken(config, validToken(), rejected)).rejects.toMatchObject({ code: 'token_exchange_failed' })
    expect(rejected).toHaveBeenCalledTimes(1)

    const offline = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(refreshToken(config, validToken(), offline)).rejects.toBeInstanceOf(TypeError)
    expect(offline).toHaveBeenCalledTimes(2)
  })
})


import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { vi } from 'vitest'
import { type AppConfig, DEFAULT_SCOPES } from '../src/config.js'
import type { StoredToken, TokenStore } from '../src/tesla/token-store.js'

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    host: '127.0.0.1',
    publicBaseUrl: 'http://localhost:3000',
    redirectUri: 'http://localhost:3000/auth/callback',
    dataDir: '/tmp/unused',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    authorizeUrl: 'https://auth.tesla.cn/oauth2/v3/authorize',
    tokenUrl: 'https://auth.tesla.cn/oauth2/v3/token',
    fleetApiBaseUrl: 'https://fleet-api.prd.cn.vn.cloud.tesla.cn',
    scopes: DEFAULT_SCOPES,
    inviteCode: undefined,
    commandProxyUrl: undefined,
    partnerDomain: undefined,
    publicKeyFile: undefined,
    amapKey: undefined,
    guideVideoFile: undefined,
    coordinateSystem: 'wgs84',
    telemetry: undefined,
    tokenEncryptionKey: randomBytes(32),
    ...overrides,
  }
}

export class MemoryTokenStore implements TokenStore {
  constructor(public token: StoredToken | null = null) {}
  load = vi.fn(async () => this.token)
  save = vi.fn(async (token: StoredToken) => {
    this.token = token
  })
  clear = vi.fn(async () => {
    this.token = null
  })
}

export function jwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none' })}.${encode(claims)}.signature`
}

export function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? '{}' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export function validToken(overrides: Partial<StoredToken> = {}): StoredToken {
  return {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    scopes: [...DEFAULT_SCOPES],
    ...overrides,
  }
}

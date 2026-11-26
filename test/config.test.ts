import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CN_DEFAULTS, ConfigError, loadConfig } from '../src/config.js'

const baseEnv = {
  TESLA_CLIENT_ID: 'client-id',
  TESLA_CLIENT_SECRET: 'secret',
  TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
}
const noKeychain = () => undefined

describe('loadConfig', () => {
  it('defaults to the China region and a localhost callback', () => {
    const config = loadConfig(baseEnv, noKeychain)
    expect(config.authorizeUrl).toBe(CN_DEFAULTS.authorizeUrl)
    expect(config.tokenUrl).toBe(CN_DEFAULTS.tokenUrl)
    expect(config.fleetApiBaseUrl).toBe(CN_DEFAULTS.fleetApiBaseUrl)
    expect(config.redirectUri).toBe('http://localhost:3000/auth/callback')
    expect(config.host).toBe('127.0.0.1')
  })

  it('derives the callback from PUBLIC_BASE_URL', () => {
    const config = loadConfig({ ...baseEnv, PUBLIC_BASE_URL: 'https://car.example.com/' }, noKeychain)
    expect(config.redirectUri).toBe('https://car.example.com/auth/callback')
    expect(config.host).toBe('0.0.0.0')
  })

  it('reads the client secret from the keychain when the env var is unset', () => {
    const { TESLA_CLIENT_SECRET: _omit, ...env } = baseEnv
    const config = loadConfig(env, (service) => (service === 'tesla-fleet-client-secret' ? 'from-keychain' : undefined))
    expect(config.clientSecret).toBe('from-keychain')
  })

  it('treats the invite code as optional but rejects a short one', () => {
    expect(loadConfig(baseEnv, noKeychain).inviteCode).toBeUndefined()
    expect(loadConfig({ ...baseEnv, INVITE_CODE: 'family-2026' }, noKeychain).inviteCode).toBe('family-2026')
    expect(() => loadConfig({ ...baseEnv, INVITE_CODE: 'short' }, noKeychain)).toThrow(ConfigError)
  })

  it('rejects a missing client secret and a bad encryption key', () => {
    const { TESLA_CLIENT_SECRET: _omit, ...withoutSecret } = baseEnv
    expect(() => loadConfig(withoutSecret, noKeychain)).toThrow(ConfigError)
    expect(() => loadConfig({ ...baseEnv, TOKEN_ENCRYPTION_KEY: 'abc' }, noKeychain)).toThrow(ConfigError)
  })

  it('reads custom scopes but always requires openid and offline_access', () => {
    expect(loadConfig(baseEnv, noKeychain).scopes).toContain('vehicle_location')
    expect(loadConfig({ ...baseEnv, TESLA_SCOPES: 'openid, offline_access vehicle_device_data' }, noKeychain).scopes)
      .toEqual(['openid', 'offline_access', 'vehicle_device_data'])
    expect(() => loadConfig({ ...baseEnv, TESLA_SCOPES: 'openid vehicle_device_data' }, noKeychain)).toThrow(ConfigError)
  })

  it('rejects plain http outside localhost', () => {
    expect(() => loadConfig({ ...baseEnv, PUBLIC_BASE_URL: 'http://car.example.com' }, noKeychain)).toThrow(
      ConfigError,
    )
  })
})

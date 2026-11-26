import { execFileSync } from 'node:child_process'
import { Buffer } from 'node:buffer'
import path from 'node:path'

/** 国区默认值：开发者应用建在 developer.tesla.cn。海外部署需覆盖这三个地址。 */
export const CN_DEFAULTS = {
  authorizeUrl: 'https://auth.tesla.cn/oauth2/v3/authorize',
  tokenUrl: 'https://auth.tesla.cn/oauth2/v3/token',
  fleetApiBaseUrl: 'https://fleet-api.prd.cn.vn.cloud.tesla.cn',
} as const

/** 一期只读。openid + offline_access 缺一个就拿不到 refresh token。 */
export const DEFAULT_SCOPES = ['openid', 'offline_access', 'vehicle_device_data'] as const

const DEFAULT_KEYCHAIN_SERVICE = 'tesla-fleet-client-secret'
const MIN_ACCESS_KEY_LENGTH = 32

export interface AppConfig {
  port: number
  /** 监听地址：本地默认只绑 127.0.0.1，部署（PUBLIC_BASE_URL 非 localhost）默认 0.0.0.0。 */
  host: string
  publicBaseUrl: string
  redirectUri: string
  dataDir: string
  clientId: string
  clientSecret: string
  authorizeUrl: string
  tokenUrl: string
  fleetApiBaseUrl: string
  scopes: readonly string[]
  /** MCP 客户端（如 Today）调用 /mcp 时携带的 Bearer，也是发起 /auth/login 的口令。 */
  accessKey: string
  /** AES-256-GCM 密钥，用于加密落盘的特斯拉 token。 */
  tokenEncryptionKey: Buffer
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

type Env = Readonly<Record<string, string | undefined>>
type KeychainReader = (service: string) => string | undefined

function readEnv(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value ? value : undefined
}

function requireEnv(env: Env, name: string, hint: string): string {
  const value = readEnv(env, name)
  if (!value) throw new ConfigError(`${name} is required. ${hint}`)
  return value
}

/** 只在 macOS 上读钥匙串；读不到返回 undefined。密钥只留在内存，不写日志。 */
export const readMacKeychain: KeychainReader = (service) => {
  if (process.platform !== 'darwin') return undefined
  try {
    const value = execFileSync('security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return value || undefined
  } catch {
    return undefined
  }
}

function parseEncryptionKey(raw: string): Buffer {
  const key = Buffer.from(raw, 'base64')
  if (key.length !== 32) {
    throw new ConfigError('TOKEN_ENCRYPTION_KEY must be 32 bytes encoded as base64. Run `npm run setup`.')
  }
  return key
}

function parsePort(raw: string | undefined): number {
  if (!raw) return 3000
  const port = Number(raw)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ConfigError('PORT must be an integer between 1 and 65535.')
  }
  return port
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

function parseHttpsUrl(name: string, raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(`${name} must be a valid URL.`)
  }
  // 与特斯拉后台一致：只有 localhost 允许 http。
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new ConfigError(`${name} must use https (http is only allowed for localhost).`)
  }
  return url.toString().replace(/\/+$/u, '')
}

export function loadConfig(env: Env = process.env, readKeychain: KeychainReader = readMacKeychain): AppConfig {
  const port = parsePort(readEnv(env, 'PORT'))
  const publicBaseUrl = parseHttpsUrl(
    'PUBLIC_BASE_URL',
    readEnv(env, 'PUBLIC_BASE_URL') ?? `http://localhost:${port}`,
  )
  const keychainService = readEnv(env, 'TESLA_CLIENT_SECRET_KEYCHAIN_SERVICE') ?? DEFAULT_KEYCHAIN_SERVICE
  const clientSecret = readEnv(env, 'TESLA_CLIENT_SECRET') ?? readKeychain(keychainService)
  if (!clientSecret) {
    throw new ConfigError(
      `TESLA_CLIENT_SECRET is not set and no macOS Keychain item "${keychainService}" was found.`,
    )
  }
  const accessKey = requireEnv(env, 'MCP_ACCESS_KEY', 'Run `npm run setup` to generate one.')
  if (accessKey.length < MIN_ACCESS_KEY_LENGTH) {
    throw new ConfigError(`MCP_ACCESS_KEY must be at least ${MIN_ACCESS_KEY_LENGTH} characters.`)
  }

  return {
    port,
    host: readEnv(env, 'HOST') ?? (isLocalHost(new URL(publicBaseUrl).hostname) ? '127.0.0.1' : '0.0.0.0'),
    publicBaseUrl,
    redirectUri: parseHttpsUrl(
      'TESLA_REDIRECT_URI',
      readEnv(env, 'TESLA_REDIRECT_URI') ?? `${publicBaseUrl}/auth/callback`,
    ),
    dataDir: path.resolve(readEnv(env, 'DATA_DIR') ?? 'data'),
    clientId: requireEnv(env, 'TESLA_CLIENT_ID', 'Copy it from your Tesla developer app.'),
    clientSecret,
    authorizeUrl: readEnv(env, 'TESLA_AUTHORIZE_URL') ?? CN_DEFAULTS.authorizeUrl,
    tokenUrl: readEnv(env, 'TESLA_TOKEN_URL') ?? CN_DEFAULTS.tokenUrl,
    fleetApiBaseUrl: (readEnv(env, 'TESLA_FLEET_API_BASE_URL') ?? CN_DEFAULTS.fleetApiBaseUrl)
      .replace(/\/+$/u, ''),
    scopes: DEFAULT_SCOPES,
    accessKey,
    tokenEncryptionKey: parseEncryptionKey(
      requireEnv(env, 'TOKEN_ENCRYPTION_KEY', 'Run `npm run setup` to generate one.'),
    ),
  }
}

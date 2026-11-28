import { execFileSync } from 'node:child_process'
import { Buffer } from 'node:buffer'
import path from 'node:path'

/** 国区默认值：开发者应用建在 developer.tesla.cn。海外部署需覆盖这三个地址。 */
export const CN_DEFAULTS = {
  authorizeUrl: 'https://auth.tesla.cn/oauth2/v3/authorize',
  tokenUrl: 'https://auth.tesla.cn/oauth2/v3/token',
  fleetApiBaseUrl: 'https://fleet-api.prd.cn.vn.cloud.tesla.cn',
} as const

/**
 * 全部车辆权限：数据、位置、账号资料、车辆指令、充电指令。不含能源产品。
 * openid + offline_access 缺一个就拿不到 refresh token。
 */
export const DEFAULT_SCOPES = [
  'openid',
  'offline_access',
  'user_data',
  'vehicle_device_data',
  'vehicle_location',
  'vehicle_cmds',
  'vehicle_charging_cmds',
] as const

/** 拿 refresh token 必需的两项，TESLA_SCOPES 自定义时也必须包含。 */
const REQUIRED_SCOPES = ['openid', 'offline_access']
const DEFAULT_KEYCHAIN_SERVICE = 'tesla-fleet-client-secret'
const MIN_INVITE_CODE_LENGTH = 8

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
  /** 本机特斯拉签名代理地址；未配置时不注册任何控车工具。 */
  commandProxyUrl: string | undefined
  /** 合作方注册的域名，用于生成虚拟钥匙配对链接 https://tesla.com/_ak/<domain>。 */
  partnerDomain: string | undefined
  /** 应用公钥（PEM）文件；配置后在 /.well-known/appspecific/com.tesla.3p.public-key.pem 发布。 */
  publicKeyFile: string | undefined
  /** /guide 演示视频路径；默认 DATA_DIR/public/guide-demo.mp4，文件不存在就不显示。 */
  guideVideoFile: string | undefined
  /** 高德 Web 服务 Key：把车辆坐标换成地名；未配置时只返回坐标。 */
  amapKey: string | undefined
  /** 车辆上报坐标所用坐标系，决定调用高德前是否转换成 GCJ-02。 */
  coordinateSystem: 'wgs84' | 'gcj02'
  /** 行程记录（Fleet Telemetry）：车辆连接的主机名、端口与 TLS 目录；未配置时不启用。 */
  telemetry: { hostname: string; port: number; tlsDir: string; binary: string } | undefined
  /** 设置后，车主必须输入邀请码才能发起授权；不设则任何特斯拉车主都能自助接入。 */
  inviteCode: string | undefined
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

/** TELEMETRY_HOSTNAME 与 TELEMETRY_TLS_DIR（entrypoint 生成证书后设置）都有时才启用行程记录。 */
function parseTelemetry(env: Env): AppConfig['telemetry'] {
  const hostname = readEnv(env, 'TELEMETRY_HOSTNAME')
  const tlsDir = readEnv(env, 'TELEMETRY_TLS_DIR')
  if (!hostname || !tlsDir) return undefined
  return {
    hostname,
    port: parsePort(readEnv(env, 'TELEMETRY_PORT') ?? '8443'),
    tlsDir,
    binary: readEnv(env, 'TELEMETRY_BINARY') ?? '/usr/local/bin/fleet-telemetry',
  }
}

/** TESLA_SCOPES 用空格或逗号分隔；开发者应用没开的权限可以从这里去掉，不用改代码。 */
function parseScopes(raw: string | undefined): readonly string[] {
  if (!raw) return DEFAULT_SCOPES
  const scopes = [...new Set(raw.split(/[\s,]+/u).filter(Boolean))]
  const missing = REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope))
  if (missing.length) throw new ConfigError(`TESLA_SCOPES must include ${missing.join(' and ')}.`)
  return scopes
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
  const commandProxyUrl = readEnv(env, 'TESLA_COMMAND_PROXY_URL')
  const inviteCode = readEnv(env, 'INVITE_CODE')
  if (inviteCode !== undefined && inviteCode.length < MIN_INVITE_CODE_LENGTH) {
    throw new ConfigError(`INVITE_CODE must be at least ${MIN_INVITE_CODE_LENGTH} characters.`)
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
    scopes: parseScopes(readEnv(env, 'TESLA_SCOPES')),
    inviteCode,
    commandProxyUrl: commandProxyUrl ? parseHttpsUrl('TESLA_COMMAND_PROXY_URL', commandProxyUrl) : undefined,
    partnerDomain: readEnv(env, 'TESLA_PARTNER_DOMAIN'),
    publicKeyFile: readEnv(env, 'TESLA_PUBLIC_KEY_FILE'),
    amapKey: readEnv(env, 'AMAP_KEY'),
    guideVideoFile: readEnv(env, 'GUIDE_VIDEO_FILE'),
    coordinateSystem: readEnv(env, 'TESLA_COORDINATE_SYSTEM') === 'gcj02' ? 'gcj02' : 'wgs84',
    telemetry: parseTelemetry(env),
    tokenEncryptionKey: parseEncryptionKey(
      requireEnv(env, 'TOKEN_ENCRYPTION_KEY', 'Run `npm run setup` to generate one.'),
    ),
  }
}

import { existsSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig } from './config.js'
import { AmapGeocoder } from './geo/amap.js'
import { createApp } from './server.js'
import { TelemetryReceiver } from './telemetry/receiver.js'
import { TelemetryStore } from './telemetry/store.js'
import { UserStore } from './users/user-store.js'

// 本地开发读 .env.local；部署环境直接用平台注入的环境变量。
if (existsSync('.env.local')) process.loadEnvFile('.env.local')

let config
try {
  config = loadConfig()
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`Configuration error: ${error.message}`)
    process.exit(1)
  }
  throw error
}

// 从单车主版升级上来：旧的共用 Key 和 token 文件都不再使用，提醒运维让车主重新授权。
if (process.env['MCP_ACCESS_KEY'] || existsSync(path.join(config.dataDir, 'tesla-token.enc'))) {
  console.warn(
    'Migration: MCP_ACCESS_KEY and data/tesla-token.enc are no longer used. ' +
      `Each owner must sign in again at ${config.publicBaseUrl}/auth/login and use their personal key.`,
  )
}
if (!config.inviteCode && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/u.test(`${config.publicBaseUrl}/`)) {
  console.warn('Warning: INVITE_CODE is not set, so any Tesla owner can connect to this public server.')
}

const users = new UserStore(config.dataDir, config.tokenEncryptionKey)
const geocoder = config.amapKey ? new AmapGeocoder(config.amapKey, config.coordinateSystem) : undefined

// 行程记录要靠签名代理下发推送配置，没有代理就不启动接收服务。
let telemetry: Parameters<typeof createApp>[0]['telemetry']
if (config.telemetry && config.commandProxyUrl) {
  const store = new TelemetryStore(config.dataDir, config.tokenEncryptionKey)
  const receiver = new TelemetryReceiver({ ...config.telemetry, store, geocoder })
  await receiver.start()
  // 部署或迁移时 Fly 发 SIGTERM/SIGINT：先保存进行中的行程状态再退出。
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void receiver.stop().finally(() => process.exit(0))
    })
  }
  telemetry = {
    store,
    settings: TelemetryReceiver.settings(config.telemetry.tlsDir, config.telemetry.hostname, config.telemetry.port),
  }
}

const app = createApp({ config, users, ...(telemetry ? { telemetry } : {}), ...(geocoder ? { geocoder } : {}) })

app.listen(config.port, config.host, () => {
  console.log(`tesla-fleet-mcp listening on ${config.publicBaseUrl}`)
  console.log(`  Connect Tesla: ${config.publicBaseUrl}/auth/login`)
  console.log(`  MCP endpoint:  ${config.publicBaseUrl}/mcp`)
  console.log(`  Sign-up:       ${config.inviteCode ? 'invite code required' : 'open to any Tesla owner'}`)
  console.log(`  Commands:      ${config.commandProxyUrl ? 'enabled' : 'disabled'}`)
  console.log(`  Place names:   ${geocoder ? `AMap (${config.coordinateSystem} input)` : 'disabled'}`)
  console.log(`  Trips:         ${telemetry ? `receiving on ${telemetry.settings.hostname}:${telemetry.settings.port}` : 'disabled'}`)
})

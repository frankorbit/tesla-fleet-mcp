import { existsSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig } from './config.js'
import { createApp } from './server.js'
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
const app = createApp({ config, users })

app.listen(config.port, config.host, () => {
  console.log(`tesla-fleet-mcp listening on ${config.publicBaseUrl}`)
  console.log(`  Connect Tesla: ${config.publicBaseUrl}/auth/login`)
  console.log(`  MCP endpoint:  ${config.publicBaseUrl}/mcp`)
  console.log(`  Sign-up:       ${config.inviteCode ? 'invite code required' : 'open to any Tesla owner'}`)
})

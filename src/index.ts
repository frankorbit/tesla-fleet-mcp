import { existsSync } from 'node:fs'
import { ConfigError, loadConfig } from './config.js'
import { createApp } from './server.js'
import { TeslaSession } from './tesla/session.js'
import { FileTokenStore } from './tesla/token-store.js'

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

const session = new TeslaSession(config, new FileTokenStore(config.dataDir, config.tokenEncryptionKey))
const app = createApp({ config, session })

app.listen(config.port, config.host, () => {
  console.log(`tesla-fleet-mcp listening on ${config.publicBaseUrl}`)
  console.log(`  Connect Tesla: ${config.publicBaseUrl}/auth/login`)
  console.log(`  MCP endpoint:  ${config.publicBaseUrl}/mcp`)
})

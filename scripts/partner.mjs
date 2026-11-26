#!/usr/bin/env node
// 合作方注册（每个开发者应用、每个区域只需一次）：
//   npm run partner -- keygen              生成 EC P-256 密钥对到 keys/
//   npm run partner -- register <domain>   用 client_credentials 调 partner_accounts 注册域名
// 不在终端打印 client secret、partner token 或私钥。
import { execFileSync } from 'node:child_process'
import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const PUBLIC_KEY_PATH = '/.well-known/appspecific/com.tesla.3p.public-key.pem'
const CN = {
  tokenUrl: 'https://auth.tesla.cn/oauth2/v3/token',
  fleetApiBaseUrl: 'https://fleet-api.prd.cn.vn.cloud.tesla.cn',
}

if (existsSync('.env.local')) process.loadEnvFile('.env.local')
const env = (name) => process.env[name]?.trim() || undefined

function fail(message) {
  console.error(message)
  process.exit(1)
}

function clientSecret() {
  const fromEnv = env('TESLA_CLIENT_SECRET')
  if (fromEnv) return fromEnv
  if (process.platform !== 'darwin') fail('TESLA_CLIENT_SECRET is not set.')
  const service = env('TESLA_CLIENT_SECRET_KEYCHAIN_SERVICE') ?? 'tesla-fleet-client-secret'
  try {
    return execFileSync('security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    fail(`TESLA_CLIENT_SECRET is not set and no Keychain item "${service}" was found.`)
  }
}

function keygen() {
  const privatePath = 'keys/private-key.pem'
  const publicPath = 'keys/com.tesla.3p.public-key.pem'
  if (existsSync(privatePath)) fail(`${privatePath} already exists; refusing to overwrite it.`)
  mkdirSync('keys', { recursive: true, mode: 0o700 })
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  writeFileSync(privatePath, privateKey.export({ type: 'sec1', format: 'pem' }), { mode: 0o600, flag: 'wx' })
  writeFileSync(publicPath, publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' })
  console.log(`Created ${privatePath} (keep it private and back it up) and ${publicPath}.`)
  console.log(`Publish ${publicPath} at https://<your-domain>${PUBLIC_KEY_PATH}`)
}

async function register(domain) {
  if (!domain || domain.includes('/')) fail('Usage: npm run partner -- register <domain>, e.g. example.github.io')
  const clientId = env('TESLA_CLIENT_ID') ?? fail('TESLA_CLIENT_ID is not set.')
  const tokenUrl = env('TESLA_TOKEN_URL') ?? CN.tokenUrl
  const baseUrl = (env('TESLA_FLEET_API_BASE_URL') ?? CN.fleetApiBaseUrl).replace(/\/+$/u, '')

  // 先确认公钥已经公开可访问，且和本地生成的一致，否则特斯拉会拒绝注册。
  const hosted = await fetch(`https://${domain}${PUBLIC_KEY_PATH}`)
  if (!hosted.ok) fail(`Public key not reachable at https://${domain}${PUBLIC_KEY_PATH} (${hosted.status}).`)
  const hostedPem = await hosted.text()
  if (existsSync('keys/com.tesla.3p.public-key.pem')) {
    const local = createPublicKey(readFileSync('keys/com.tesla.3p.public-key.pem', 'utf8'))
    if (!createPublicKey(hostedPem).equals(local)) fail('The hosted public key does not match keys/com.tesla.3p.public-key.pem.')
  }

  const tokenRes = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret(),
      scope: 'openid vehicle_device_data',
      audience: baseUrl,
    }),
  })
  const tokenBody = await tokenRes.json().catch(() => ({}))
  if (!tokenRes.ok || typeof tokenBody.access_token !== 'string') {
    fail(`Partner token request failed (${tokenRes.status}${tokenBody.error ? `: ${tokenBody.error}` : ''}).`)
  }

  const res = await fetch(`${baseUrl}/api/1/partner_accounts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenBody.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ domain }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) fail(`Partner registration failed (${res.status}): ${JSON.stringify(body.error ?? body)}`)
  console.log(`Registered ${domain} with ${baseUrl}.`)
}

const [command, arg] = process.argv.slice(2)
if (command === 'keygen') keygen()
else if (command === 'register') await register(arg)
else fail('Usage: npm run partner -- keygen | register <domain>')

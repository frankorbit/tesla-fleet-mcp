import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import express, { type NextFunction, type Request, type Response } from 'express'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { AppConfig } from './config.js'
import { createMcpServer } from './mcp.js'
import { FleetClient } from './tesla/fleet-client.js'
import { buildAuthorizeUrl, exchangeCode, type Fetch } from './tesla/oauth.js'
import type { TeslaSession } from './tesla/session.js'

const STATE_TTL_MS = 10 * 60 * 1000
const MAX_PENDING_STATES = 20

/** 比较摘要而不是原文，长度不同也走常量时间。 */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest()
  const right = createHash('sha256').update(b).digest()
  return timingSafeEqual(left, right)
}

function bearerToken(req: Request): string | undefined {
  // 认证方案名大小写不敏感（RFC 9110），部分客户端会发 `bearer`。
  const match = /^Bearer\s+(.+)$/iu.exec(req.get('authorization') ?? '')
  return match?.[1]?.trim()
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 16px;line-height:1.6}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin-top:8px}</style>
</head><body>${body}</body></html>`
}

/** 授权 state：一次性、10 分钟过期、只保留最近 20 个，防止被刷爆内存。 */
class PendingStates {
  private readonly states = new Map<string, number>()

  issue(now = Date.now()): string {
    for (const [state, expiresAt] of this.states) {
      if (expiresAt <= now) this.states.delete(state)
    }
    while (this.states.size >= MAX_PENDING_STATES) {
      const oldest = this.states.keys().next().value
      if (oldest === undefined) break
      this.states.delete(oldest)
    }
    const state = randomBytes(24).toString('base64url')
    this.states.set(state, now + STATE_TTL_MS)
    return state
  }

  consume(state: string, now = Date.now()): boolean {
    const expiresAt = this.states.get(state)
    this.states.delete(state)
    return expiresAt !== undefined && expiresAt > now
  }
}

export function createApp(input: { config: AppConfig; session: TeslaSession; fetcher?: Fetch }) {
  const { config, session } = input
  const fetcher = input.fetcher ?? fetch
  const client = new FleetClient(config.fleetApiBaseUrl, session, fetcher)
  const pendingStates = new PendingStates()
  const app = express()

  app.disable('x-powered-by')
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Referrer-Policy', 'no-referrer')
    next()
  })

  const requireAccessKey = (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req)
    if (!token || !safeEqual(token, config.accessKey)) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' })
      return
    }
    next()
  }

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true })
  })

  // 发起授权需要访问 Key：否则公网上任何人都能把自己的特斯拉账号绑到这个服务上。
  app.get('/auth/login', (_req, res) => {
    res.type('html').send(page(
      '连接特斯拉',
      `<h1>连接特斯拉</h1><p>输入服务的访问 Key，然后跳转到特斯拉登录授权。</p>
<form method="post" action="/auth/login"><input type="password" name="key" autocomplete="off" placeholder="MCP_ACCESS_KEY" required>
<button type="submit">去特斯拉授权</button></form>`,
    ))
  })

  app.post('/auth/login', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    const key = typeof req.body?.key === 'string' ? req.body.key : ''
    if (!key || !safeEqual(key, config.accessKey)) {
      res.status(401).type('html').send(page('访问 Key 不正确', '<h1>访问 Key 不正确</h1><p><a href="/auth/login">重试</a></p>'))
      return
    }
    res.redirect(303, buildAuthorizeUrl(config, pendingStates.issue()))
  })

  app.get('/auth/callback', async (req, res) => {
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : ''
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : ''
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : ''
    if (!state || !pendingStates.consume(state)) {
      res.status(400).type('html').send(page('授权已失效', '<h1>授权已失效</h1><p>请从 <a href="/auth/login">/auth/login</a> 重新发起。</p>'))
      return
    }
    if (error || !code) {
      const safeError = error.replace(/[^a-z_]/giu, '').slice(0, 64) || 'missing_code'
      res.status(400).type('html').send(page('授权未完成', `<h1>授权未完成</h1><p>特斯拉返回：${safeError}</p>`))
      return
    }
    try {
      await session.connect(await exchangeCode(config, code, fetcher))
      res.type('html').send(page('已连接特斯拉', '<h1>已连接特斯拉</h1><p>可以关闭这个页面，回到你的 AI 助手里使用了。</p>'))
    } catch {
      res.status(502).type('html').send(page('授权失败', '<h1>授权失败</h1><p>换取 token 失败，请稍后重试。</p>'))
    }
  })

  app.get('/auth/status', requireAccessKey, async (_req, res) => {
    res.json(await session.status())
  })

  app.post('/auth/logout', requireAccessKey, async (_req, res) => {
    await session.disconnect()
    res.json({ connected: false })
  })

  app.post('/mcp', requireAccessKey, express.json({ limit: '1mb' }), async (req, res) => {
    // 无状态：每个请求新建 server 与 transport，请求结束即释放。
    const server = createMcpServer(client)
    // 不传 sessionIdGenerator 即无状态模式（等同 SDK 文档里的 `sessionIdGenerator: undefined`）。
    const transport = new StreamableHTTPServerTransport({})
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    } catch {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null })
      }
    }
  })

  app.all('/mcp', requireAccessKey, (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' })
  })

  return app
}

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import express, { type NextFunction, type Request, type Response } from 'express'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { guidePage } from './guide.js'
import { escapeHtml } from './html.js'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { AppConfig } from './config.js'
import { createMcpServer } from './mcp.js'
import { FleetClient } from './tesla/fleet-client.js'
import { buildAuthorizeUrl, exchangeCode, type Fetch } from './tesla/oauth.js'
import { TeslaSession } from './tesla/session.js'
import type { AmapGeocoder } from './geo/amap.js'
import type { TelemetrySettings } from './telemetry/receiver.js'
import type { TelemetryStore } from './telemetry/store.js'
import { MissingSubjectError, type UserStore } from './users/user-store.js'

const STATE_TTL_MS = 10 * 60 * 1000
const MAX_CONSUMED_STATES = 1000
const STATE_COOKIE = 'tfm_oauth_state'
const AUTH_JOB_COOKIE = 'tfm_auth_job'
const AUTH_JOB_TTL_MS = 15 * 60 * 1000
const MAX_AUTH_JOBS = 200

/** 回调后台任务：换 token 并保存授权。 */
interface AuthJob {
  status: 'pending' | 'done' | 'failed'
  createdAt: number
  issued?: { userId: string; key?: string }
  reason?: string
}

/** 清掉超时任务；数量超限时丢最早的，防止被刷爆内存。 */
function pruneJobs(jobs: Map<string, AuthJob>, now = Date.now()): void {
  for (const [id, job] of jobs) {
    if (now - job.createdAt > AUTH_JOB_TTL_MS) jobs.delete(id)
  }
  while (jobs.size >= MAX_AUTH_JOBS) {
    const oldest = jobs.keys().next().value
    if (oldest === undefined) break
    jobs.delete(oldest)
  }
}

/** 等待页：不依赖 JS，靠 meta refresh 每 2 秒刷新一次。 */
function pendingPage(seconds: number): string {
  return page(
    '正在完成授权',
    `<style>.spin{width:36px;height:36px;border:4px solid #e4e7ec;border-top-color:#16a34a;border-radius:50%;animation:s 1s linear infinite;margin:24px 0}@keyframes s{to{transform:rotate(360deg)}}</style>
<h1>正在完成授权</h1>
<div class="spin" aria-hidden="true"></div>
<p>正在和特斯拉换取授权，通常需要 10～20 秒，请不要关闭这个页面，完成后会自动显示结果。</p>
<p class="muted">已等待 ${seconds} 秒</p>`,
    '<meta http-equiv="refresh" content="2">',
  )
}

/** 比较摘要而不是原文，长度不同也走常量时间。 */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest()
  const right = createHash('sha256').update(b).digest()
  return timingSafeEqual(left, right)
}

export { escapeHtml } from './html.js'

function bearerToken(req: Request): string | undefined {
  // 认证方案名大小写不敏感（RFC 9110），部分客户端会发 `bearer`。
  const match = /^Bearer\s+(.+)$/iu.exec(req.get('authorization') ?? '')
  return match?.[1]?.trim()
}

function page(title: string, body: string, head = ''): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${head}
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:10vh auto;padding:0 16px;line-height:1.6;color:#111}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin-top:8px}
code{word-break:break-all;background:#f3f3f3;padding:2px 4px;border-radius:4px}
.warn{background:#fff6e5;border:1px solid #f0c36d;border-radius:8px;padding:8px 12px}
.muted{color:#666;font-size:14px}</style>
</head><body>${body}</body></html>`
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=')
  }
  return undefined
}

/**
 * 授权 state 绑定发起授权的浏览器：state 本身发给特斯拉，签名后的「state.过期时间.签名」放进
 * HttpOnly Cookie。回调时两者必须一致且未过期。服务端不再维护待用 state 池，别人刷登录接口
 * 挤不掉真实车主的授权；也挡住了把攻击者自己的授权回调塞给车主的登录 CSRF。
 * 已用过的 state 记一小段时间防重放，这个集合被挤满只影响重放防护，不影响正常授权。
 */
class OAuthStates {
  private readonly consumed = new Map<string, number>()

  constructor(private readonly secret: Buffer) {}

  /** rotateKey 随签名一起放进 Cookie：车主在登录页勾选「生成新 Key」，回调时才换 Key。 */
  issue(options: { rotateKey?: boolean } = {}, now = Date.now()): { state: string; cookie: string } {
    const state = randomBytes(24).toString('base64url')
    const expiresAt = now + STATE_TTL_MS
    const flag = options.rotateKey ? '1' : '0'
    return { state, cookie: `${state}.${expiresAt}.${flag}.${this.sign(`${state}.${expiresAt}.${flag}`)}` }
  }

  /** 校验通过返回发起授权时的选项，否则返回 null。 */
  consume(state: string, cookie: string | undefined, now = Date.now()): { rotateKey: boolean } | null {
    const [cookieState, expiresRaw, flag, signature, ...extra] = (cookie ?? '').split('.')
    if (!cookieState || !expiresRaw || !flag || !signature || extra.length > 0) return null
    const expiresAt = Number(expiresRaw)
    if (!safeEqual(signature, this.sign(`${cookieState}.${expiresRaw}.${flag}`))) return null
    if (!Number.isFinite(expiresAt) || expiresAt <= now || !safeEqual(cookieState, state)) return null

    for (const [used, until] of this.consumed) {
      if (until <= now) this.consumed.delete(used)
    }
    if (this.consumed.has(state)) return null
    while (this.consumed.size >= MAX_CONSUMED_STATES) {
      const oldest = this.consumed.keys().next().value
      if (oldest === undefined) break
      this.consumed.delete(oldest)
    }
    this.consumed.set(state, expiresAt)
    return { rotateKey: flag === '1' }
  }

  private sign(value: string): string {
    return createHmac('sha256', this.secret).update(value).digest('base64url')
  }
}

export function createApp(input: {
  config: AppConfig
  users: UserStore
  fetcher?: Fetch
  telemetry?: { store: TelemetryStore; settings: TelemetrySettings }
  geocoder?: AmapGeocoder
}) {
  const { config, users, telemetry, geocoder } = input
  const fetcher = input.fetcher ?? fetch
  // state 签名密钥由 token 加密密钥派生，不需要额外配置。
  const oauthStates = new OAuthStates(
    createHmac('sha256', config.tokenEncryptionKey).update('tesla-fleet-mcp/oauth-state').digest(),
  )
  const secureCookie = config.publicBaseUrl.startsWith('https:') ? '; Secure' : ''
  const loginUrl = `${config.publicBaseUrl}/auth/login`
  const mcpUrl = `${config.publicBaseUrl}/mcp`
  const virtualKeyUrl = config.partnerDomain ? `https://tesla.com/_ak/${config.partnerDomain}` : undefined
  // 每位车主一个 TeslaSession，保证同一车主同一时刻只有一个 refresh 在途。
  const sessions = new Map<string, TeslaSession>()
  const sessionFor = (userId: string) => {
    let session = sessions.get(userId)
    if (!session) {
      session = new TeslaSession(config, users.tokenStore(userId), fetcher)
      sessions.set(userId, session)
    }
    return session
  }

  const app = express()
  app.disable('x-powered-by')
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Referrer-Policy', 'no-referrer')
    next()
  })

  const requireUser = async (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req)
    const userId = token ? await users.findUserIdByKey(token) : null
    if (!userId) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized', login: loginUrl })
      return
    }
    res.locals['userId'] = userId
    next()
  }

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true })
  })

  // 接入指南。演示视频放在持久化磁盘上（可能含车主位置，不进公开仓库），存在时才显示。
  const guideVideo = config.guideVideoFile ?? path.join(config.dataDir, 'public', 'guide-demo.mp4')
  app.get('/guide', (_req, res) => {
    res.type('html').send(guidePage({
      publicBaseUrl: config.publicBaseUrl,
      virtualKeyUrl: config.commandProxyUrl ? virtualKeyUrl : undefined,
      inviteRequired: Boolean(config.inviteCode),
      hasVideo: existsSync(guideVideo),
    }))
  })
  app.get('/guide/demo.mp4', (_req, res) => {
    if (!existsSync(guideVideo)) {
      res.status(404).end()
      return
    }
    // sendFile 支持 Range，手机浏览器拖动进度条时按需加载。
    res.set('Cache-Control', 'public, max-age=3600').sendFile(guideVideo)
  })

  // 特斯拉合作方注册与虚拟钥匙配对都从「合作方域名/.well-known/...」读取应用公钥。
  // 公钥本身是公开的；私钥只在签名代理里。
  const publicKey = config.publicKeyFile ? readFileSync(config.publicKeyFile, 'utf8') : undefined
  if (publicKey) {
    app.get('/.well-known/appspecific/com.tesla.3p.public-key.pem', (_req, res) => {
      res.type('application/x-pem-file').send(publicKey)
    })
  }

  app.get('/auth/login', (_req, res) => {
    const invite = config.inviteCode
      ? '<input type="password" name="invite" autocomplete="off" placeholder="邀请码" required>'
      : ''
    res.type('html').send(page(
      '连接特斯拉',
      `<h1>连接特斯拉</h1>
<p>用特斯拉账号授权后，你会拿到一个<strong>个人 Key</strong>，用来在 Today 等 AI 助手里查询你的车辆状态。</p>
<p class="muted">已经连接过的车主重新授权时，原来的个人 Key 继续有效，Today 等客户端里不用改。</p>
<form method="post" action="/auth/login">${invite}
<label class="muted"><input type="checkbox" name="rotate" value="1" style="width:auto"> 生成新的个人 Key（旧 Key 立即失效，只在 Key 丢失或泄露时勾选）</label>
<button type="submit">去特斯拉授权</button></form>
<p class="muted">不想用了？<a href="/auth/disconnect">断开连接</a></p>`,
    ))
  })

  app.post('/auth/login', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    if (config.inviteCode) {
      const invite = typeof req.body?.invite === 'string' ? req.body.invite : ''
      if (!invite || !safeEqual(invite, config.inviteCode)) {
        res.status(401).type('html').send(page('邀请码不正确', '<h1>邀请码不正确</h1><p><a href="/auth/login">重试</a></p>'))
        return
      }
    }
    const { state, cookie } = oauthStates.issue({ rotateKey: req.body?.rotate === '1' })
    // 特斯拉回调是顶层 GET 跳转，SameSite=Lax 的 Cookie 会随之带上。
    res.set(
      'Set-Cookie',
      `${STATE_COOKIE}=${cookie}; Path=/auth/callback; Max-Age=${STATE_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secureCookie}`,
    )
    res.redirect(303, buildAuthorizeUrl(config, state))
  })

  // 回调里的 token 交换要从境外访问 auth.tesla.cn，实测 10～13 秒、偶发 30 秒以上。
  // 回调先登记一个后台任务并立刻跳到等待页，等待页每 2 秒刷新一次，完成后在同一地址显示结果。
  // 任务 ID 只放在 HttpOnly Cookie 里，不进 URL；结果（可能含个人 Key）只展示一次。
  const authJobs = new Map<string, AuthJob>()
  const jobCookie = (value: string, maxAge: number) =>
    `${AUTH_JOB_COOKIE}=${value}; Path=/auth/callback; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureCookie}`

  app.get('/auth/callback', (req, res) => {
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : ''
    const code = typeof req.query['code'] === 'string' ? req.query['code'] : ''
    const error = typeof req.query['error'] === 'string' ? req.query['error'] : ''
    const stateCookie = readCookie(req, STATE_COOKIE)
    res.append('Set-Cookie', `${STATE_COOKIE}=; Path=/auth/callback; Max-Age=0; HttpOnly; SameSite=Lax${secureCookie}`)
    const flow = state ? oauthStates.consume(state, stateCookie) : null
    if (!flow) {
      res.status(400).type('html').send(page('授权已失效', '<h1>授权已失效</h1><p>授权链接已过期，或不是在这个浏览器里发起的。请从 <a href="/auth/login">这里</a> 重新发起。</p>'))
      return
    }
    if (error || !code) {
      const safeError = error.replace(/[^a-z_]/giu, '').slice(0, 64) || 'missing_code'
      res.status(400).type('html').send(page('授权未完成', `<h1>授权未完成</h1><p>特斯拉返回：${safeError}</p>`))
      return
    }

    pruneJobs(authJobs)
    const jobId = randomBytes(24).toString('base64url')
    const job: AuthJob = { status: 'pending', createdAt: Date.now() }
    authJobs.set(jobId, job)
    void (async () => {
      try {
        const issued = await users.connect(await exchangeCode(config, code, fetcher), { rotateKey: flow.rotateKey })
        // 旧会话里可能缓存着刷新中的旧 token，换掉。
        sessions.delete(issued.userId)
        job.status = 'done'
        job.issued = issued
      } catch (failure) {
        const cause = failure instanceof Error ? (failure.cause as { code?: unknown } | undefined)?.code : undefined
        console.error(`[auth] callback failed: ${failure instanceof Error ? failure.name : 'unknown'}${typeof cause === 'string' ? ` cause=${cause}` : ''}`)
        job.status = 'failed'
        job.reason = failure instanceof MissingSubjectError ? '无法识别特斯拉账号' : '换取 token 失败'
      }
    })()
    res.append('Set-Cookie', jobCookie(jobId, AUTH_JOB_TTL_MS / 1000))
    // 跳转后地址栏里不再带授权码。
    res.redirect(303, '/auth/callback/result')
  })

  app.get('/auth/callback/result', (req, res) => {
    res.set('Cache-Control', 'no-store')
    const jobId = readCookie(req, AUTH_JOB_COOKIE)
    const job = jobId ? authJobs.get(jobId) : undefined
    if (!jobId || !job) {
      res.status(400).type('html').send(page('授权已失效', '<h1>授权已失效</h1><p>这次授权已经结束或超时。请从 <a href="/auth/login">这里</a> 重新发起。</p>'))
      return
    }
    if (job.status === 'pending') {
      const seconds = Math.round((Date.now() - job.createdAt) / 1000)
      res.type('html').send(pendingPage(seconds))
      return
    }
    // 结果只展示一次：取走后删除任务并清掉 Cookie。
    authJobs.delete(jobId)
    res.append('Set-Cookie', jobCookie('', 0))
    if (job.status === 'failed' || !job.issued) {
      res.status(502).type('html').send(page('授权失败', `<h1>授权失败</h1><p>${job.reason ?? '换取 token 失败'}，请稍后<a href="/auth/login">重试</a>。</p>`))
      return
    }
    if (!job.issued.key) {
      res.type('html').send(page(
        '已更新授权',
        `<h1>已更新授权</h1><p>特斯拉授权已经更新，<strong>你原来的个人 Key 继续有效</strong>，Today 等客户端里不用做任何修改。</p>
<p class="muted">Key 丢了或怀疑泄露？回到<a href="/auth/login">登录页</a>勾选「生成新的个人 Key」再授权一次。</p>`,
      ))
      return
    }
    res.type('html').send(page(
      '已连接特斯拉',
      `<h1>已连接特斯拉</h1>
<p>在 Today 里添加自定义连接器，按下面填写：</p>
<p>地址<br><code>${escapeHtml(mcpUrl)}</code></p>
<p>认证方式：Bearer token，值填你的个人 Key：</p>
<input id="key" readonly value="${escapeHtml(job.issued.key)}" onclick="this.select()">
<button type="button" onclick="navigator.clipboard.writeText(document.getElementById('key').value).then(()=>{this.textContent='已复制'})">复制个人 Key</button>
<p class="warn">这个 Key 只显示这一次，请现在保存好。它能读取和控制你的车辆，不要发给别人。以后重新授权会沿用这个 Key，不用再改客户端。</p>`,
    ))
  })

  app.get('/auth/status', requireUser, async (_req, res) => {
    res.json(await sessionFor(String(res.locals['userId'])).status())
  })

  const clientFor = (userId: string) =>
    new FleetClient(config.fleetApiBaseUrl, sessionFor(userId), fetcher, config.commandProxyUrl)

  const disconnect = async (userId: string) => {
    if (telemetry) {
      // 尽力让车辆停止推送；授权已失效等情况不影响删除本地数据。
      for (const vin of await telemetry.store.vinsOf(userId)) {
        await clientFor(userId).deleteTelemetryConfig(vin).catch(() => undefined)
      }
      await telemetry.store.removeUser(userId)
    }
    await users.remove(userId)
    sessions.delete(userId)
  }

  app.post('/auth/logout', requireUser, async (_req, res) => {
    await disconnect(String(res.locals['userId']))
    res.json({ connected: false })
  })

  // 给不会调 API 的车主用：输入个人 Key 断开并删除授权。
  app.get('/auth/disconnect', (_req, res) => {
    res.type('html').send(page(
      '断开特斯拉',
      `<h1>断开特斯拉</h1><p>输入你的个人 Key，服务会删除你的特斯拉授权，Key 随即失效。</p>
<form method="post" action="/auth/disconnect"><input type="password" name="key" autocomplete="off" placeholder="个人 Key" required>
<button type="submit">断开并删除</button></form>
<p class="muted">也可以在特斯拉 App 的「账户 → 第三方应用」里撤销授权。</p>`,
    ))
  })

  app.post('/auth/disconnect', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : ''
    const userId = key ? await users.findUserIdByKey(key) : null
    if (!userId) {
      res.status(401).type('html').send(page('Key 不正确', '<h1>Key 不正确</h1><p><a href="/auth/disconnect">重试</a></p>'))
      return
    }
    await disconnect(userId)
    res.type('html').send(page('已断开', '<h1>已断开</h1><p>你的特斯拉授权已删除，个人 Key 已失效。</p>'))
  })

  app.post('/mcp', requireUser, express.json({ limit: '1mb' }), async (req, res) => {
    const userId = String(res.locals['userId'])
    const client = clientFor(userId)
    // 无状态：每个请求新建 server 与 transport，请求结束即释放。
    const server = createMcpServer(client, {
      loginUrl,
      virtualKeyUrl,
      geocoder,
      ...(telemetry ? { trips: { ...telemetry, userId, virtualKeyUrl, geocoder } } : {}),
    })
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

  app.all('/mcp', requireUser, (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' })
  })

  return app
}

import { randomBytes } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '../src/config.js'
import { createApp, escapeHtml } from '../src/server.js'
import type { Fetch } from '../src/tesla/oauth.js'
import { UserStore } from '../src/users/user-store.js'
import { json, jwt, testConfig } from './helpers.js'

let server: Server | undefined

afterEach(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve())
  server = undefined
})

/** 假的特斯拉：token 端点按授权码返回不同车主，Fleet API 返回 Bearer 对应车主的车。 */
function fakeTesla() {
  const owners: Record<string, string> = { 'code-a': 'owner-a', 'code-b': 'owner-b' }
  return vi.fn<Fetch>(async (input, init) => {
    const url = String(input)
    if (url.endsWith('/oauth2/v3/token')) {
      const form = new URLSearchParams(String(init?.body))
      const subject = owners[form.get('code') ?? '']
      if (!subject) return json(400, { error: 'invalid_auth_code' })
      return json(200, {
        access_token: `access-${subject}`,
        refresh_token: `refresh-${subject}`,
        id_token: jwt({ sub: subject }),
        expires_in: 3600,
      })
    }
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    return json(200, { response: [{ vin: 'LRW3E7FA0NC000001', display_name: auth.replace('Bearer access-', ''), state: 'asleep' }] })
  })
}

async function start(overrides: Partial<AppConfig> = {}, fetcher = fakeTesla()) {
  const config = testConfig(overrides)
  const users = new UserStore(await mkdtemp(path.join(tmpdir(), 'tesla-fleet-mcp-')), randomBytes(32))
  const app = createApp({ config, users, fetcher })
  server = app.listen(0)
  await new Promise<void>((resolve) => server?.once('listening', () => resolve()))
  const { port } = server.address() as AddressInfo
  return { base: `http://127.0.0.1:${port}`, users, fetcher }
}

function form(fields: Record<string, string>) {
  return { method: 'POST', body: new URLSearchParams(fields), redirect: 'manual' as const }
}

/** 发起授权，返回发给特斯拉的 state 和浏览器应带回的 Cookie。 */
async function beginLogin(base: string, fields: Record<string, string> = {}) {
  const res = await fetch(`${base}/auth/login`, form(fields))
  const state = new URL(String(res.headers.get('location'))).searchParams.get('state') ?? ''
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return { state, cookie, setCookie: res.headers.get('set-cookie') ?? '' }
}

function callback(base: string, query: string, cookie: string) {
  return fetch(`${base}/auth/callback?${query}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' })
}

/** 回调先跳到等待页，后台换完 token 后同一地址显示结果；轮询直到不再是等待页。 */
async function finishCallback(base: string, callbackRes: Response) {
  const jobCookie = (callbackRes.headers.getSetCookie().find((item) => item.startsWith('tfm_auth_job=')) ?? '')
    .split(';')[0] ?? ''
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const res = await fetch(`${base}/auth/callback/result`, { headers: { Cookie: jobCookie } })
    const html = await res.text()
    if (!html.includes('正在完成授权')) return { res, html, jobCookie }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('callback did not finish')
}

/** 走完整授权流程，从成功页里取出个人 Key。 */
async function signIn(base: string, code: string, fields: Record<string, string> = {}) {
  const { state, cookie } = await beginLogin(base, fields)
  const callbackRes = await callback(base, `state=${state}&code=${code}`, cookie)
  const { res, html } = await finishCallback(base, callbackRes)
  return { res, html, key: /value="(tfm_[\w-]+)"/u.exec(html)?.[1] ?? '' }
}

async function callTool(base: string, key: string, name: string) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  })
  const text = await res.text()
  return { status: res.status, text }
}

describe('HTTP server', () => {
  it('serves the health check without auth and rejects unknown keys', async () => {
    const { base } = await start()
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true })
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/auth/status`, { headers: { Authorization: 'Bearer tfm_wrong' } })).status).toBe(401)
  })

  it('lets any owner sign in when no invite code is configured', async () => {
    const { base } = await start()
    const res = await fetch(`${base}/auth/login`, form({}))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toMatch(/^https:\/\/auth\.tesla\.cn\/oauth2\/v3\/authorize\?/u)
  })

  it('requires the invite code when one is configured', async () => {
    const { base } = await start({ inviteCode: 'family-2026' })
    expect(await (await fetch(`${base}/auth/login`)).text()).toContain('name="invite"')
    expect((await fetch(`${base}/auth/login`, form({ invite: 'wrong-code' }))).status).toBe(401)
    expect((await fetch(`${base}/auth/login`, form({ invite: 'family-2026' }))).status).toBe(303)
  })

  it('shows the personal key once, uncached, and routes each key to its own owner', async () => {
    const { base } = await start()
    const a = await signIn(base, 'code-a')
    const b = await signIn(base, 'code-b')

    expect(a.res.status).toBe(200)
    expect(a.res.headers.get('cache-control')).toBe('no-store')
    expect(a.key).not.toBe('')
    expect(a.key).not.toBe(b.key)
    expect((await callTool(base, a.key, 'list_vehicles')).text).toContain('owner-a')
    expect((await callTool(base, b.key, 'list_vehicles')).text).toContain('owner-b')
    expect((await callTool(base, b.key, 'list_vehicles')).text).not.toContain('owner-a')
  })

  it('keeps the old key working when the same owner signs in again', async () => {
    const { base } = await start()
    const first = await signIn(base, 'code-a')
    const again = await signIn(base, 'code-a')
    expect(again.key).toBe('')
    expect(again.html).toContain('原来的个人 Key 继续有效')
    expect((await callTool(base, first.key, 'list_vehicles')).status).toBe(200)
  })

  it('issues a new key and revokes the old one when the owner asks to rotate', async () => {
    const { base } = await start()
    const first = await signIn(base, 'code-a')
    const rotated = await signIn(base, 'code-a', { rotate: '1' })
    expect(rotated.key).not.toBe('')
    expect((await callTool(base, first.key, 'list_vehicles')).status).toBe(401)
    expect((await callTool(base, rotated.key, 'list_vehicles')).status).toBe(200)
  })

  it('binds the state to an HttpOnly cookie scoped to the callback', async () => {
    const { base } = await start()
    const { setCookie } = await beginLogin(base)
    expect(setCookie).toMatch(/^tfm_oauth_state=[\w-]+\.\d+\.[01]\.[\w-]+; Path=\/auth\/callback; Max-Age=600; HttpOnly; SameSite=Lax$/u)
  })

  it('accepts each state once and rejects forged, cross-browser or replayed callbacks', async () => {
    const { base, fetcher } = await start()
    const { state, cookie } = await beginLogin(base)
    const other = await beginLogin(base)

    expect((await callback(base, 'state=forged&code=code-a', cookie)).status).toBe(400)
    // 没带 Cookie（换了浏览器）或带的是别人的 Cookie。
    expect((await callback(base, `state=${state}&code=code-a`, '')).status).toBe(400)
    expect((await callback(base, `state=${state}&code=code-a`, other.cookie)).status).toBe(400)
    // 篡改签名。
    expect((await callback(base, `state=${state}&code=code-a`, `${cookie.slice(0, -2)}xx`)).status).toBe(400)

    expect((await callback(base, `state=${state}&code=code-a`, cookie)).status).toBe(303)
    expect((await callback(base, `state=${state}&code=code-a`, cookie)).status).toBe(400)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('keeps sign-ins working no matter how many states others request', async () => {
    const { base } = await start()
    const mine = await beginLogin(base)
    for (let i = 0; i < 600; i += 1) await fetch(`${base}/auth/login`, form({}))
    const res = await callback(base, `state=${mine.state}&code=code-a`, mine.cookie)
    expect(res.status).toBe(303)
    expect((await finishCallback(base, res)).html).toContain('已连接特斯拉')
  })

  it('escapes the upstream error code on the callback page', async () => {
    const { base } = await start()
    const { state, cookie } = await beginLogin(base)
    const res = await callback(base, `state=${state}&error=${encodeURIComponent('<script>x</script>')}`, cookie)
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain('<script>')
    expect(escapeHtml('<a href="x">')).toBe('&#60;a href=&#34;x&#34;&#62;')
  })

  it('reports status per owner and accepts a lowercase bearer scheme', async () => {
    const { base } = await start()
    const { key } = await signIn(base, 'code-a')
    const res = await fetch(`${base}/auth/status`, { headers: { Authorization: `bearer ${key}` } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ connected: true })
  })

  it('disconnects an owner from the web form and the API', async () => {
    const { base, users } = await start()
    const a = await signIn(base, 'code-a')
    const b = await signIn(base, 'code-b')

    expect((await fetch(`${base}/auth/disconnect`, form({ key: 'tfm_wrong' }))).status).toBe(401)
    expect((await fetch(`${base}/auth/disconnect`, form({ key: a.key }))).status).toBe(200)
    expect((await callTool(base, a.key, 'list_vehicles')).status).toBe(401)

    const res = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${b.key}` } })
    expect(await res.json()).toEqual({ connected: false })
    expect(await users.count()).toBe(0)
  })

  it('lists only read-only tools over MCP', async () => {
    const { base } = await start()
    const { key } = await signIn(base, 'code-a')
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const text = await res.text()
    // 无状态 transport 默认以 SSE 返回，取 data 行解析。
    const payload = JSON.parse(text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) ?? text) as {
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }
    }
    expect(payload.result.tools.map((tool) => tool.name).sort()).toEqual([
      'find_nearby_chargers',
      'get_account_info',
      'get_recent_alerts',
      'get_release_notes',
      'get_vehicle_status',
      'list_vehicles',
    ])
    expect(payload.result.tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true)
  })

  it('returns auth_required with the sign-in URL after the Tesla token is revoked', async () => {
    const { base, users } = await start()
    const { key } = await signIn(base, 'code-a')
    const tokens = users.tokenStore(String(await users.findUserIdByKey(key)))
    await tokens.load()
    await tokens.clear()

    const { text } = await callTool(base, key, 'list_vehicles')
    expect(text).toContain('auth_required')
    expect(text).toContain('http://localhost:3000/auth/login')
  })

  it('adds wake and control tools only when the signing proxy is configured, and explains virtual key errors', async () => {
    const tesla = fakeTesla()
    const fetcher = vi.fn<Fetch>(async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://127.0.0.1:4443/')) {
        return json(403, { response: null, error: 'vehicle rejected request: your public key has not been paired with the vehicle' })
      }
      if (url.endsWith(`/vehicles/LRW3E7FA0NC000001`)) return json(200, { response: { vin: 'LRW3E7FA0NC000001', state: 'online' } })
      return tesla(input, init)
    })
    const { base } = await start({ commandProxyUrl: 'https://127.0.0.1:4443', partnerDomain: 'example.github.io' }, fetcher)
    const { key } = await signIn(base, 'code-a')

    const list = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const listText = await list.text()
    for (const name of ['wake_vehicle', 'vehicle_access', 'vehicle_climate', 'vehicle_charging', 'vehicle_security']) {
      expect(listText).toContain(`"${name}"`)
    }
    expect(listText).toContain('"destructiveHint":true')

    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'vehicle_alert', arguments: { vin: 'LRW3E7FA0NC000001', action: 'honk' } },
      }),
    })
    const text = await res.text()
    expect(text).toContain('virtual_key_required')
    expect(text).toContain('https://tesla.com/_ak/example.github.io')
  })

  it('registers no control tools without a signing proxy', async () => {
    const { base } = await start()
    const { key } = await signIn(base, 'code-a')
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const text = await res.text()
    expect(text).not.toContain('"wake_vehicle"')
    expect(text).not.toContain('"vehicle_access"')
  })

  it('publishes the app public key under .well-known when configured', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tesla-key-'))
    const file = path.join(dir, 'public-key.pem')
    await writeFile(file, '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n')
    const { base } = await start({ publicKeyFile: file })
    const res = await fetch(`${base}/.well-known/appspecific/com.tesla.3p.public-key.pem`)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('BEGIN PUBLIC KEY')
  })

  it('serves the setup guide with this deployment URLs and hides the video until one is uploaded', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tesla-guide-'))
    const video = path.join(dir, 'demo.mp4')
    const { base } = await start({
      commandProxyUrl: 'https://127.0.0.1:4443',
      partnerDomain: 'car.example.com',
      guideVideoFile: video,
    })

    const before = await (await fetch(`${base}/guide`)).text()
    expect(before).toContain('http://localhost:3000/mcp')
    expect(before).toContain('https://tesla.com/_ak/car.example.com')
    expect(before).not.toContain('<video')
    expect((await fetch(`${base}/guide/demo.mp4`)).status).toBe(404)

    await writeFile(video, Buffer.alloc(1000, 1))
    expect(await (await fetch(`${base}/guide`)).text()).toContain('<video src="/guide/demo.mp4"')
    const partial = await fetch(`${base}/guide/demo.mp4`, { headers: { Range: 'bytes=0-99' } })
    expect(partial.status).toBe(206)
    expect((await partial.arrayBuffer()).byteLength).toBe(100)
  })

  it('shows a waiting page while the token exchange runs, then the result once', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tesla = fakeTesla()
    const slow = vi.fn<Fetch>(async (input, init) => {
      if (String(input).endsWith('/oauth2/v3/token')) await gate
      return tesla(input, init)
    })
    const { base } = await start({}, slow)
    const { state, cookie } = await beginLogin(base)
    const callbackRes = await callback(base, `state=${state}&code=code-a`, cookie)
    expect(callbackRes.status).toBe(303)
    expect(callbackRes.headers.get('location')).toBe('/auth/callback/result')
    const jobCookie = (callbackRes.headers.getSetCookie().find((item) => item.startsWith('tfm_auth_job=')) ?? '').split(';')[0] ?? ''

    const waiting = await fetch(`${base}/auth/callback/result`, { headers: { Cookie: jobCookie } })
    const waitingHtml = await waiting.text()
    expect(waitingHtml).toContain('正在完成授权')
    expect(waitingHtml).toContain('<meta http-equiv="refresh" content="2">')
    expect(waiting.headers.get('cache-control')).toBe('no-store')

    release()
    const done = await finishCallback(base, callbackRes)
    expect(done.html).toMatch(/value="tfm_[\w-]+"/u)
    // 结果只展示一次；没有任务 Cookie 也看不到。
    expect((await fetch(`${base}/auth/callback/result`, { headers: { Cookie: jobCookie } })).status).toBe(400)
    expect((await fetch(`${base}/auth/callback/result`)).status).toBe(400)
  })

  it('shows the failure page when the token exchange fails', async () => {
    const tesla = fakeTesla()
    const failing = vi.fn<Fetch>(async (input, init) =>
      String(input).endsWith('/oauth2/v3/token') ? json(503) : tesla(input, init)
    )
    const { base } = await start({}, failing)
    const { state, cookie } = await beginLogin(base)
    const { res, html } = await finishCallback(base, await callback(base, `state=${state}&code=code-a`, cookie))
    expect(res.status).toBe(502)
    expect(html).toContain('授权失败')
  })
})


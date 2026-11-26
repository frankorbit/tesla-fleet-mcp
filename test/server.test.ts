import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/server.js'
import { TeslaSession } from '../src/tesla/session.js'
import { ACCESS_KEY, json, MemoryTokenStore, testConfig, validToken } from './helpers.js'

let server: Server | undefined

afterEach(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve())
  server = undefined
})

async function start(store = new MemoryTokenStore(validToken()), fetcher = vi.fn(async () => json(500))) {
  const config = testConfig()
  const app = createApp({ config, session: new TeslaSession(config, store, fetcher), fetcher })
  server = app.listen(0)
  await new Promise<void>((resolve) => server?.once('listening', () => resolve()))
  const { port } = server.address() as AddressInfo
  return { base: `http://127.0.0.1:${port}`, store, fetcher }
}

function loginForm(key: string) {
  return { method: 'POST', body: new URLSearchParams({ key }), redirect: 'manual' as const }
}

const mcpHeaders = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${ACCESS_KEY}`,
}

describe('HTTP server', () => {
  it('serves the health check without auth', async () => {
    const { base } = await start()
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true })
  })

  it('rejects MCP and status requests without the access key', async () => {
    const { base } = await start()
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/auth/status`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401)
  })

  it('reports connection status with the access key', async () => {
    const { base } = await start()
    const res = await fetch(`${base}/auth/status`, { headers: { Authorization: `Bearer ${ACCESS_KEY}` } })
    expect(await res.json()).toMatchObject({ connected: true })
    const lower = await fetch(`${base}/auth/status`, { headers: { Authorization: `bearer ${ACCESS_KEY}` } })
    expect(lower.status).toBe(200)
  })

  it('only redirects to Tesla after the access key is entered', async () => {
    const { base } = await start()
    expect((await fetch(`${base}/auth/login`, loginForm('wrong'))).status).toBe(401)

    const res = await fetch(`${base}/auth/login`, loginForm(ACCESS_KEY))
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toMatch(/^https:\/\/auth\.tesla\.cn\/oauth2\/v3\/authorize\?/u)
  })

  it('exchanges the code once per state and rejects replay or unknown states', async () => {
    const store = new MemoryTokenStore()
    const fetcher = vi.fn(async () =>
      json(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
    )
    const { base } = await start(store, fetcher)
    const redirect = await fetch(`${base}/auth/login`, loginForm(ACCESS_KEY))
    const state = new URL(String(redirect.headers.get('location'))).searchParams.get('state') ?? ''

    expect((await fetch(`${base}/auth/callback?state=forged&code=abc`)).status).toBe(400)
    expect((await fetch(`${base}/auth/callback?state=${state}&code=abc`)).status).toBe(200)
    expect(store.token).toMatchObject({ accessToken: 'access-1' })
    expect((await fetch(`${base}/auth/callback?state=${state}&code=abc`)).status).toBe(400)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('escapes the upstream error code on the callback page', async () => {
    const { base } = await start()
    const redirect = await fetch(`${base}/auth/login`, loginForm(ACCESS_KEY))
    const state = new URL(String(redirect.headers.get('location'))).searchParams.get('state') ?? ''
    const res = await fetch(`${base}/auth/callback?state=${state}&error=${encodeURIComponent('<script>x</script>')}`)
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain('<script>')
  })

  it('lists the two read-only tools over MCP', async () => {
    const { base } = await start()
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    // 无状态 transport 默认以 SSE 返回，取 data 行解析。
    const payload = JSON.parse(text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) ?? text) as {
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }
    }
    expect(payload.result.tools.map((tool) => tool.name).sort()).toEqual(['get_vehicle_status', 'list_vehicles'])
    expect(payload.result.tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true)
  })

  it('returns auth_required from a tool when no Tesla account is connected', async () => {
    const { base } = await start(new MemoryTokenStore())
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_vehicles', arguments: {} } }),
    })
    const text = await res.text()
    expect(text).toContain('auth_required')
    expect(text).toContain('"isError":true')
  })
})

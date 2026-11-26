import { describe, expect, it, vi } from 'vitest'
import { FleetClient } from '../src/tesla/fleet-client.js'
import { TeslaSession } from '../src/tesla/session.js'
import { getVehicleStatus, listVehicles, projectVehicleStatus } from '../src/tools.js'
import { json, MemoryTokenStore, testConfig, validToken } from './helpers.js'

const BASE = 'https://fleet-api.prd.cn.vn.cloud.tesla.cn'
const VIN = 'LRW3E7FA0NC000001'
const VIN_2 = 'LRW3E7FA0NC000002'

type Route = (url: URL, init?: RequestInit) => Response

/** 按 Fleet API 路径返回预设响应；未登记的路径直接让测试失败。 */
function fleet(routes: Record<string, Route | Response | (() => Response)>) {
  const calls: string[] = []
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.pathname.replace(/^\/api\/1\//u, '')
    calls.push(path)
    const route = routes[path]
    if (!route) throw new Error(`unexpected request: ${path}`)
    if (route instanceof Response) return route.clone()
    return route.length === 0 ? (route as () => Response)() : (route as Route)(url, init)
  })
  const session = new TeslaSession(testConfig(), new MemoryTokenStore(validToken()), fetcher)
  return { client: new FleetClient(BASE, session, fetcher), calls, fetcher }
}

const sampleData = {
  charge_state: {
    battery_level: 80,
    usable_battery_level: 79,
    battery_range: 200,
    charging_state: 'Disconnected',
    charge_limit_soc: 90,
    timestamp: 1_764_000_000_000,
  },
  climate_state: { inside_temp: 21.5, outside_temp: null, is_climate_on: false, timestamp: 1_764_000_000_000 },
  vehicle_state: {
    locked: true,
    sentry_mode: false,
    odometer: 1000,
    df: 0,
    dr: 0,
    pf: 1,
    pr: 0,
    ft: 0,
    rt: 1,
    fd_window: 0,
    fp_window: 0,
    rd_window: 2,
    rp_window: 0,
    timestamp: 1_764_000_000_000,
  },
}

describe('projectVehicleStatus', () => {
  it('converts miles to km, derives open parts and drops null fields', () => {
    expect(projectVehicleStatus(sampleData)).toEqual({
      charge: {
        batteryLevelPercent: 80,
        usableBatteryLevelPercent: 79,
        rangeKm: 321.9,
        chargingState: 'Disconnected',
        chargeLimitPercent: 90,
        updatedAt: new Date(1_764_000_000_000).toISOString(),
      },
      climate: { insideTempC: 21.5, climateOn: false, updatedAt: new Date(1_764_000_000_000).toISOString() },
      vehicle: {
        locked: true,
        sentryMode: false,
        odometerKm: 1609.3,
        openDoors: ['passenger_front'],
        openWindows: ['driver_rear'],
        frunkOpen: false,
        trunkOpen: true,
        updatedAt: new Date(1_764_000_000_000).toISOString(),
      },
    })
  })
})

describe('listVehicles', () => {
  it('summarizes vehicles without leaking extra upstream fields', async () => {
    const { client } = fleet({
      vehicles: json(200, { response: [{ vin: VIN, display_name: 'Model Y', state: 'asleep', id: 123, tokens: ['x'] }] }),
    })
    expect(await listVehicles(client)).toEqual({ vehicles: [{ vin: VIN, displayName: 'Model Y', state: 'asleep' }], count: 1 })
  })
})

describe('getVehicleStatus', () => {
  it('uses the only vehicle and returns cached data by default', async () => {
    const { client, calls } = fleet({
      vehicles: json(200, { response: [{ vin: VIN, state: 'asleep' }] }),
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'asleep' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: sampleData }),
    })

    const result = await getVehicleStatus(client, {})

    expect(result).toMatchObject({ vin: VIN, state: 'asleep', source: 'cached', charge: { batteryLevelPercent: 80 } })
    expect(calls.some((path) => path.includes('wake_up'))).toBe(false)
  })

  it('asks which vehicle when the owner has several', async () => {
    const { client } = fleet({
      vehicles: json(200, { response: [{ vin: VIN, state: 'online' }, { vin: VIN_2, state: 'asleep' }] }),
    })
    expect(await getVehicleStatus(client, {})).toEqual({
      error: 'vehicle_required',
      vehicles: [{ vin: VIN, state: 'online' }, { vin: VIN_2, state: 'asleep' }],
    })
  })

  it('reports no_vehicles for an account without cars', async () => {
    const { client } = fleet({ vehicles: json(200, { response: [] }) })
    expect(await getVehicleStatus(client, {})).toEqual({ error: 'no_vehicles', vehicles: [] })
  })

  it('reads live data only for the three requested endpoints when online', async () => {
    let liveUrl: URL | undefined
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data`]: (url) => {
        liveUrl = url
        return json(200, { response: sampleData })
      },
    })

    expect(await getVehicleStatus(client, { vin: VIN, freshness: 'live' })).toMatchObject({ source: 'live' })
    expect(liveUrl?.searchParams.get('endpoints')).toBe('charge_state;climate_state;vehicle_state')
  })

  it('falls back to cached data when the vehicle falls asleep mid-request (408)', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data`]: json(408),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: sampleData }),
    })
    expect(await getVehicleStatus(client, { vin: VIN, freshness: 'live' })).toMatchObject({ source: 'cached' })
  })

  it('does not read live data for a sleeping vehicle even when asked', async () => {
    const { client, calls } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'asleep' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: sampleData }),
    })
    expect(await getVehicleStatus(client, { vin: VIN, freshness: 'live' })).toMatchObject({ source: 'cached' })
    expect(calls).not.toContain(`vehicles/${VIN}/vehicle_data`)
  })

  it('tries live data when there is no cache and the vehicle is online', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(412),
      [`vehicles/${VIN}/vehicle_data`]: json(200, { response: sampleData }),
    })
    expect(await getVehicleStatus(client, { vin: VIN })).toMatchObject({ source: 'live' })
  })

  it('returns unavailable when there is no cache and the vehicle is asleep', async () => {
    const { client, calls } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'asleep' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(404),
    })
    expect(await getVehicleStatus(client, { vin: VIN })).toEqual({ vin: VIN, state: 'asleep', source: 'unavailable' })
    expect(calls).toEqual([`vehicles/${VIN}`, `vehicles/${VIN}/vehicle_data_cached`])
  })

  it('refreshes the access token once on 401 and retries', async () => {
    let attempt = 0
    const store = new MemoryTokenStore(validToken())
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/oauth2/v3/token')) {
        return json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
      }
      attempt += 1
      const auth = new Headers(init?.headers).get('authorization')
      return attempt === 1 ? json(401) : json(200, { response: [{ vin: VIN, state: 'online', seen: auth }] })
    })
    const client = new FleetClient(BASE, new TeslaSession(testConfig(), store, fetcher), fetcher)

    expect(await listVehicles(client)).toMatchObject({ count: 1 })
    expect(attempt).toBe(2)
    expect(store.token?.refreshToken).toBe('refresh-2')
  })
})

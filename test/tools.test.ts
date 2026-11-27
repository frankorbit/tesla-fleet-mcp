import { describe, expect, it, vi } from 'vitest'
import { FleetClient } from '../src/tesla/fleet-client.js'
import { TeslaSession } from '../src/tesla/session.js'
import {
  findNearbyChargers,
  getAccountInfo,
  getReleaseNotes,
  getVehicleStatus,
  listVehicles,
  projectVehicleStatus,
  sanitize,
} from '../src/tools.js'
import { json, MemoryTokenStore, testConfig, validToken } from './helpers.js'

const BASE = 'https://fleet-api.prd.cn.vn.cloud.tesla.cn'
const VIN = 'LRW3E7FA0NC000001'
const VIN_2 = 'LRW3E7FA0NC000002'

type Route = (url: URL, init?: RequestInit) => Response

/** 按 Fleet API 路径返回预设响应；未登记的路径直接让测试失败。 */
function fleet(routes: Record<string, Route | Response | (() => Response)>, token = validToken()) {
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
  const session = new TeslaSession(testConfig(), new MemoryTokenStore(token), fetcher)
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

  it('reads every data section live by default when the vehicle is online', async () => {
    let liveUrl: URL | undefined
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data`]: (url) => {
        liveUrl = url
        return json(200, { response: sampleData })
      },
    })

    expect(await getVehicleStatus(client, { vin: VIN })).toMatchObject({ source: 'live' })
    expect(liveUrl?.searchParams.get('endpoints')).toBe(
      'charge_state;climate_state;closures_state;drive_state;location_data;vehicle_config;vehicle_state',
    )
  })

  it('falls back to cached data when the vehicle falls asleep mid-request (408)', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data`]: json(408),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: sampleData }),
    })
    expect(await getVehicleStatus(client, { vin: VIN, })).toMatchObject({ source: 'cached' })
  })

  it('falls back to cached data when the live read times out as the vehicle falls asleep', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data`]: () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      },
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: sampleData }),
    })
    expect(await getVehicleStatus(client, { vin: VIN })).toMatchObject({ source: 'cached' })
  })

  it('does not read live data for a sleeping vehicle even when asked', async () => {
    const { client, calls } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'asleep' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: sampleData }),
    })
    expect(await getVehicleStatus(client, { vin: VIN, })).toMatchObject({ source: 'cached' })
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

describe('sanitize', () => {
  it('keeps every field, converts units and times, and drops ids, tokens and nulls', () => {
    expect(sanitize({
      id: 1,
      tokens: ['secret'],
      battery_range: 100,
      odometer: 10,
      speed: 60,
      charge_rate: 0,
      timestamp: 1_764_000_000_000,
      gps_as_of: 1_764_000_000,
      inside_temp: null,
      software_update: { status: 'available', version: '2026.44.1', image_url: 'https://x' },
      new_firmware_field: 'kept',
    })).toEqual({
      battery_range_km: 160.9,
      odometer_km: 16.1,
      speed_kmh: 96.6,
      charge_rate_kmh: 0,
      timestamp: new Date(1_764_000_000_000).toISOString(),
      gps_as_of: new Date(1_764_000_000_000).toISOString(),
      software_update: { status: 'available', version: '2026.44.1' },
      new_firmware_field: 'kept',
    })
  })
})

describe('full vehicle data', () => {
  const liveData = {
    ...sampleData,
    drive_state: { shift_state: 'P', speed: null, timestamp: 1_764_000_000_000 },
    location_data: { latitude: 31.23, longitude: 121.47, heading: 90, gps_as_of: 1_764_000_000 },
    vehicle_state: { ...sampleData.vehicle_state, odometer: 1000, car_version: '2026.44.1', tpms_pressure_fl: 2.9, tpms_pressure_fr: 2.9 },
    vehicle_config: { car_type: 'modely', exterior_color: 'PearlWhite', id: 42 },
  }

  it('summarizes location, software and tires and keeps every section in details', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data`]: json(200, { response: liveData }),
    })
    const result = await getVehicleStatus(client, { vin: VIN }) as Record<string, any>

    expect(result['source']).toBe('live')
    expect(result['location']).toEqual({
      latitude: 31.23,
      longitude: 121.47,
      heading: 90,
      shiftState: 'P',
      updatedAt: new Date(1_764_000_000_000).toISOString(),
    })
    expect(result['vehicle']).toMatchObject({ softwareVersion: '2026.44.1', tirePressureBar: { frontLeft: 2.9, frontRight: 2.9 } })
    expect(result['details']['vehicle_config']).toEqual({ car_type: 'modely', exterior_color: 'PearlWhite' })
    expect(result['details']['charge_state']).toMatchObject({ battery_range_km: 321.9 })
    expect(result['notes']).toBeUndefined()
  })

  it('returns cached data when asked even if the vehicle is online, and names what the report lacks', async () => {
    const { client, calls } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: { charge_state: sampleData.charge_state } }),
    })
    const result = await getVehicleStatus(client, { vin: VIN, freshness: 'cached' }) as Record<string, any>
    expect(result['source']).toBe('cached')
    expect(result['notes']).toEqual([
      'The last report does not include location, odometer, vehicle configuration; they are only returned while the vehicle is online.',
    ])
    expect(calls).not.toContain(`vehicles/${VIN}/vehicle_data`)
  })

  it('adds no cache note when the report already has everything', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'asleep' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: liveData }),
    })
    const result = await getVehicleStatus(client, { vin: VIN }) as Record<string, any>
    expect(result['source']).toBe('cached')
    expect(result['notes']).toBeUndefined()
  })

  it('never passes display unit settings to the model', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'asleep' } }),
      [`vehicles/${VIN}/vehicle_data_cached`]: json(200, {
        response: { ...liveData, gui_settings: { gui_distance_units: 'mi/hr' } },
      }),
    })
    const result = await getVehicleStatus(client, { vin: VIN }) as Record<string, any>
    expect(JSON.stringify(result)).not.toContain('mi/hr')
  })

  it('asks the owner to re-authorize when the grant predates the location scope', async () => {
    const { client } = fleet(
      {
        [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'asleep' } }),
        [`vehicles/${VIN}/vehicle_data_cached`]: json(200, { response: sampleData }),
      },
      validToken({ scopes: ['openid', 'offline_access', 'vehicle_device_data'] }),
    )
    const result = await getVehicleStatus(client, { vin: VIN }, { loginUrl: 'https://x/auth/login' }) as Record<string, any>
    expect(result['notes'][0]).toContain('lacks the vehicle_location permission')
    expect(result['notes'][0]).toContain('Only if the user asks about location')
    expect(result['notes'][0]).toContain('https://x/auth/login')
  })

  it('skips location_data in live reads when the grant lacks the location scope', async () => {
    let liveUrl: URL | undefined
    const { client } = fleet(
      {
        [`vehicles/${VIN}`]: json(200, { response: { vin: VIN, state: 'online' } }),
        [`vehicles/${VIN}/vehicle_data`]: (url) => {
          liveUrl = url
          return json(200, { response: sampleData })
        },
      },
      validToken({ scopes: ['openid', 'offline_access', 'vehicle_device_data'] }),
    )
    expect(await getVehicleStatus(client, { vin: VIN })).toMatchObject({ source: 'live' })
    expect(liveUrl?.searchParams.get('endpoints')).not.toContain('location_data')
  })
})

describe('other read-only tools', () => {
  it('truncates long release notes and drops image links', async () => {
    const { client } = fleet({
      [`vehicles/${VIN}/release_notes`]: json(200, {
        response: {
          deployed_version: '2026.44.1',
          staged_version: null,
          release_notes: [{ title: 'New', description: 'x'.repeat(700), image_url: 'https://img' }],
        },
      }),
    })
    const result = await getReleaseNotes(client, { vin: VIN }) as Record<string, any>
    expect(result['deployedVersion']).toBe('2026.44.1')
    expect(result['stagedVersion']).toBeUndefined()
    expect(result['releaseNotes'][0]['description']).toHaveLength(601)
    expect(result['releaseNotes'][0]['image_url']).toBeUndefined()
  })

  it('explains that nearby chargers need the vehicle online', async () => {
    const { client } = fleet({ [`vehicles/${VIN}/nearby_charging_sites`]: json(408) })
    expect(await findNearbyChargers(client, { vin: VIN })).toMatchObject({ error: 'vehicle_offline' })
  })

  it('returns account parts independently when one lacks a scope', async () => {
    const { client } = fleet({
      'users/me': json(403, { error: 'Unauthorized missing scopes' }),
      'users/orders': json(200, { response: [{ orderStatus: 'DELIVERED', modelCode: 'my' }] }),
      vehicles: json(200, { response: [{ vin: VIN, state: 'asleep' }] }),
      [`vehicles/${VIN}/drivers`]: json(200, { response: [] }),
    })
    const result = await getAccountInfo(client) as Record<string, any>
    expect(result['profile']).toEqual({ error: 'insufficient_scope' })
    expect(result['orders']).toEqual([{ orderStatus: 'DELIVERED', modelCode: 'my' }])
    expect(result['drivers']).toEqual([{ vin: VIN, drivers: [] }])
    expect(result['notes'][0]).toContain('lacks the user_data permission')
  })
})

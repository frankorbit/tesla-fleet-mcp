import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseLogLine, parsePayload, type TelemetrySample } from '../src/telemetry/fields.js'
import { summarizeProblem, TelemetryReceiver } from '../src/telemetry/receiver.js'
import { TelemetryStore } from '../src/telemetry/store.js'
import { enableTripRecording, getRecentTrips, getTripDetail, type TripContext } from '../src/telemetry/tools.js'
import { TripTracker } from '../src/telemetry/trips.js'
import { FleetClient } from '../src/tesla/fleet-client.js'
import { TeslaSession } from '../src/tesla/session.js'
import { json, MemoryTokenStore, testConfig, validToken } from './helpers.js'

const VIN = 'LRW3E7FA0NC000001'
const USER = 'a'.repeat(32)
const T0 = Date.parse('2026-11-26T12:10:40Z')
const at = (seconds: number) => T0 + seconds * 1000

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'tesla-telemetry-'))
}

function sample(seconds: number, fields: Partial<TelemetrySample>): TelemetrySample {
  return { vin: VIN, t: at(seconds), ...fields }
}

describe('telemetry parsing', () => {
  it('reads record_payload log lines and converts units', () => {
    const line = JSON.stringify({
      level: 'info',
      msg: 'record_payload',
      metadata: { txtype: 'V' },
      data: {
        Vin: VIN,
        CreatedAt: '2026-11-26T12:10:40Z',
        Gear: 'ShiftStateD',
        VehicleSpeed: 62.1371,
        Odometer: '17960.4',
        Location: { latitude: 31.18, longitude: 121.44 },
        PackVoltage: 400,
        PackCurrent: -50,
        DestinationName: '<invalid>',
        Soc: 56.27,
        EstBatteryRange: 146.9,
        DetailedChargeState: 'DetailedChargeStateDisconnected',
      },
    })
    const data = parseLogLine(line)
    expect(data).not.toBeNull()
    expect(parsePayload(data as Record<string, unknown>)).toEqual({
      vin: VIN,
      t: T0,
      gear: 'D',
      speedKmh: 100,
      odometerKm: 28904.46,
      lat: 31.18,
      lon: 121.44,
      powerKw: 20,
      soc: 56.27,
      rangeKm: 236.4,
      chargeState: 'Disconnected',
    })
  })

  it('ignores other log lines and non-vehicle records', () => {
    expect(parseLogLine('plain text')).toBeNull()
    expect(parseLogLine(JSON.stringify({ msg: 'connection_established' }))).toBeNull()
    expect(parseLogLine(JSON.stringify({ msg: 'record_payload', metadata: { txtype: 'alerts' }, data: [] }))).toBeNull()
  })
})

describe('TripTracker', () => {
  it('turns a D→P stream into one drive with distance, speed, energy and route', () => {
    const tracker = new TripTracker(() => 'trip-1')
    const feed = [
      sample(0, { gear: 'P', odometerKm: 1000, soc: 56, rangeKm: 236.4, energyRemainingKwh: 40, lat: 31.18, lon: 121.44 }),
      sample(10, { gear: 'D', powerKw: 20, insideTempC: 21, outsideTempC: 15 }),
      sample(70, { speedKmh: 60, lat: 31.19, lon: 121.45, powerKw: -10 }),
      sample(130, { speedKmh: 105, lat: 31.25, lon: 121.47, powerKw: 30 }),
      // 行驶中车辆持续上报，间隔不会超过 15 分钟。
      sample(900, { speedKmh: 40, lat: 31.28, lon: 121.48 }),
      sample(1800, { speedKmh: 30, lat: 31.31, lon: 121.49 }),
      sample(2700, { speedKmh: 20, lat: 31.34, lon: 121.49 }),
      sample(3050, {
        gear: 'P',
        speedKmh: 0,
        odometerKm: 1028.13,
        soc: 50,
        rangeKm: 210.4,
        energyRemainingKwh: 36.5,
        lat: 31.36,
        lon: 121.5,
      }),
    ]
    const drives = feed.flatMap((item) => tracker.ingest(item).drives)

    expect(drives).toHaveLength(1)
    const drive = drives[0]
    expect(drive).toMatchObject({
      id: 'trip-1',
      vin: VIN,
      startedAt: new Date(at(10)).toISOString(),
      endedAt: new Date(at(3050)).toISOString(),
      durationMin: 50.7,
      start: { lat: 31.18, lon: 121.44 },
      end: { lat: 31.36, lon: 121.5 },
      distanceKm: 28.13,
      maxSpeedKmh: 105,
      socStart: 56,
      socEnd: 50,
      rangeStartKm: 236.4,
      rangeEndKm: 210.4,
      energyUsedKwh: 3.5,
      avgWhPerKm: 124.4,
      avgInsideTempC: 21,
      avgOutsideTempC: 15,
    })
    // 60 秒 -10 kW 的动能回收 ≈ 0.17 kWh。
    expect(drive?.regenKwh).toBeCloseTo(0.17, 2)
    expect(drive?.route.map((point) => point.lat)).toEqual([31.18, 31.19, 31.25, 31.28, 31.31, 31.34, 31.36])
  })

  it('drops tiny moves and closes a drive when the stream goes silent', () => {
    const tracker = new TripTracker(() => 'trip')
    expect(tracker.ingest(sample(0, { gear: 'D', odometerKm: 10 })).drives).toEqual([])
    expect(tracker.ingest(sample(20, { gear: 'P', odometerKm: 10.01 })).drives).toEqual([])

    tracker.ingest(sample(100, { gear: 'D', odometerKm: 10, lat: 31, lon: 121 }))
    tracker.ingest(sample(400, { odometerKm: 15, lat: 31.05, lon: 121 }))
    const swept = tracker.sweep(at(400) + 16 * 60 * 1000)
    expect(swept.drives).toHaveLength(1)
    expect(swept.drives[0]?.distanceKm).toBe(5)
  })

  it('records a DC charging session with energy added', () => {
    const tracker = new TripTracker(() => 'charge-1')
    tracker.ingest(sample(0, { chargeState: 'Disconnected', soc: 20, lat: 31.2, lon: 121.4, dcChargingEnergyKwh: 100 }))
    tracker.ingest(sample(60, { chargeState: 'Charging', dcChargingPowerKw: 120, fastChargerPresent: true }))
    tracker.ingest(sample(600, { dcChargingPowerKw: 150, soc: 60 }))
    const { charges } = tracker.ingest(sample(1800, { chargeState: 'Complete', soc: 80, dcChargingEnergyKwh: 145 }))

    expect(charges).toEqual([{
      id: 'charge-1',
      vin: VIN,
      startedAt: new Date(at(60)).toISOString(),
      endedAt: new Date(at(1800)).toISOString(),
      durationMin: 29,
      location: { lat: 31.2, lon: 121.4 },
      isDc: true,
      socStart: 20,
      socEnd: 80,
      energyAddedKwh: 45,
      maxPowerKw: 150,
    }])
  })
})

describe('TelemetryStore and receiver', () => {
  it('stores trips encrypted under the enrolled owner and drops unknown vehicles', async () => {
    const dir = await tempDir()
    const store = new TelemetryStore(dir, randomBytes(32))
    const receiver = new TelemetryReceiver({ binary: '/bin/false', tlsDir: dir, port: 8443, store })
    const line = (seconds: number, data: Record<string, unknown>) =>
      JSON.stringify({ msg: 'record_payload', metadata: { txtype: 'V' }, data: { Vin: VIN, CreatedAt: new Date(at(seconds)).toISOString(), ...data } })

    // 没开通时的行程直接丢弃。
    await receiver.handleLine(line(0, { Gear: 'ShiftStateD', Odometer: 100, Location: { latitude: 31, longitude: 121 } }))
    await receiver.handleLine(line(300, { Gear: 'ShiftStateP', Odometer: 103, Location: { latitude: 31.03, longitude: 121 } }))
    expect(await store.recentDrives(USER, 10)).toEqual([])

    await store.enroll(VIN, USER)
    await receiver.handleLine(line(400, { Gear: 'ShiftStateD', Odometer: 103 }))
    await receiver.handleLine(line(900, { Gear: 'ShiftStateP', Odometer: 106 }))
    const drives = await store.recentDrives(USER, 10)
    expect(drives).toHaveLength(1)
    expect(drives[0]?.distanceKm).toBeCloseTo(4.83, 2)

    const raw = await readFile(path.join(dir, 'telemetry', USER, 'drives.log'), 'utf8')
    // base64 密文里不会出现小数点，带小数点的坐标出现就说明明文泄露。
    expect(raw).not.toContain('31.03')
    expect(raw).not.toContain(VIN)

    await store.removeUser(USER)
    expect(await store.recentDrives(USER, 10)).toEqual([])
    expect(await store.ownerOf(VIN)).toBeUndefined()
  })
})

describe('trip tools', () => {
  function setup(fleetStatus: string[], configResponse: Record<string, unknown> = { updated_vehicles: 1 }) {
    const requests: Array<{ url: string; body: unknown }> = []
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      requests.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/vehicles/fleet_status')) return json(200, { response: { key_paired_vins: fleetStatus } })
      if (url.endsWith('/vehicles/fleet_telemetry_config')) return json(200, { response: configResponse })
      throw new Error(`unexpected ${url}`)
    })
    const session = new TeslaSession(testConfig(), new MemoryTokenStore(validToken()), fetcher)
    const client = new FleetClient('https://fleet-api.prd.cn.vn.cloud.tesla.cn', session, fetcher, 'https://127.0.0.1:4443')
    return { client, requests }
  }

  async function context(): Promise<TripContext> {
    return {
      store: new TelemetryStore(await tempDir(), randomBytes(32)),
      settings: { hostname: 'car.example.com', port: 8443, caPem: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n' },
      userId: USER,
      virtualKeyUrl: 'https://tesla.com/_ak/example.github.io',
    }
  }

  it('refuses to enable recording until the virtual key is paired', async () => {
    const { client, requests } = setup([])
    const ctx = await context()
    expect(await enableTripRecording(client, ctx, { vin: VIN })).toMatchObject({ error: 'virtual_key_required' })
    expect(requests.some((request) => request.url.includes('fleet_telemetry_config'))).toBe(false)
    expect(await ctx.store.ownerOf(VIN)).toBeUndefined()
  })

  it('pushes the streaming config through the signing proxy and enrolls the vehicle', async () => {
    const { client, requests } = setup([VIN])
    const ctx = await context()
    expect(await enableTripRecording(client, ctx, { vin: VIN })).toMatchObject({ vin: VIN, enabled: true })

    const push = requests.find((request) => request.url.includes('fleet_telemetry_config'))
    expect(push?.url).toBe('https://127.0.0.1:4443/api/1/vehicles/fleet_telemetry_config')
    expect(push?.body).toMatchObject({
      vins: [VIN],
      config: {
        hostname: 'car.example.com',
        port: 8443,
        ca: ctx.settings.caPem,
        prefer_typed: true,
        fields: { Gear: { interval_seconds: 1 }, Location: { interval_seconds: 5 } },
      },
    })
    expect(await ctx.store.ownerOf(VIN)).toBe(USER)
  })

  it('reports vehicles Tesla skipped instead of enrolling them', async () => {
    const { client } = setup([VIN], { updated_vehicles: 0, skipped_vehicles: { unsupported_firmware: [VIN] } })
    const ctx = await context()
    expect(await enableTripRecording(client, ctx, { vin: VIN })).toMatchObject({
      error: 'vehicle_skipped',
      reasons: ['unsupported_firmware'],
    })
    expect(await ctx.store.ownerOf(VIN)).toBeUndefined()
  })

  it('lists trips without routes and returns the route in the detail view', async () => {
    const ctx = await context()
    await ctx.store.appendDrive(USER, {
      id: 'trip-1',
      vin: VIN,
      startedAt: '2026-11-26T12:10:40.000Z',
      endedAt: '2026-11-26T13:01:22.000Z',
      durationMin: 50.7,
      start: { lat: 31.18, lon: 121.44 },
      end: { lat: 31.36, lon: 121.5 },
      distanceKm: 28.13,
      avgSpeedKmh: 33.3,
      maxSpeedKmh: 105,
      route: [{ t: '2026-11-26T12:10:40.000Z', lat: 31.18, lon: 121.44 }],
    })
    const list = await getRecentTrips(ctx, {}) as { trips: Array<Record<string, unknown>> }
    expect(list.trips[0]).toMatchObject({ id: 'trip-1', distanceKm: 28.13 })
    expect(list.trips[0]?.['route']).toBeUndefined()
    expect(await getTripDetail(ctx, { trip_id: 'trip-1' })).toMatchObject({ route: [{ lat: 31.18 }] })
    expect(await getTripDetail(ctx, { trip_id: 'missing' })).toMatchObject({ error: 'not_found' })
  })
})

describe('restart safety and log hygiene', () => {
  it('continues an in-progress drive after the tracker state is saved and restored', async () => {
    const store = new TelemetryStore(await tempDir(), randomBytes(32))
    const before = new TripTracker(() => 'trip-1')
    before.ingest(sample(0, { gear: 'P', odometerKm: 1000, lat: 31.18, lon: 121.44 }))
    before.ingest(sample(10, { gear: 'D' }))
    before.ingest(sample(300, { lat: 31.25, lon: 121.47, odometerKm: 1010 }))
    await store.saveTrackerState(before.snapshot())

    const after = new TripTracker(() => 'trip-1')
    after.restore((await store.loadTrackerState()) as Parameters<TripTracker['restore']>[0])
    const { drives } = after.ingest(sample(900, { gear: 'P', odometerKm: 1020, lat: 31.36, lon: 121.5 }))

    expect(drives).toHaveLength(1)
    expect(drives[0]).toMatchObject({ distanceKm: 20, start: { lat: 31.18, lon: 121.44 }, end: { lat: 31.36, lon: 121.5 } })
    expect(drives[0]?.route.map((point) => point.lat)).toEqual([31.18, 31.25, 31.36])
  })

  it('treats a missing or unreadable snapshot as empty', async () => {
    const dir = await tempDir()
    expect(await new TelemetryStore(dir, randomBytes(32)).loadTrackerState()).toBeUndefined()
    await new TelemetryStore(dir, randomBytes(32)).saveTrackerState({ x: 1 })
    expect(await new TelemetryStore(dir, randomBytes(32)).loadTrackerState()).toBeUndefined()
  })

  it('logs only the level, message and error of receiver problems, with VINs masked', () => {
    const line = JSON.stringify({
      level: 'error',
      msg: `record_logging_error for ${VIN}`,
      error: 'unknown field',
      vin: VIN,
      data: { Location: { latitude: 31.2, longitude: 121.4 } },
    })
    const summary = summarizeProblem(line)
    expect(summary).toBe('error record_logging_error for *** unknown field')
    expect(summarizeProblem(JSON.stringify({ level: 'info', msg: 'connected' }))).toBeUndefined()
    expect(summarizeProblem('not json')).toBeUndefined()
  })
})


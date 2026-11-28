import type { AmapGeocoder } from './geo/amap.js'
import { type FleetClient, TeslaApiError, type TeslaVehicleData, type TeslaVehicleSummary } from './tesla/fleet-client.js'

const KM_PER_MILE = 1.609344

/** Fleet API 的里程、续航固定以英里返回，统一换算成公里。 */
function milesToKm(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * KM_PER_MILE * 10) / 10 : undefined
}

function epochMsToIso(value: number | undefined): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : undefined
}

function definedOnly<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null)) as Partial<
    T
  >
}

/** 车门、车窗字段非 0 表示打开。 */
function openParts(entries: ReadonlyArray<[string, number | undefined]>): string[] {
  return entries.filter(([, state]) => typeof state === 'number' && state !== 0).map(([name]) => name)
}

export function summarizeVehicle(vehicle: TeslaVehicleSummary) {
  return definedOnly({
    vin: vehicle.vin,
    displayName: vehicle.display_name ?? undefined,
    state: vehicle.state,
    inService: vehicle.in_service,
    accessType: vehicle.access_type,
  })
}

/** 不给模型看的字段：内部 ID、令牌、图片链接。 */
const DROP_KEYS = new Set([
  'id',
  'id_s',
  'vehicle_id',
  'user_id',
  'vault_uuid',
  'tokens',
  'backseat_token',
  'backseat_token_updated_at',
  'image_url',
  'light_image_url',
])
/** 英里 → 公里，并改成带单位的字段名。 */
const MILE_RENAMES: Record<string, string> = {
  battery_range: 'battery_range_km',
  est_battery_range: 'est_battery_range_km',
  ideal_battery_range: 'ideal_battery_range_km',
  odometer: 'odometer_km',
  charge_miles_added_rated: 'charge_km_added_rated',
  charge_miles_added_ideal: 'charge_km_added_ideal',
  charge_rate: 'charge_rate_kmh',
  speed: 'speed_kmh',
  distance_miles: 'distance_km',
}
/** 毫秒时间戳与秒级时间戳，统一转成 ISO。 */
const EPOCH_MS_KEYS = new Set(['timestamp'])
const EPOCH_S_KEYS = new Set(['gps_as_of', 'scheduled_charging_start_time', 'scheduled_departure_time'])
const MAX_DEPTH = 4

/**
 * 通用清洗：保留特斯拉返回的全部数据字段，只做单位换算、时间格式化，
 * 去掉空值和内部 ID / 令牌。新固件新增的字段会原样带出，不用逐个适配。
 */
export function sanitize(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1)).filter((item) => item !== undefined)
  if (!value || typeof value !== 'object') return value ?? undefined
  const output: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (DROP_KEYS.has(key) || raw === null || raw === undefined) continue
    const renamed = MILE_RENAMES[key]
    if (renamed) {
      const km = milesToKm(typeof raw === 'number' ? raw : undefined)
      if (km !== undefined) output[renamed] = km
    } else if (EPOCH_MS_KEYS.has(key)) {
      const iso = epochMsToIso(typeof raw === 'number' ? raw : undefined)
      if (iso) output[key] = iso
    } else if (EPOCH_S_KEYS.has(key)) {
      const iso = epochMsToIso(typeof raw === 'number' ? raw * 1000 : undefined)
      if (iso) output[key] = iso
    } else {
      const cleaned = sanitize(raw, depth + 1)
      if (cleaned !== undefined) output[key] = cleaned
    }
  }
  return output
}

const DATA_SECTIONS = [
  'charge_state',
  'climate_state',
  'drive_state',
  'location_data',
  'vehicle_state',
  'closures_state',
  'vehicle_config',
] as const

/** 每个数据分组完整清洗后的内容，作为摘要之外的明细。 */
export function vehicleDetails(data: TeslaVehicleData): Record<string, unknown> {
  const details: Record<string, unknown> = {}
  for (const section of DATA_SECTIONS) {
    const value = data[section]
    if (value && typeof value === 'object') details[section] = sanitize(value)
  }
  return details
}

/** 顶层摘要：挑出常用字段并换算单位。完整字段由 vehicleDetails 经 sanitize 清洗后放在 details 里。 */
export function projectVehicleStatus(data: TeslaVehicleData) {
  const charge = data.charge_state
  const climate = data.climate_state
  const state = data.vehicle_state
  return definedOnly({
    charge: charge
      ? definedOnly({
        batteryLevelPercent: charge.battery_level,
        usableBatteryLevelPercent: charge.usable_battery_level,
        rangeKm: milesToKm(charge.battery_range),
        estimatedRangeKm: milesToKm(charge.est_battery_range),
        chargingState: charge.charging_state,
        chargeLimitPercent: charge.charge_limit_soc,
        minutesToFullCharge: charge.minutes_to_full_charge,
        chargerPowerKw: charge.charger_power,
        updatedAt: epochMsToIso(charge.timestamp),
      })
      : undefined,
    climate: climate
      ? definedOnly({
        insideTempC: climate.inside_temp ?? undefined,
        outsideTempC: climate.outside_temp ?? undefined,
        targetTempC: climate.driver_temp_setting,
        climateOn: climate.is_climate_on,
        preconditioning: climate.is_preconditioning,
        updatedAt: epochMsToIso(climate.timestamp),
      })
      : undefined,
    vehicle: state
      ? definedOnly({
        locked: state.locked,
        sentryMode: state.sentry_mode,
        odometerKm: milesToKm(state.odometer),
        openDoors: openParts([
          ['driver_front', state.df],
          ['driver_rear', state.dr],
          ['passenger_front', state.pf],
          ['passenger_rear', state.pr],
        ]),
        openWindows: openParts([
          ['driver_front', state.fd_window],
          ['passenger_front', state.fp_window],
          ['driver_rear', state.rd_window],
          ['passenger_rear', state.rp_window],
        ]),
        softwareVersion: typeof state['car_version'] === 'string' ? state['car_version'] : undefined,
        tirePressureBar: tirePressures(state),
        frunkOpen: typeof state.ft === 'number' ? state.ft !== 0 : undefined,
        trunkOpen: typeof state.rt === 'number' ? state.rt !== 0 : undefined,
        updatedAt: epochMsToIso(state.timestamp),
      })
      : undefined,
    location: vehicleLocation(data),
  })
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 胎压（bar）。没有数据时返回 undefined。 */
function tirePressures(state: Record<string, unknown>) {
  const pressures = definedOnly({
    frontLeft: num(state['tpms_pressure_fl']),
    frontRight: num(state['tpms_pressure_fr']),
    rearLeft: num(state['tpms_pressure_rl']),
    rearRight: num(state['tpms_pressure_rr']),
  })
  return Object.keys(pressures).length ? pressures : undefined
}

/** 位置：新固件在 location_data，旧固件在 drive_state。需要 vehicle_location 权限。 */
export function vehicleLocation(data: TeslaVehicleData) {
  const source = { ...data.drive_state, ...data.location_data }
  const latitude = num(source['latitude']) ?? num(source['native_latitude'])
  const longitude = num(source['longitude']) ?? num(source['native_longitude'])
  if (latitude === undefined || longitude === undefined) return undefined
  return definedOnly({
    latitude,
    longitude,
    heading: num(source['heading']),
    speedKmh: milesToKm(num(source['speed'])),
    shiftState: typeof source['shift_state'] === 'string' ? source['shift_state'] : undefined,
    updatedAt: epochMsToIso((num(source['gps_as_of']) ?? 0) * 1000) ?? epochMsToIso(num(source['timestamp'])),
  })
}

function isStatus(error: unknown, ...statuses: number[]): boolean {
  return error instanceof TeslaApiError && statuses.includes(error.status)
}

/** 没有缓存（404）或车型不支持缓存（412）时返回 null。 */
async function readCached(client: FleetClient, vin: string): Promise<TeslaVehicleData | null> {
  try {
    return await client.getCachedVehicleData(vin)
  } catch (error) {
    if (isStatus(error, 404, 412)) return null
    throw error
  }
}

/**
 * 读实时数据；车辆在调用间隙睡着时返回 null，由调用方回退到缓存。从不唤醒车辆。
 * 睡着有两种表现：特斯拉返回 408，或者请求一直挂着直到我们的超时（TimeoutError）。
 */
async function readLive(client: FleetClient, vin: string, includeLocation: boolean): Promise<TeslaVehicleData | null> {
  try {
    return await client.getLiveVehicleData(vin, { includeLocation })
  } catch (error) {
    if (isStatus(error, 408) || (error instanceof Error && error.name === 'TimeoutError')) return null
    throw error
  }
}

type VinResolution = { ok: true; vin: string } | { ok: false; result: Record<string, unknown> }

/** 未指定车辆：只有一辆就用它；多辆则把列表交回模型去问用户。 */
export async function resolveVin(client: FleetClient, vin: string | undefined): Promise<VinResolution> {
  if (vin) return { ok: true, vin }
  const vehicles = await client.listVehicles()
  const withVin = vehicles.filter(
    (vehicle): vehicle is TeslaVehicleSummary & { vin: string } =>
      typeof vehicle.vin === 'string' && vehicle.vin.length > 0,
  )
  const [only] = withVin
  if (withVin.length === 1 && only) return { ok: true, vin: only.vin }
  if (withVin.length === 0) return { ok: false, result: { error: 'no_vehicles', vehicles: [] } }
  return { ok: false, result: { error: 'vehicle_required', vehicles: withVin.map(summarizeVehicle) } }
}

export async function listVehicles(client: FleetClient) {
  const vehicles = await client.listVehicles()
  return { vehicles: vehicles.map(summarizeVehicle), count: vehicles.length }
}

type Freshness = 'auto' | 'cached'

/** 车辆在线时读一次实时数据并不唤醒车辆，和读缓存占用同样的数据配额，所以默认优先实时。 */
export async function getVehicleStatus(
  client: FleetClient,
  args: { vin?: string | undefined; freshness?: Freshness | undefined },
  options: { loginUrl?: string | undefined; geocoder?: AmapGeocoder | undefined } = {},
) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  const { vin } = resolved

  // 先确认在线状态，决定读缓存还是实时数据；这次查询不会唤醒车辆。
  const summary = await client.getVehicle(vin)
  const online = summary.state === 'online'
  const base = summarizeVehicle({ ...summary, vin })
  const freshness = args.freshness ?? 'auto'
  const scopes = await client.grantedScopes()
  const includeLocation = scopes.includes('vehicle_location')
  const scopeNote = includeLocation
    ? []
    : [missingPermissionNote('Location', 'vehicle_location', 'location', options.loginUrl)]
  const respond = async (source: 'live' | 'cached', data: TeslaVehicleData) => {
    const projected = projectVehicleStatus(data)
    // 有高德 Key 时给位置补上地名，模型就不用自己猜坐标在哪。
    const place = options.geocoder && projected.location
      ? await options.geocoder.reverse(projected.location.latitude, projected.location.longitude)
      : undefined
    const location = place && projected.location
      ? { ...projected.location, place: place.name, ...(place.address ? { address: place.address } : {}) }
      : projected.location
    const notes = [...scopeNote]
    if (source === 'cached') {
      // 按这次实际缺了什么生成提示，不同地区、固件的缓存内容不一样。
      const missing = [
        includeLocation && !projected.location ? 'location' : undefined,
        typeof data.vehicle_state?.['odometer'] !== 'number' ? 'odometer' : undefined,
        data.vehicle_config ? undefined : 'vehicle configuration',
      ].filter((item): item is string => item !== undefined)
      if (missing.length) {
        notes.push(`The last report does not include ${missing.join(', ')}; they are only returned while the vehicle is online.`)
      }
    }
    return {
      ...base,
      source,
      ...projected,
      ...(location ? { location } : {}),
      details: vehicleDetails(data),
      ...(notes.length ? { notes } : {}),
    }
  }

  if (freshness !== 'cached' && online) {
    const live = await readLive(client, vin, includeLocation)
    if (live) return respond('live', live)
  }

  const cached = await readCached(client, vin)
  if (cached) return respond('cached', cached)

  // 没有缓存：车辆在线时补读一次实时数据；休眠或离线则如实返回。
  if (online && freshness === 'cached') {
    const live = await readLive(client, vin, includeLocation)
    if (live) return respond('live', live)
  }
  return { ...base, source: 'unavailable', ...(scopeNote.length ? { notes: scopeNote } : {}) }
}

/**
 * 陈述事实，只在用户问到相关数据时才提重新授权：开发者应用本身没开这项权限时，
 * 重新授权也补不上，不能每次都催车主。
 */
function missingPermissionNote(what: string, scope: string, topic: string, loginUrl: string | undefined): string {
  const where = loginUrl ? ` at ${loginUrl}` : ''
  return `${what} is not included because this authorization lacks the ${scope} permission. Only if the user asks about ${topic}, tell them the owner can sign in again${where} and update the connector with the new personal key.`
}

const MAX_RELEASE_NOTE_CHARS = 600

export async function getReleaseNotes(client: FleetClient, args: { vin?: string | undefined }) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  const raw = await client.getReleaseNotes(resolved.vin)
  const notes = Array.isArray(raw['release_notes']) ? raw['release_notes'] : []
  return {
    vin: resolved.vin,
    deployedVersion: raw['deployed_version'],
    stagedVersion: raw['staged_version'] ?? undefined,
    releaseNotes: notes.map((note) => {
      const cleaned = sanitize(note) as Record<string, unknown>
      const description = cleaned['description']
      // 更新说明很长，截断避免撑爆上下文。
      if (typeof description === 'string' && description.length > MAX_RELEASE_NOTE_CHARS) {
        cleaned['description'] = `${description.slice(0, MAX_RELEASE_NOTE_CHARS)}…`
      }
      return cleaned
    }),
  }
}

export async function getRecentAlerts(client: FleetClient, args: { vin?: string | undefined }) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  return { vin: resolved.vin, alerts: sanitize(await client.getRecentAlerts(resolved.vin)) }
}

export async function findNearbyChargers(client: FleetClient, args: { vin?: string | undefined }) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  try {
    return { vin: resolved.vin, ...(sanitize(await client.getNearbyChargingSites(resolved.vin)) as object) }
  } catch (error) {
    if (isStatus(error, 408)) {
      return { vin: resolved.vin, error: 'vehicle_offline', hint: 'Nearby chargers are only available while the vehicle is online.' }
    }
    throw error
  }
}

/** 账号资料、订单与每辆车的授权驾驶者；缺权限的部分单独标出，不影响其他部分。 */
export async function getAccountInfo(client: FleetClient, options: { loginUrl?: string } = {}) {
  const settle = async <T>(task: () => Promise<T>) => {
    try {
      return { ok: true as const, value: await task() }
    } catch (error) {
      if (isStatus(error, 403)) return { ok: false as const, error: 'insufficient_scope' }
      if (isStatus(error, 404)) return { ok: false as const, error: 'not_available_in_region' }
      throw error
    }
  }
  const [profile, orders, vehicles] = await Promise.all([
    settle(() => client.getMe()),
    settle(() => client.getOrders()),
    client.listVehicles(),
  ])
  const drivers = await Promise.all(
    vehicles.filter((vehicle) => vehicle.vin).map(async (vehicle) => ({
      vin: vehicle.vin,
      drivers: await settle(() => client.getDrivers(String(vehicle.vin))),
    })),
  )
  const unwrap = (result: { ok: true; value: unknown } | { ok: false; error: string }) =>
    result.ok ? sanitize(result.value) : { error: result.error }
  // 以实际请求结果为准：资料接口真的被拒才提示。
  const notes = !profile.ok && profile.error === 'insufficient_scope'
    ? [missingPermissionNote('The profile', 'user_data', 'their account profile', options.loginUrl)]
    : []
  return {
    profile: unwrap(profile),
    orders: unwrap(orders),
    drivers: drivers.map((item) => ({ vin: item.vin, drivers: unwrap(item.drivers) })),
    ...(notes.length ? { notes } : {}),
  }
}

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
  })
}

/** 只投影需要的字段，不透传上游原文，避免把未授权或无关字段带进模型上下文。 */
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
        frunkOpen: typeof state.ft === 'number' ? state.ft !== 0 : undefined,
        trunkOpen: typeof state.rt === 'number' ? state.rt !== 0 : undefined,
        updatedAt: epochMsToIso(state.timestamp),
      })
      : undefined,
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

/** 调用间隙车辆睡着（408）时返回 null。从不唤醒车辆。 */
async function readLive(client: FleetClient, vin: string): Promise<TeslaVehicleData | null> {
  try {
    return await client.getLiveVehicleData(vin)
  } catch (error) {
    if (isStatus(error, 408)) return null
    throw error
  }
}

type VinResolution = { ok: true; vin: string } | { ok: false; result: Record<string, unknown> }

/** 未指定车辆：只有一辆就用它；多辆则把列表交回模型去问用户。 */
async function resolveVin(client: FleetClient, vin: string | undefined): Promise<VinResolution> {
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

export async function getVehicleStatus(
  client: FleetClient,
  args: { vin?: string | undefined; freshness?: 'cached' | 'live' | undefined },
) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  const { vin } = resolved

  // 先确认在线状态，决定读缓存还是实时数据；这次查询不会唤醒车辆。
  const summary = await client.getVehicle(vin)
  const online = summary.state === 'online'
  const base = summarizeVehicle({ ...summary, vin })

  if (args.freshness === 'live' && online) {
    const live = await readLive(client, vin)
    if (live) return { ...base, source: 'live', ...projectVehicleStatus(live) }
  }

  const cached = await readCached(client, vin)
  if (cached) return { ...base, source: 'cached', ...projectVehicleStatus(cached) }

  // 没有缓存：车辆在线时补读一次实时数据；休眠或离线则如实返回。
  if (online) {
    const live = await readLive(client, vin)
    if (live) return { ...base, source: 'live', ...projectVehicleStatus(live) }
  }
  return { ...base, source: 'unavailable' }
}

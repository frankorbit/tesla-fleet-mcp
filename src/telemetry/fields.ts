/**
 * 下发给车辆的 Fleet Telemetry 字段与上报间隔（秒）。车辆只在值变化时上报，间隔是上限频率。
 * 字段名来自 teslamotors/fleet-telemetry protos/vehicle_data.proto。
 */
export const TELEMETRY_FIELDS: Record<string, number> = {
  Gear: 1,
  VehicleSpeed: 2,
  Location: 5,
  GpsHeading: 10,
  Odometer: 10,
  PackVoltage: 5,
  PackCurrent: 2,
  Soc: 30,
  BatteryLevel: 30,
  EnergyRemaining: 30,
  EstBatteryRange: 60,
  RatedRange: 60,
  InsideTemp: 60,
  OutsideTemp: 60,
  DetailedChargeState: 1,
  ACChargingPower: 10,
  DCChargingPower: 10,
  ACChargingEnergyIn: 30,
  DCChargingEnergyIn: 30,
  FastChargerPresent: 10,
  ChargeLimitSoc: 60,
  DestinationName: 30,
}

const KM_PER_MILE = 1.609344

/** 一条遥测记录里本项目用到的值，已统一成公制。 */
export interface TelemetrySample {
  vin: string
  /** 车辆端采样时间（毫秒）。 */
  t: number
  gear?: 'P' | 'R' | 'N' | 'D'
  speedKmh?: number
  lat?: number
  lon?: number
  heading?: number
  odometerKm?: number
  /** 电池功率（kW），正值放电（驱动），负值充电/动能回收。 */
  powerKw?: number
  soc?: number
  energyRemainingKwh?: number
  rangeKm?: number
  insideTempC?: number
  outsideTempC?: number
  chargeState?: string
  acChargingPowerKw?: number
  dcChargingPowerKw?: number
  acChargingEnergyKwh?: number
  dcChargingEnergyKwh?: number
  fastChargerPresent?: boolean
  destination?: string
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  // prefer_typed 关闭或旧固件时，数值会以字符串上报。
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function bool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits

function gear(value: unknown): TelemetrySample['gear'] {
  const match = typeof value === 'string' ? /^(?:ShiftState)?([PRND])$/u.exec(value) : null
  return match?.[1] as TelemetrySample['gear']
}

/** "DetailedChargeStateCharging" → "Charging"。 */
function chargeState(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value.replace(/^DetailedChargeState/u, '') : undefined
}

/**
 * fleet-telemetry logger 输出的 data 对象 → TelemetrySample。
 * 单位：VehicleSpeed 英里/时、Odometer 与续航为英里，统一换算成公里。
 */
export function parsePayload(data: Record<string, unknown>): TelemetrySample | null {
  const vin = typeof data['Vin'] === 'string' ? data['Vin'] : undefined
  const createdAt = typeof data['CreatedAt'] === 'string' ? Date.parse(data['CreatedAt']) : Number.NaN
  if (!vin || !Number.isFinite(createdAt)) return null

  const sample: TelemetrySample = { vin, t: createdAt }
  const set = <K extends keyof TelemetrySample>(key: K, value: TelemetrySample[K] | undefined) => {
    if (value !== undefined) sample[key] = value
  }
  const speed = num(data['VehicleSpeed'])
  const odometer = num(data['Odometer'])
  const range = num(data['EstBatteryRange']) ?? num(data['RatedRange'])
  const voltage = num(data['PackVoltage'])
  const current = num(data['PackCurrent'])
  const location = data['Location'] as { latitude?: unknown; longitude?: unknown } | undefined

  set('gear', gear(data['Gear']))
  set('speedKmh', speed === undefined ? undefined : round(speed * KM_PER_MILE))
  set('lat', num(location?.latitude))
  set('lon', num(location?.longitude))
  set('heading', num(data['GpsHeading']))
  set('odometerKm', odometer === undefined ? undefined : round(odometer * KM_PER_MILE, 2))
  // 实车核对（2026-11-27 行程）：PackCurrent 放电为负、充电/回收为正，取反后统一成「正值=放电」。
  set('powerKw', voltage === undefined || current === undefined ? undefined : round(-(voltage * current) / 1000, 2))
  set('soc', num(data['Soc']) ?? num(data['BatteryLevel']))
  set('energyRemainingKwh', num(data['EnergyRemaining']))
  set('rangeKm', range === undefined ? undefined : round(range * KM_PER_MILE))
  set('insideTempC', num(data['InsideTemp']))
  set('outsideTempC', num(data['OutsideTemp']))
  set('chargeState', chargeState(data['DetailedChargeState']))
  set('acChargingPowerKw', num(data['ACChargingPower']))
  set('dcChargingPowerKw', num(data['DCChargingPower']))
  set('acChargingEnergyKwh', num(data['ACChargingEnergyIn']))
  set('dcChargingEnergyKwh', num(data['DCChargingEnergyIn']))
  set('fastChargerPresent', bool(data['FastChargerPresent']))
  // 没设导航时车辆上报 "<invalid>"。
  const destination = data['DestinationName']
  set('destination', typeof destination === 'string' && destination && !/^<.*>$/u.test(destination) ? destination : undefined)
  return sample
}

/** fleet-telemetry 的 JSON 日志行 → 车辆数据（只认 record_payload，其余日志忽略）。 */
export function parseLogLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith('{')) return null
  try {
    const entry = JSON.parse(line) as { msg?: unknown; data?: unknown; metadata?: { txtype?: unknown } }
    if (entry.msg !== 'record_payload') return null
    // 只要车辆数据（txtype=V），告警、错误、连接状态记录忽略。
    if (entry.metadata?.txtype !== undefined && entry.metadata.txtype !== 'V') return null
    return entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data)
      ? entry.data as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

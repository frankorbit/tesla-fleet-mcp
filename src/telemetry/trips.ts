import type { TelemetrySample } from './fields.js'

/**
 * 把车辆推送的遥测流切分成行程和充电记录（纯逻辑，便于测试）。
 * - 行程：挡位进入 D/R/N 开始，回到 P 结束；超过 15 分钟没有新数据也按最后一条结束。
 * - 充电：DetailedChargeState 进入 Charging 开始，离开 Charging/Starting 结束。
 * 车辆只上报变化的字段，所以每辆车维护一份「最近已知值」。
 */

const STALE_MS = 15 * 60 * 1000
const MIN_DRIVE_MS = 60 * 1000
const MIN_DRIVE_KM = 0.1
const MAX_ROUTE_POINTS = 300

export interface RoutePoint {
  t: string
  lat: number
  lon: number
  speedKmh?: number | undefined
  powerKw?: number | undefined
}

export interface Drive {
  id: string
  vin: string
  startedAt: string
  endedAt: string
  durationMin: number
  start: { lat?: number | undefined; lon?: number | undefined; name?: string | undefined }
  end: { lat?: number | undefined; lon?: number | undefined; name?: string | undefined }
  destination?: string | undefined
  distanceKm: number
  avgSpeedKmh: number
  maxSpeedKmh: number
  socStart?: number | undefined
  socEnd?: number | undefined
  rangeStartKm?: number | undefined
  rangeEndKm?: number | undefined
  energyUsedKwh?: number | undefined
  regenKwh?: number | undefined
  avgWhPerKm?: number | undefined
  avgInsideTempC?: number | undefined
  avgOutsideTempC?: number | undefined
  route: RoutePoint[]
}

export interface ChargeSession {
  id: string
  vin: string
  startedAt: string
  endedAt: string
  durationMin: number
  location: { lat?: number | undefined; lon?: number | undefined; name?: string | undefined }
  isDc: boolean
  socStart?: number | undefined
  socEnd?: number | undefined
  energyAddedKwh?: number | undefined
  maxPowerKw?: number | undefined
}

type Known = Omit<TelemetrySample, 'vin' | 't'>

interface ActiveDrive {
  startedAt: number
  lastAt: number
  startKnown: Known
  points: Array<RoutePoint & { t: string }>
  maxSpeed: number
  distanceByGps: number
  lastLat?: number | undefined
  lastLon?: number | undefined
  lastPowerAt?: number | undefined
  lastPowerKw?: number | undefined
  usedKwh: number
  regenKwh: number
  insideTemps: number[]
  outsideTemps: number[]
  destination?: string | undefined
}

interface ActiveCharge {
  startedAt: number
  lastAt: number
  startKnown: Known
  maxPower: number
  isDc: boolean
}

interface VehicleState {
  known: Known
  lastAt: number
  drive?: ActiveDrive | undefined
  charge?: ActiveCharge | undefined
}

export interface TrackerOutput {
  drives: Drive[]
  charges: ChargeSession[]
}

const DRIVING_GEARS = new Set(['D', 'R', 'N'])
const CHARGING_STATES = new Set(['Charging', 'Starting'])

const iso = (ms: number) => new Date(ms).toISOString()
const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits
const average = (values: number[]) =>
  values.length ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : undefined

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180
  const dLat = (lat2 - lat1) * rad
  const dLon = (lon2 - lon1) * rad
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(a))
}

/** 均匀抽稀，保留首尾。 */
function downsample<T>(points: T[], max: number): T[] {
  if (points.length <= max) return points
  const step = (points.length - 1) / (max - 1)
  return Array.from({ length: max }, (_, index) => points[Math.round(index * step)] as T)
}

function definedOnly<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T
}

export class TripTracker {
  private readonly vehicles = new Map<string, VehicleState>()

  constructor(private readonly newId: () => string = () => crypto.randomUUID()) {}

  /** 喂入一条遥测，返回因此结束的行程与充电。 */
  ingest(sample: TelemetrySample): TrackerOutput {
    const output: TrackerOutput = { drives: [], charges: [] }
    const state = this.vehicles.get(sample.vin) ?? { known: {}, lastAt: sample.t }
    this.vehicles.set(sample.vin, state)

    // 长时间没数据：先按上一条结束进行中的行程，再处理这一条。
    if (state.drive && sample.t - state.drive.lastAt > STALE_MS) this.finishDrive(sample.vin, state, output)

    const { vin: _vin, t, ...fields } = sample
    const previousGear = state.known.gear
    state.known = { ...state.known, ...fields }
    state.lastAt = t

    const gear = state.known.gear
    if (!state.drive && gear && DRIVING_GEARS.has(gear) && previousGear !== gear) {
      state.drive = this.startDrive(state, t)
    }
    if (state.drive) {
      this.updateDrive(state.drive, state.known, sample, t)
      if (gear === 'P') this.finishDrive(sample.vin, state, output)
    }

    const charging = state.known.chargeState !== undefined && CHARGING_STATES.has(state.known.chargeState)
    if (!state.charge && charging) {
      state.charge = { startedAt: t, lastAt: t, startKnown: { ...state.known }, maxPower: 0, isDc: false }
    }
    if (state.charge) {
      const power = Math.max(state.known.acChargingPowerKw ?? 0, state.known.dcChargingPowerKw ?? 0)
      state.charge.maxPower = Math.max(state.charge.maxPower, power)
      state.charge.isDc ||= (state.known.dcChargingPowerKw ?? 0) > 0 || state.known.fastChargerPresent === true
      state.charge.lastAt = t
      if (!charging) this.finishCharge(sample.vin, state, output)
    }
    return output
  }

  /** 导出全部车辆的内存状态（最近已知值、进行中的行程和充电），用于重启后恢复。 */
  snapshot(): Record<string, VehicleState> {
    return Object.fromEntries(this.vehicles)
  }

  /** 恢复快照；过期的行程会在下一次 sweep 时按最后一条数据结束。 */
  restore(snapshot: Record<string, VehicleState>): void {
    for (const [vin, state] of Object.entries(snapshot)) this.vehicles.set(vin, state)
  }

  /** 定时调用：车辆断开推送超过 15 分钟时，结束悬空的行程。 */
  sweep(now: number): TrackerOutput {
    const output: TrackerOutput = { drives: [], charges: [] }
    for (const [vin, state] of this.vehicles) {
      if (state.drive && now - state.drive.lastAt > STALE_MS) this.finishDrive(vin, state, output)
    }
    return output
  }

  private startDrive(state: VehicleState, t: number): ActiveDrive {
    const { lat, lon } = state.known
    // 车辆停在 P 挡时上报的最后位置就是起点，先放进轨迹，否则路线会缺第一段。
    const hasStart = lat !== undefined && lon !== undefined
    return {
      startedAt: t,
      lastAt: t,
      startKnown: { ...state.known },
      points: hasStart ? [{ t: iso(t), lat, lon }] : [],
      maxSpeed: 0,
      distanceByGps: 0,
      ...(hasStart ? { lastLat: lat, lastLon: lon } : {}),
      usedKwh: 0,
      regenKwh: 0,
      insideTemps: [],
      outsideTemps: [],
    }
  }

  private updateDrive(drive: ActiveDrive, known: Known, sample: TelemetrySample, t: number) {
    drive.lastAt = t
    if (sample.speedKmh !== undefined) drive.maxSpeed = Math.max(drive.maxSpeed, sample.speedKmh)
    if (sample.insideTempC !== undefined) drive.insideTemps.push(sample.insideTempC)
    if (sample.outsideTempC !== undefined) drive.outsideTemps.push(sample.outsideTempC)
    if (known.destination) drive.destination = known.destination

    // 能耗按功率对时间积分：正功率计入耗电，负功率计入动能回收。
    if (drive.lastPowerAt !== undefined && drive.lastPowerKw !== undefined) {
      const hours = (t - drive.lastPowerAt) / 3_600_000
      const energy = drive.lastPowerKw * hours
      if (energy >= 0) drive.usedKwh += energy
      else drive.regenKwh += -energy
    }
    if (known.powerKw !== undefined) {
      drive.lastPowerAt = t
      drive.lastPowerKw = known.powerKw
    }

    if (sample.lat !== undefined && sample.lon !== undefined) {
      if (drive.lastLat !== undefined && drive.lastLon !== undefined) {
        drive.distanceByGps += haversineKm(drive.lastLat, drive.lastLon, sample.lat, sample.lon)
      }
      drive.lastLat = sample.lat
      drive.lastLon = sample.lon
      drive.points.push(definedOnly({
        t: iso(t),
        lat: sample.lat,
        lon: sample.lon,
        speedKmh: known.speedKmh,
        powerKw: known.powerKw,
      }))
    }
  }

  private finishDrive(vin: string, state: VehicleState, output: TrackerOutput) {
    const drive = state.drive
    state.drive = undefined
    if (!drive) return
    const start = drive.startKnown
    const end = state.known
    const durationMs = drive.lastAt - drive.startedAt
    const odometerKm = start.odometerKm !== undefined && end.odometerKm !== undefined
      ? end.odometerKm - start.odometerKm
      : undefined
    const distanceKm = round(odometerKm !== undefined && odometerKm >= 0 ? odometerKm : drive.distanceByGps, 2)
    if (durationMs < MIN_DRIVE_MS && distanceKm < MIN_DRIVE_KM) return

    // 有剩余电量读数时优先用差值，比积分更准；没有就用积分结果。
    const energyByRemaining = start.energyRemainingKwh !== undefined && end.energyRemainingKwh !== undefined
      ? start.energyRemainingKwh - end.energyRemainingKwh
      : undefined
    const usedKwh = energyByRemaining !== undefined && energyByRemaining >= 0
      ? energyByRemaining
      : drive.usedKwh > 0 ? drive.usedKwh - drive.regenKwh : undefined
    const hours = durationMs / 3_600_000
    const firstPoint = drive.points[0]
    const lastPoint = drive.points[drive.points.length - 1]

    output.drives.push(definedOnly({
      id: this.newId(),
      vin,
      startedAt: iso(drive.startedAt),
      endedAt: iso(drive.lastAt),
      durationMin: round(durationMs / 60_000),
      start: definedOnly({ lat: start.lat ?? firstPoint?.lat, lon: start.lon ?? firstPoint?.lon }),
      end: definedOnly({ lat: end.lat ?? lastPoint?.lat, lon: end.lon ?? lastPoint?.lon }),
      destination: drive.destination,
      distanceKm,
      avgSpeedKmh: hours > 0 ? round(distanceKm / hours) : 0,
      maxSpeedKmh: round(drive.maxSpeed),
      socStart: start.soc,
      socEnd: end.soc,
      rangeStartKm: start.rangeKm,
      rangeEndKm: end.rangeKm,
      energyUsedKwh: usedKwh === undefined ? undefined : round(usedKwh, 2),
      regenKwh: drive.regenKwh > 0 ? round(drive.regenKwh, 2) : undefined,
      avgWhPerKm: usedKwh !== undefined && distanceKm > 0 ? round((usedKwh * 1000) / distanceKm) : undefined,
      avgInsideTempC: average(drive.insideTemps),
      avgOutsideTempC: average(drive.outsideTemps),
      route: downsample(drive.points, MAX_ROUTE_POINTS),
    }))
  }

  private finishCharge(vin: string, state: VehicleState, output: TrackerOutput) {
    const charge = state.charge
    state.charge = undefined
    if (!charge) return
    const start = charge.startKnown
    const end = state.known
    const energyIn = (key: 'acChargingEnergyKwh' | 'dcChargingEnergyKwh') =>
      start[key] !== undefined && end[key] !== undefined ? (end[key] as number) - (start[key] as number) : undefined
    const added = energyIn(charge.isDc ? 'dcChargingEnergyKwh' : 'acChargingEnergyKwh')
      ?? (start.energyRemainingKwh !== undefined && end.energyRemainingKwh !== undefined
        ? end.energyRemainingKwh - start.energyRemainingKwh
        : undefined)
    output.charges.push(definedOnly({
      id: this.newId(),
      vin,
      startedAt: iso(charge.startedAt),
      endedAt: iso(charge.lastAt),
      durationMin: round((charge.lastAt - charge.startedAt) / 60_000),
      location: definedOnly({ lat: start.lat, lon: start.lon }),
      isDc: charge.isDc,
      socStart: start.soc,
      socEnd: end.soc,
      energyAddedKwh: added !== undefined && added >= 0 ? round(added, 2) : undefined,
      maxPowerKw: charge.maxPower > 0 ? round(charge.maxPower) : undefined,
    }))
  }
}

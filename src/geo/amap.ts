/**
 * 高德逆地理编码：车辆坐标 → 「区 + 小区/地标（道路）」这样的地名，和常见特斯拉第三方 App 一致。
 * - 结果按坐标四舍五入到约 10 米缓存，同一停车点不会重复请求。
 * - 失败（无 Key、超时、配额用完）只返回 undefined，调用方继续给坐标，不影响主流程。
 * - 坐标只发给高德，不带 VIN 或车主信息。
 */

const REQUEST_TIMEOUT_MS = 5_000
const MAX_CACHE = 2_000
const PI = Math.PI
const A = 6378245.0
const EE = 0.006693421622965943

export type CoordinateSystem = 'wgs84' | 'gcj02'

export interface Place {
  /** 简短地名，如「徐汇区国际传媒港(龙文路)」。 */
  name: string
  /** 高德给出的完整地址。 */
  address?: string | undefined
}

function outOfChina(lat: number, lon: number): boolean {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271
}

function transformLat(x: number, y: number): number {
  let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3
  ret += ((20 * Math.sin(y * PI) + 40 * Math.sin((y / 3) * PI)) * 2) / 3
  ret += ((160 * Math.sin((y / 12) * PI) + 320 * Math.sin((y * PI) / 30)) * 2) / 3
  return ret
}

function transformLon(x: number, y: number): number {
  let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += ((20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2) / 3
  ret += ((20 * Math.sin(x * PI) + 40 * Math.sin((x / 3) * PI)) * 2) / 3
  ret += ((150 * Math.sin((x / 12) * PI) + 300 * Math.sin((x / 30) * PI)) * 2) / 3
  return ret
}

/** WGS-84 → GCJ-02（国测局坐标，高德使用）。境外坐标原样返回。 */
export function wgs84ToGcj02(lat: number, lon: number): { lat: number; lon: number } {
  if (outOfChina(lat, lon)) return { lat, lon }
  let dLat = transformLat(lon - 105, lat - 35)
  let dLon = transformLon(lon - 105, lat - 35)
  const radLat = (lat / 180) * PI
  let magic = Math.sin(radLat)
  magic = 1 - EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI)
  dLon = (dLon * 180) / ((A / sqrtMagic) * Math.cos(radLat) * PI)
  return { lat: lat + dLat, lon: lon + dLon }
}

interface RegeoResponse {
  status?: string
  regeocode?: {
    formatted_address?: unknown
    addressComponent?: {
      district?: unknown
      township?: unknown
      streetNumber?: { street?: unknown }
    }
    aois?: Array<{ name?: unknown }>
    pois?: Array<{ name?: unknown }>
    roads?: Array<{ name?: unknown; distance?: unknown; direction?: unknown }>
  }
}

/** 最近道路 + 方位 + 距离，如「龙文路南」「淞湾路南90米」；50 米内不写距离。 */
function roadHint(road: { name?: unknown; distance?: unknown; direction?: unknown } | undefined): string | undefined {
  const name = text(road?.name)
  if (!name) return undefined
  const distance = Number(road?.distance)
  const direction = text(road?.direction) ?? ''
  const meters = Number.isFinite(distance) && distance >= 50 ? `${Math.round(distance / 10) * 10}米` : ''
  return `${name}${direction}${meters}`
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/** 组合成「区 + 小区/地标(最近道路方位)」；没有地标时退回完整地址或乡镇街道。 */
export function formatPlace(response: RegeoResponse): Place | undefined {
  const regeo = response.regeocode
  if (response.status !== '1' || !regeo) return undefined
  const component = regeo.addressComponent ?? {}
  const district = text(component.district) ?? ''
  const landmark = text(regeo.aois?.[0]?.name) ?? text(regeo.pois?.[0]?.name)
  const street = roadHint(regeo.roads?.[0]) ?? text(component.streetNumber?.street)
  const address = text(regeo.formatted_address)
  const name = landmark
    ? `${district}${landmark}${street ? `(${street})` : ''}`
    : address ?? `${district}${text(component.township) ?? ''}`
  return name ? { name, ...(address ? { address } : {}) } : undefined
}

export class AmapGeocoder {
  private readonly cache = new Map<string, Place | null>()

  constructor(
    private readonly key: string,
    private readonly coordinateSystem: CoordinateSystem,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async reverse(lat: number | undefined, lon: number | undefined): Promise<Place | undefined> {
    if (lat === undefined || lon === undefined) return undefined
    const cacheKey = `${lat.toFixed(4)},${lon.toFixed(4)}`
    const cached = this.cache.get(cacheKey)
    if (cached !== undefined) return cached ?? undefined

    const point = this.coordinateSystem === 'wgs84' ? wgs84ToGcj02(lat, lon) : { lat, lon }
    const url = new URL('https://restapi.amap.com/v3/geocode/regeo')
    url.searchParams.set('key', this.key)
    url.searchParams.set('location', `${point.lon.toFixed(6)},${point.lat.toFixed(6)}`)
    url.searchParams.set('extensions', 'all')
    url.searchParams.set('radius', '200')
    let place: Place | undefined
    try {
      const res = await this.fetcher(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
      place = res.ok ? formatPlace((await res.json()) as RegeoResponse) : undefined
    } catch {
      // 网络失败不缓存，下次再试。
      return undefined
    }
    if (this.cache.size >= MAX_CACHE) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(cacheKey, place ?? null)
    return place
  }
}

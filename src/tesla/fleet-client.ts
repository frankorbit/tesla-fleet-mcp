import type { Fetch } from './oauth.js'
import type { TeslaSession } from './session.js'

const REQUEST_TIMEOUT_MS = 20_000
/**
 * 读取全部数据分组；location_data 是新固件返回经纬度所必需的。
 * 不读 gui_settings：那是车机显示单位，和我们统一换算后的公里制数值对不上，会误导模型。
 */
const ALL_DATA_ENDPOINTS = [
  'charge_state',
  'climate_state',
  'closures_state',
  'drive_state',
  'location_data',
  'vehicle_config',
  'vehicle_state',
]
const joinEndpoints = (includeLocation: boolean) =>
  ALL_DATA_ENDPOINTS.filter((endpoint) => includeLocation || endpoint !== 'location_data').join(';')

/** Fleet API 非 2xx。不带上游原文：错误体可能含车辆标识。 */
export class TeslaApiError extends Error {
  constructor(readonly status: number) {
    super(`Tesla Fleet API request failed (${status})`)
    this.name = 'TeslaApiError'
  }
}

export type TeslaVehicleState = 'online' | 'asleep' | 'offline' | (string & {})

export interface TeslaVehicleSummary {
  vin?: string
  display_name?: string | null
  state?: TeslaVehicleState
  in_service?: boolean
  access_type?: string
}

export interface TeslaVehicleData extends TeslaVehicleSummary {
  charge_state?: {
    battery_level?: number
    usable_battery_level?: number
    battery_range?: number
    est_battery_range?: number
    charging_state?: string
    charge_limit_soc?: number
    minutes_to_full_charge?: number
    charger_power?: number
    timestamp?: number
    [key: string]: unknown
  }
  climate_state?: {
    inside_temp?: number | null
    outside_temp?: number | null
    driver_temp_setting?: number
    is_climate_on?: boolean
    is_preconditioning?: boolean
    timestamp?: number
    [key: string]: unknown
  }
  vehicle_state?: {
    locked?: boolean
    sentry_mode?: boolean
    odometer?: number
    df?: number
    dr?: number
    pf?: number
    pr?: number
    ft?: number
    rt?: number
    fd_window?: number
    fp_window?: number
    rd_window?: number
    rp_window?: number
    timestamp?: number
    [key: string]: unknown
  }
  drive_state?: Record<string, unknown>
  vehicle_config?: Record<string, unknown>
  closures_state?: Record<string, unknown>
  location_data?: Record<string, unknown>
}

interface Envelope<T> {
  response?: T
}

/**
 * 只封装一期用到的只读端点；从不调用 wake_up。
 * access token 过期（401）时强制刷新一次再重试。
 */
export class FleetClient {
  constructor(
    private readonly baseUrl: string,
    private readonly session: TeslaSession,
    private readonly fetcher: Fetch = fetch,
  ) {}

  async listVehicles(): Promise<TeslaVehicleSummary[]> {
    const body = await this.get<Envelope<TeslaVehicleSummary[]>>('vehicles')
    return Array.isArray(body.response) ? body.response : []
  }

  async getVehicle(vin: string): Promise<TeslaVehicleSummary> {
    return (await this.get<Envelope<TeslaVehicleSummary>>(`vehicles/${encodeURIComponent(vin)}`))
      .response ?? {}
  }

  /** 最近一次上报的数据，不唤醒车辆。无缓存 404，不支持 412。国区缓存实测不含位置、里程和车辆配置。 */
  async getCachedVehicleData(vin: string): Promise<TeslaVehicleData> {
    return (await this.get<Envelope<TeslaVehicleData>>(
      `vehicles/${encodeURIComponent(vin)}/vehicle_data_cached`,
      { endpoints: joinEndpoints(true) },
    )).response ?? {}
  }

  /**
   * 实时全部数据：车辆休眠/离线时 408。
   * location_data 需要 vehicle_location 权限；旧授权没有这个权限时不请求，避免整次读取被拒。
   */
  async getLiveVehicleData(vin: string, options: { includeLocation?: boolean } = {}): Promise<TeslaVehicleData> {
    return (await this.get<Envelope<TeslaVehicleData>>(`vehicles/${encodeURIComponent(vin)}/vehicle_data`, {
      endpoints: joinEndpoints(options.includeLocation ?? true),
    })).response ?? {}
  }

  /** 当前与待安装版本的更新说明。 */
  async getReleaseNotes(vin: string): Promise<Record<string, unknown>> {
    return (await this.get<Envelope<Record<string, unknown>>>(`vehicles/${encodeURIComponent(vin)}/release_notes`))
      .response ?? {}
  }

  /** 车辆最近的告警（故障提示等）。 */
  async getRecentAlerts(vin: string): Promise<Array<Record<string, unknown>>> {
    const body = await this.get<Envelope<{ recent_alerts?: Array<Record<string, unknown>> }>>(
      `vehicles/${encodeURIComponent(vin)}/recent_alerts`,
    )
    return body.response?.recent_alerts ?? []
  }

  /** 车辆附近的超充与目的地充电桩；车辆必须在线，否则 408。 */
  async getNearbyChargingSites(vin: string): Promise<Record<string, unknown>> {
    return (await this.get<Envelope<Record<string, unknown>>>(
      `vehicles/${encodeURIComponent(vin)}/nearby_charging_sites`,
    )).response ?? {}
  }

  /** 被车主授权的其他驾驶者。 */
  async getDrivers(vin: string): Promise<Array<Record<string, unknown>>> {
    const body = await this.get<Envelope<Array<Record<string, unknown>>>>(`vehicles/${encodeURIComponent(vin)}/drivers`)
    return Array.isArray(body.response) ? body.response : []
  }

  /** 账号资料（姓名、邮箱等），需要 user_data 权限。 */
  async getMe(): Promise<Record<string, unknown>> {
    return (await this.get<Envelope<Record<string, unknown>>>('users/me')).response ?? {}
  }

  /** 账号下的订单（含交付状态）。 */
  async getOrders(): Promise<Array<Record<string, unknown>>> {
    const body = await this.get<Envelope<Array<Record<string, unknown>>>>('users/orders')
    return Array.isArray(body.response) ? body.response : []
  }

  /** 当前授权实际拿到的权限，用来提示车主补授权。 */
  async grantedScopes(): Promise<string[]> {
    return (await this.session.status()).scopes ?? []
  }

  private async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const url = new URL(`api/1/${path}`, `${this.baseUrl}/`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)

    let res = await this.send(url, await this.session.getAccessToken())
    if (res.status === 401) {
      res = await this.send(url, await this.session.getAccessToken({ forceRefresh: true }))
    }
    if (!res.ok) throw new TeslaApiError(res.status)
    return (await res.json()) as T
  }

  private send(url: URL, accessToken: string): Promise<Response> {
    return this.fetcher(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  }
}

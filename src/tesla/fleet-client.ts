import type { Fetch } from './oauth.js'
import type { TeslaSession } from './session.js'

const REQUEST_TIMEOUT_MS = 20_000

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
  }
  climate_state?: {
    inside_temp?: number | null
    outside_temp?: number | null
    driver_temp_setting?: number
    is_climate_on?: boolean
    is_preconditioning?: boolean
    timestamp?: number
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
  }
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

  /** 最近一次上报的数据，不唤醒车辆。无缓存 404，不支持 412。 */
  async getCachedVehicleData(vin: string): Promise<TeslaVehicleData> {
    return (await this.get<Envelope<TeslaVehicleData>>(
      `vehicles/${encodeURIComponent(vin)}/vehicle_data_cached`,
    )).response ?? {}
  }

  /** 实时数据：车辆休眠/离线时 408。不请求位置与行驶状态（未申请 vehicle_location）。 */
  async getLiveVehicleData(vin: string): Promise<TeslaVehicleData> {
    return (await this.get<Envelope<TeslaVehicleData>>(`vehicles/${encodeURIComponent(vin)}/vehicle_data`, {
      endpoints: 'charge_state;climate_state;vehicle_state',
    })).response ?? {}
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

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

/**
 * Fleet API 非 2xx。默认不带上游原文：错误体可能含车辆标识。
 * reason 只来自本机签名代理的错误码/说明（例如虚拟钥匙未配对），截断后才保留。
 */
export class TeslaApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason?: string,
  ) {
    super(`Tesla Fleet API request failed (${status})`)
    this.name = 'TeslaApiError'
  }
}

/** 控车指令的结果：车辆接受但执行失败时 result=false，reason 说明原因。 */
export interface CommandResult {
  result: boolean
  reason?: string
}

const COMMAND_TIMEOUT_MS = 30_000
const MAX_REASON_CHARS = 200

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
    /** 本机签名代理；为空时不能发控车指令。 */
    private readonly commandProxyUrl?: string,
  ) {}

  get canSendCommands(): boolean {
    return Boolean(this.commandProxyUrl)
  }

  /** 唤醒车辆（不需要签名）。每辆车每天配额有限，只在用户要求操作时调用。 */
  async wakeUp(vin: string): Promise<TeslaVehicleSummary> {
    const url = new URL(`api/1/vehicles/${encodeURIComponent(vin)}/wake_up`, `${this.baseUrl}/`)
    const res = await this.authorized((token) => this.send(url, token, { method: 'POST' }))
    if (!res.ok) throw new TeslaApiError(res.status)
    return ((await res.json()) as Envelope<TeslaVehicleSummary>).response ?? {}
  }

  /** 经签名代理发送控车指令；代理负责 Vehicle Command Protocol 签名，未签名的 REST 指令由它原样转发。 */
  async sendCommand(vin: string, command: string, body: Record<string, unknown> = {}): Promise<CommandResult> {
    if (!this.commandProxyUrl) throw new Error('Vehicle commands are not configured on this server.')
    const url = new URL(
      `api/1/vehicles/${encodeURIComponent(vin)}/command/${encodeURIComponent(command)}`,
      `${this.commandProxyUrl}/`,
    )
    const res = await this.authorized((token) =>
      this.send(url, token, {
        method: 'POST',
        body: JSON.stringify(body),
        timeoutMs: COMMAND_TIMEOUT_MS,
      })
    )
    const payload = (await res.json().catch(() => ({}))) as {
      response?: { result?: unknown; reason?: unknown } | null
      error?: unknown
    }
    if (!res.ok) {
      const reason = typeof payload.error === 'string' ? payload.error.slice(0, MAX_REASON_CHARS) : undefined
      throw new TeslaApiError(res.status, reason)
    }
    const reason = typeof payload.response?.reason === 'string' && payload.response.reason
      ? payload.response.reason.slice(0, MAX_REASON_CHARS)
      : undefined
    return { result: payload.response?.result === true, ...(reason ? { reason } : {}) }
  }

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

  /** 虚拟钥匙是否已配对：fleet_status 返回的 key_paired_vins 里有这个 VIN。 */
  async isKeyPaired(vin: string): Promise<boolean> {
    const body = await this.request<Envelope<{ key_paired_vins?: string[] }>>(
      'POST',
      new URL('api/1/vehicles/fleet_status', `${this.baseUrl}/`),
      { vins: [vin] },
    )
    return body.response?.key_paired_vins?.includes(vin) ?? false
  }

  /** 经签名代理下发 Fleet Telemetry 推送配置（代理负责把配置签成 JWS）。 */
  async configureTelemetry(vin: string, config: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.commandProxyUrl) throw new Error('Vehicle commands are not configured on this server.')
    const body = await this.request<Envelope<Record<string, unknown>>>(
      'POST',
      new URL('api/1/vehicles/fleet_telemetry_config', `${this.commandProxyUrl}/`),
      { vins: [vin], config },
    )
    return body.response ?? {}
  }

  async getTelemetryConfig(vin: string): Promise<Record<string, unknown>> {
    return (await this.get<Envelope<Record<string, unknown>>>(
      `vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`,
    )).response ?? {}
  }

  async getTelemetryErrors(vin: string): Promise<Array<Record<string, unknown>>> {
    const body = await this.get<Envelope<{ fleet_telemetry_errors?: Array<Record<string, unknown>> }>>(
      `vehicles/${encodeURIComponent(vin)}/fleet_telemetry_errors`,
    )
    return body.response?.fleet_telemetry_errors ?? []
  }

  /** 停止车辆推送（车主断开时调用）。 */
  async deleteTelemetryConfig(vin: string): Promise<void> {
    await this.request('DELETE', new URL(`api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`, `${this.baseUrl}/`))
  }

  /** 当前授权实际拿到的权限，用来提示车主补授权。 */
  async grantedScopes(): Promise<string[]> {
    return (await this.session.status()).scopes ?? []
  }

  private async get<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    const url = new URL(`api/1/${path}`, `${this.baseUrl}/`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)

    const res = await this.authorized((token) => this.send(url, token))
    if (!res.ok) throw new TeslaApiError(res.status)
    return (await res.json()) as T
  }

  private async request<T>(method: 'POST' | 'DELETE', url: URL, payload?: unknown): Promise<T> {
    const res = await this.authorized((token) =>
      this.send(url, token, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) })
    )
    if (!res.ok) throw new TeslaApiError(res.status)
    return (await res.json().catch(() => ({}))) as T
  }

  /** access token 过期（401）时强制刷新一次再重试。 */
  private async authorized(request: (accessToken: string) => Promise<Response>): Promise<Response> {
    const res = await request(await this.session.getAccessToken())
    if (res.status !== 401) return res
    return request(await this.session.getAccessToken({ forceRefresh: true }))
  }

  private send(
    url: URL,
    accessToken: string,
    options: { method?: 'GET' | 'POST' | 'DELETE'; body?: string; timeoutMs?: number } = {},
  ): Promise<Response> {
    return this.fetcher(url, {
      method: options.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: options.body }),
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    })
  }
}
